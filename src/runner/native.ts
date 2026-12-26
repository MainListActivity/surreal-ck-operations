import { tickStep } from './tick-scope.ts';
import { acquireNativeWriter } from './native-lock.ts';
import { ActivityCollector, type AgentActivity } from '../agent-activity.ts';
import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentRuntime, SpawnInput, RuntimeWorkspace, TurnActivity, TurnEnded } from './contracts.ts';

import { isLaneProvider, nativeArgs, type NativeProvider } from './native-args.ts';
import { QUOTA_ERROR } from '../dispatcher/quota-failure.ts';
import { unavailableProviderMessage } from '../dispatcher/provider-failover.ts';
export { nativeArgs, type NativeProvider };
/**
 * Grace after spawn before an unactivated `starting` session may be reaped.
 * Matches dispatcher UNBOUND_LEASE_GRACE_SECONDS: activate is same-tick after spawn,
 * so five minutes means the dispatch path abandoned the session.
 */
export const STARTING_REAP_GRACE_MS = 5 * 60_000;
/** Persisted when a never-started starting record is closed on recovery or runtime reap. */
export const UNSTARTED_SESSION_ERROR = '启动前未激活：已确认无进程/回合';
export interface NativeSession {
  id: string; host: string; provider: NativeProvider; nativeSessionId?: string;
  title: string; cwd: string; model: string; thinking?: string; mode?: string;
  labels: Record<string, string>; workspaceId?: string;
  status: 'starting' | 'running' | 'idle' | 'error' | 'unknown' | 'archived';
  pendingEnd?: TurnEnded;
  turnId?: string; pid?: number; error?: string; inputTokens?: number; notStarted?: true;
  /** Clock ms when spawn() wrote `starting`; used only for the unactivated reap grace. */
  spawnedAt?: number;
}
interface State { version: 1; host: string; sessions: NativeSession[]; workspaces: RuntimeWorkspace[] }
export interface NativeOptions {
  onHeartbeat?(): Promise<void>;
  root: string; host: string;
  /** 已配置的员工沙箱启动命令；不从 PATH 猜测，也不执行 shell 字符串。 */
  command(provider: NativeProvider): string[];
  /** 每轮从 sidecar 重新取得通道、员工沙箱和模型环境，不持久化 env/凭证。 */
  environment(session: Readonly<NativeSession>): Promise<Record<string, string>>;
  onStarted?(session: Readonly<NativeSession>): void | Promise<void>;
  onEnded?(event: TurnEnded): Promise<void>;
  maxOutputBytes?: number;
  stopGraceMs?: number;
  /**
   * 活动时刻的时钟（毫秒；默认系统时钟）。只影响这一轮活动观测的时刻，
   * 用来在测试里把时间压缩：工具完成的时刻必须跟着走，租约判读才是真的。
   */
  activityClock?: () => number;
  /** Maximum head start for the local turn-start mirror, not a provider deadline. */
  startMirrorWaitMs?: number;
  /** 本机公司工具 MCP 的 sck 绝对路径（`sck mcp` stdio 子进程）；不配置则 claude/codex 不注入。 */
  companyMcp?: { command: string };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; } };
// ESRCH proves absence; EPERM, PID reuse and a surviving detached process group do not.
const validPid = (pid: number | undefined): pid is number => Number.isSafeInteger(pid) && pid! > 1;
const localTreeGone = (pid: number) => validPid(pid) && !alive(pid) && (process.platform === 'win32' || !alive(-pid));
const supported = (provider: string): provider is NativeProvider => ['factory-droid', 'claude', 'codex', 'codex-cloud', 'devin-cloud','chatgpt-dot', 'jules', 'warp', 'grok-bot', 'muse-web', 'chatgpt-web', 'gemini-web'].includes(provider);

const SECRET_REDACTION_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/Bearer\s+\S+/gi, 'Bearer [REDACTED]'],
  [/\b(?:sk|fk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)\S+/gi, '$1[REDACTED]'],
];

/** Extract and redact a concise diagnostic string from an error event or envelope without retaining secrets. */
export function sanitizeCliError(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as { message?: unknown; error?: unknown; result?: unknown; text?: unknown; code?: unknown };
  const nestedError = obj.error && typeof obj.error === 'object' ? (obj.error as { message?: unknown; code?: unknown }) : undefined;
  const rawMessage = typeof obj.message === 'string' ? obj.message
    : typeof nestedError?.message === 'string' ? nestedError.message
    : typeof obj.error === 'string' ? obj.error
    : typeof obj.result === 'string' ? obj.result
    : typeof obj.text === 'string' ? obj.text
    : undefined;
  if (!rawMessage) return undefined;
  const code = typeof obj.code === 'string' || typeof obj.code === 'number' ? String(obj.code)
    : typeof nestedError?.code === 'string' || typeof nestedError?.code === 'number' ? String(nestedError.code)
    : undefined;
  let cleaned = code && !rawMessage.includes(code) ? `[${code}] ${rawMessage}` : rawMessage;
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) cleaned = cleaned.replace(pattern, replacement);
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 400) : undefined;
}

/** Classify stderr strictly into a safe outage kind; never return or persist raw stderr lines. */
export function classifyStderrOutage(text: string): 'quota' | 'unavailable' | undefined {
  if (QUOTA_ERROR.test(text)) return 'quota';
  if (unavailableProviderMessage(text)) return 'unavailable';
  return undefined;
}

const GENERIC_NATIVE_ERRORS = new Set([
  '原生 CLI 没有返回有效 JSON 结果',
  '原生 CLI 缺少 result 终态',
  '原生 CLI 事件流返回错误',
  'Codex 回合失败',
  'Codex 事件流错误',
]);

export interface NativeResult { sessionId?: string; completed: boolean; error?: string; text: string; inputTokens?: number }
/** 只识别正式终态；空输出、任意 stdout、只有 assistant 文本均不能算完成。 */
export function parseNativeResult(provider: NativeProvider, output: string): NativeResult {
  const result: NativeResult = { completed: false, text: '' };
  if (provider !== 'codex') {
    let value: any;
    try { value = JSON.parse(output.trim()); } catch {
      try { value = output.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
      catch { return { ...result, error: '原生 CLI 没有返回有效 JSON 结果' }; }
    }
    // Claude 的 verbose 配置会让 json 输出成为完整事件数组；只接受末尾正式结果。
    if (Array.isArray(value)) {
      const start = value.find(e => e.type === 'system');
      result.sessionId = start?.session_id ?? start?.sessionId;
      const isErrEvent = (e: any) =>
        e?.type === 'error' || (['result', 'completion'].includes(e?.type) && (e.is_error === true || e.isError === true));
      const reversed = [...value].reverse();
      const errEvent = reversed.find(e => isErrEvent(e) && sanitizeCliError(e) !== undefined) ?? reversed.find(isErrEvent);
      if (errEvent) result.error = sanitizeCliError(errEvent) ?? '原生 CLI 事件流返回错误';
      value = value.at(-1);
    }
    if (provider === 'factory-droid' && value?.type === 'completion') value = {
      ...value, type: 'result', session_id: value.session_id ?? value.sessionId ?? result.sessionId,
      result: value.finalText ?? value.text ?? value.result,
      subtype: value.isError === true || value.is_error === true ? 'error' : 'success',
      is_error: value.isError === true || value.is_error === true,
    };
    if (!value || value.type !== 'result') return { ...result, error: result.error ?? '原生 CLI 缺少 result 终态' };
    if (typeof value.session_id === 'string' && value.session_id) result.sessionId = value.session_id;
    result.text = typeof value.result === 'string' ? value.result : '';
    result.completed = !result.error && value.is_error === false && value.subtype === 'success';
    if (!result.completed) result.error = sanitizeCliError(value) ?? (result.text || result.error || '原生 CLI 返回失败终态');
    if (Number.isFinite(value.usage?.input_tokens)) result.inputTokens = value.usage.input_tokens;
    return result;
  }
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    let event: any;
    try { event = JSON.parse(line); } catch { result.error = 'Codex 事件流包含无效 JSON'; continue; }
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') result.sessionId = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') result.text = event.item.text ?? '';
    if (event.type === 'turn.completed') {
      result.completed = true;
      if (Number.isFinite(event.usage?.input_tokens)) result.inputTokens = event.usage.input_tokens;
    }
    if (event.type === 'turn.failed') result.error = sanitizeCliError(event) ?? 'Codex 回合失败';
    if (event.type === 'error') result.error = sanitizeCliError(event) ?? 'Codex 事件流错误';
  }
  if (result.error) result.completed = false;
  return result;
}

import { ActivationRefusedError } from './activation-refused.ts';
export { ActivationRefusedError, isActivationRefused } from './activation-refused.ts';
/** 这些文本只会出现在子进程创建之前；历史记录按它们补记 notStarted，其他错误一律不补。 */
const PRE_START_ERROR_TEXTS = new Set([
  '员工身份或 sidecar 通道不可用', '原生启动命令必须使用绝对路径', '执行端正在关闭',
  UNSTARTED_SESSION_ERROR, '首轮激活前取消',
]);
const isPreStartError = (error: unknown): error is string =>
  typeof error === 'string' && (PRE_START_ERROR_TEXTS.has(error)
    || (error.startsWith('本节点没有配置 ') && error.endsWith(' 的员工沙箱命令')));

/** 一台执行节点一个写者。持久化会话映射；每轮只持有一个原生 CLI 子进程。 */
export class NativeRuntime implements AgentRuntime {
  async heartbeat(): Promise<void> {
    // Persist interrupted ends first. A slow business mirror must not suppress node telemetry.
    void this.recoverFinishedTurns().catch(() => console.warn('[native] interrupted turn delivery deferred'));
    await this.options.onHeartbeat?.();
  }
  private readonly adoptedPids = new Set<string>();
  private recovering?: Promise<void>;
  private readonly sessions = new Map<string, NativeSession>();
  private readonly workspaces = new Map<string, RuntimeWorkspace>();
  private readonly pending = new Map<string, string>();
  private readonly processes = new Map<string, { child: ChildProcessWithoutNullStreams; done: Promise<void>; cancel: () => void; kill: (signal: NodeJS.Signals) => void; checkExit: () => void }>();
  private readonly launches = new Set<Promise<void>>();
  /** Session ids whose launch() is on the stack (including the pre-running pendingEnd await). */
  private readonly launching = new Set<string>();
  private readonly turns = new Set<Promise<void>>();
  private readonly settling = new Map<string, string>();
  private readonly logs = new Map<string, string>();
  private readonly activities = new Map<string, ActivityCollector>();
  /** First wall-clock observation of a legacy starting row that has no spawnedAt. */
  private readonly startingSeenAt = new Map<string, number>();
  activity(): AgentActivity[] { return [...this.activities.values()].map(a => a.snapshot()); }
  acknowledgeActivity(agent: string, turn: string): void {
    const activity = this.activities.get(turn);
    if (activity?.value.agent === agent && activity.value.state !== 'running') this.activities.delete(turn);
  }
  /**
   * 某一轮的工具完成遥测。轮次必须对得上这个会话：别的会话、别的轮次都不算。
   * 遥测不存在（这一轮没有记录，或已被回收）= 未知，调用方不能拿它当「什么都没干」。
   */
  turnActivity(agent: string, turn: string): TurnActivity | undefined {
    const collector = this.activities.get(turn);
    if (!collector || collector.value.agent !== agent) return undefined;
    const value = collector.value;
    return { turn, toolsCompleted: value.toolsCompleted, lastToolCompletedAt: value.lastToolCompletedAt, lastActivityAt: value.lastActivityAt };
  }
  /** 忙的那一轮不收外部消息：催办不能打断正在跑的活，收尾窗口里也不投递（status() 同样报 running）。 */
  canSend(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session && session.status === 'idle' && !this.settling.has(id) && !!session.nativeSessionId;
  }
  private closed = false;
  private readonly releaseWriter: () => void;
  /** 活动观测的时钟；生产是系统时钟，测试用它压缩时间。 */
  private clock(): number { return this.options.activityClock?.() ?? Date.now(); }
  constructor(private readonly options: NativeOptions) {
    if (!/^[a-zA-Z0-9_-]+$/.test(options.host)) throw new Error('执行节点 host ID 必须是字母、数字、_、-');
    mkdirSync(options.root, { recursive: true, mode: 0o700 });
    this.releaseWriter = acquireNativeWriter(join(options.root, 'writer.lock'), options.host);
    try {
      let state: State | undefined;
      try { state = JSON.parse(readFileSync(join(options.root, 'sessions.json'), 'utf8')); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      if (state) {
        if (state.version !== 1 || state.host !== options.host) throw new Error('会话存储版本或执行节点不匹配');
        let dirty = false;
        for (const session of state.sessions) {
          if (session.status === 'starting' && !validPid(session.pid) && !session.turnId) {
            // Never-started ghost: missing pid is NOT process-exit evidence. Persist the close.
            session.status = 'error';
            session.error = UNSTARTED_SESSION_ERROR;
            session.notStarted = true;
            dirty = true;
          } else if (session.status === 'running' || session.status === 'starting' || session.status === 'unknown') {
            if (session.host === options.host && !isLaneProvider(session.provider) && validPid(session.pid)) {
              // An adopted process has no new 'close' listener in this runner. Recheck until proven gone.
              this.adoptedPids.add(session.id);
              session.status = 'unknown';
            } else {
              session.status = validPid(session.pid) && alive(session.pid) ? 'unknown' : 'error';
            }
            session.error = '执行端中断；先核对原回合，不自动重发';
            dirty = true;
          } else if (session.status === 'error' && session.pid === undefined && session.nativeSessionId === undefined
            && isPreStartError(session.error)) session.notStarted = true;
          this.sessions.set(session.id, session);
        }
        for (const workspace of state.workspaces) this.workspaces.set(workspace.workspaceId, workspace);
        this.reconcileExitedSessions();
        // Persist recovery closes so a later reader of sessions.json does not revive a drain block.
        if (dirty) this.save();
      }
    } catch (error) { this.releaseWriter(); throw error; }
  }
  private save(): void {
    const path = join(this.options.root, 'sessions.json');
    writeFileSync(`${path}.tmp`, JSON.stringify({ version: 1, host: this.options.host,
      sessions: [...this.sessions.values()], workspaces: [...this.workspaces.values()] } satisfies State), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  describe(id: string): Readonly<NativeSession> | undefined { const s = this.sessions.get(id); return s && structuredClone(s); }
  private get(id: string): NativeSession {
    if (this.closed) throw new Error('执行端已关闭');
    const session = this.sessions.get(id);
    if (!session) throw new Error('原生会话不存在');
    return session;
  }
  private reconcileExitedSessions(): void {
    if (this.closed) return;
    for (const active of this.processes.values()) active.checkExit();
    let changed = false;
    for (const id of this.adoptedPids) {
      const s = this.sessions.get(id);
      if (!s || s.status !== 'unknown') { this.adoptedPids.delete(id); continue; }
      if (!validPid(s.pid) || !localTreeGone(s.pid)) continue;
      // The actual local worker has exited; lack of a report is never completion.
      s.status = 'error'; s.error = '已确认接管前的本机回合进程退出，原回合没有关闭回执'; s.pid = undefined;
      if (s.turnId) s.pendingEnd ??= { agent: { id, title: s.title, provider: s.provider }, turnId: s.turnId,
        outcome: { kind: 'failed', error: { code: 'native_process_exited', message: s.error } }, timeline: [] };
      this.adoptedPids.delete(id); changed = true;
      console.info('[native] reaped exited local session', id, s.turnId ?? '-');
    }
    // Runtime harvest of abandoned `starting` ghosts. Missing pid ≠ process exit:
    // only close when there is no turn, no live launch/process, and the grace has elapsed
    // (or spawnedAt is absent and the first-seen clock says so). Short windows, in-flight
    // launches and anything with a pid/turn stay untouched.
    const now = this.clock();
    for (const s of this.sessions.values()) {
      if (s.status !== 'starting') { this.startingSeenAt.delete(s.id); continue; }
      if (validPid(s.pid) || s.turnId || this.processes.has(s.id) || this.launching.has(s.id) || this.settling.has(s.id)) continue;
      const seenAt = s.spawnedAt ?? this.startingSeenAt.get(s.id) ?? now;
      if (s.spawnedAt === undefined) this.startingSeenAt.set(s.id, seenAt);
      if (now - seenAt < STARTING_REAP_GRACE_MS) continue;
      this.pending.delete(s.id);
      this.startingSeenAt.delete(s.id);
      s.status = 'error';
      s.error = UNSTARTED_SESSION_ERROR;
      s.notStarted = true;
      // No pendingEnd: there was never a turn boundary to finalize.
      changed = true;
      console.info('[native] reaped unstarted session', s.id);
    }
    if (changed) this.save();
  }
  async list() { this.reconcileExitedSessions(); return new Map([...this.sessions.values()].filter(s => s.status !== 'archived').map(s => [s.id, { id: s.id, status: s.status === 'starting' || this.settling.has(s.id) ? 'running' : s.status, model: s.model }])); }
  async status(id: string) { this.reconcileExitedSessions(); const s = this.sessions.get(id); return s && { status: s.status === 'starting' || this.settling.has(s.id) ? 'running' : s.status, pendingPermissions: 0 }; }
  async lastError(id: string) { return this.get(id).error ?? ''; }
  activationRefused(id: string): boolean { const s = this.sessions.get(id); return !!s && s.status === 'error' && s.notStarted === true; }
  async logsTail(id: string, entries: number) { return (this.logs.get(id) ?? '').split('\n').slice(-Math.max(0, entries)).join('\n'); }
  async lastInputTokens(id: string) { return this.get(id).inputTokens; }
  async spawn(input: SpawnInput): Promise<string> {
    if (this.closed) throw new Error('执行端已关闭');
    if (!supported(input.provider)) throw new Error(`原生执行端尚不支持 ${input.provider}`);
    const id = `native:${this.options.host}:${randomUUID()}`;
    const s: NativeSession = { id, host: this.options.host, provider: input.provider, title: input.title,
      cwd: input.cwd, model: input.model, thinking: input.thinking, mode: input.mode,
      labels: { ...input.labels }, workspaceId: input.workspaceId, status: 'starting',
      spawnedAt: this.clock() };
    this.sessions.set(id, s); this.pending.set(id, input.prompt); this.startingSeenAt.set(id, s.spawnedAt!); this.save();
    return id;
  }
  /** 派工器先登记员工和 sidecar 绑定，再激活，避免极快退出事件早于身份登记。 */
  async activate(id: string): Promise<void> {
    const prompt = this.pending.get(id);
    if (prompt === undefined) throw new Error('原生会话没有待激活首轮');
    this.pending.delete(id);
    await this.start(this.get(id), prompt);
  }
  async send(id: string, prompt: string): Promise<void> {
    const s = this.get(id);
    if (this.settling.has(id)) throw new Error('原生会话正在收尾，暂不可发送');
    if (s.status !== 'idle') throw new Error(`原生会话当前不可发送：${s.status}`);
    if (!s.nativeSessionId) throw new Error('缺少原生会话 ID，不能以新会话冒充续跑');
    await this.start(s, prompt);
  }
  private start(s: NativeSession, prompt: string): Promise<void> {
    this.launching.add(s.id);
    const pending = this.launch(s, prompt).finally(() => this.launching.delete(s.id));
    this.launches.add(pending);
    void pending.then(() => this.launches.delete(pending), () => this.launches.delete(pending));
    return pending;
  }
  private async launch(s: NativeSession, prompt: string): Promise<void> {
    if (s.pendingEnd) { await this.recoverFinishedTurns(); if (s.pendingEnd) throw new Error('上一轮结果尚未交付执行端'); }
    s.status = 'running'; s.turnId = randomUUID(); s.error = undefined; this.startingSeenAt.delete(s.id); this.save();
    let command: string[], env: Record<string, string>;
    try {
      command = this.options.command(s.provider);
      if (!command.length || !command[0]!.startsWith('/')) throw new Error('原生启动命令必须使用绝对路径');
      env = await this.options.environment(structuredClone(s));
      if (this.closed) throw new Error('执行端正在关闭');
    } catch (error) {
      s.status = 'error'; s.error = (error as Error).message; s.notStarted = true; this.save();
      throw new ActivationRefusedError(s.error);
    }
    const child = spawnProcess(command[0]!, [...command.slice(1), ...nativeArgs({ ...s, companyMcp: this.options.companyMcp })], {
      cwd: s.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32',
    });
    s.pid = child.pid; s.notStarted = undefined; this.save();
    const turnId = s.turnId;
    const activity = new ActivityCollector(s.id, turnId!, this.clock());
    this.activities.set(turnId!, activity);
    // Unacknowledged observations are diagnostic only; never retain them without a bound.
    for (const [id, old] of this.activities) if (old.value.state !== 'running' &&
      (old.value.lastActivityAt < Date.now() - 86_400_000 || this.activities.size > 200)) this.activities.delete(id);
    let lineBuffer = '', canceled = false, processError: string | undefined;
    // Retain only terminal facts. Tool payloads must not accumulate for the duration of a long task.
    const facts = new Map<string, unknown>();
    const limit = this.options.maxOutputBytes ?? 8 * 1024 * 1024;
    const terminate = (signal: NodeJS.Signals) => {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch {}
    };
    const consume = (line: string) => {
      if (!line.trim()) return;
      if (Buffer.byteLength(line) > limit) { processError = '原生 CLI 输出超过限制'; terminate('SIGKILL'); return; }
      try {
        const e = JSON.parse(line);
        activity.ingest(s.provider, e, this.clock());
        if (s.provider === 'codex') {
          if (e.type === 'thread.started') facts.set('session', {type:e.type, thread_id:e.thread_id});
          if (e.type === 'item.completed' && e.item?.type === 'agent_message') facts.set('text', e);
          if (e.type === 'turn.completed') facts.set('terminal', {type:e.type,usage:e.usage});
          if (e.type === 'turn.failed' || e.type === 'error') {
            const message = sanitizeCliError(e);
            facts.set('error', { type: 'error', message: message ?? '原生 CLI 事件流返回错误' });
          }
        } else {
          if (e.type === 'system') facts.set('session', {type:e.type, session_id:e.session_id ?? e.sessionId});
          if (e.type === 'error') {
            const message = sanitizeCliError(e);
            facts.set('error', message ? { type: 'error', message } : { type: 'error' });
            facts.delete('terminal');
          } else {
            facts.set('terminal', ['completion','result'].includes(e.type) ? e : {type:e.type});
          }
        }
      } catch { processError = '原生 CLI 事件流包含无效 JSON'; }
    };
    const capture = (chunk: string) => {
      lineBuffer += chunk;
      let newline: number;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, newline); lineBuffer = lineBuffer.slice(newline + 1);
        consume(line);
      }
      if (Buffer.byteLength(lineBuffer) > limit) { processError = '原生 CLI 输出超过限制'; lineBuffer = ''; terminate('SIGKILL'); }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', capture);
    // stderr 可包含供应商凭证和命令正文：只在内存中分类成常量枚举，绝不落盘或入日志。
    let stderrOutage: 'quota' | 'unavailable' | undefined;
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrOutage === 'quota') return;
      const window = (stderrTail + chunk).slice(-4096);
      stderrTail = window.slice(-512);
      const kind = classifyStderrOutage(window);
      if (kind === 'quota' || (!stderrOutage && kind)) stderrOutage = kind;
    });
    child.stdin.on('error', () => {});
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    this.turns.add(done);
    void done.then(() => this.turns.delete(done));
    let exitedAt: number | undefined, closeSeen = false, detachedPipes = false;
    child.once('exit', () => { exitedAt = this.clock(); });
    this.processes.set(s.id, { child, done, cancel: () => { canceled = true; }, kill: terminate, checkExit: () => {
      // A separate descendant can retain stdio after the original process and its group exit.
      // Let ordinary output drain first. Never detach from a live group, cloud bridge, or closing turn.
      if (closeSeen || detachedPipes || isLaneProvider(s.provider) || !validPid(child.pid) || !localTreeGone(child.pid)) return;
      exitedAt ??= this.clock();
      if (this.clock() - exitedAt < 30_000) return;
      detachedPipes = true; processError = '原生进程已退出但输出管道未关闭，无法确认完整回合';
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    } });
    child.once('error', error => { processError = error.message; });
    let started: Promise<void> = Promise.resolve();
    child.once('close', (code, signal) => {
      closeSeen = true;
      void (async () => {
        await started;
        consume(lineBuffer); lineBuffer = '';
        const stdout = ['session','text','error','terminal'].flatMap(k => facts.has(k) ? [JSON.stringify(facts.get(k))] : []).join('\n');
        const result = parseNativeResult(s.provider, stdout);
        if (result.sessionId) s.nativeSessionId = result.sessionId;
        s.inputTokens = result.inputTokens;
        const success = !canceled && !processError && code === 0 && result.completed && !!s.nativeSessionId;
        activity.finish(canceled ? 'canceled' : success ? 'completed' : 'failed', result.text, this.clock());
        s.status = success || canceled && !!s.nativeSessionId ? 'idle' : 'error';
        s.pid = undefined;
        const stderrMessage = stderrOutage === 'quota'
          ? '原生 CLI stderr 报订阅额度耗尽/限流 (quota/429)'
          : stderrOutage === 'unavailable'
            ? '原生 CLI stderr 报供应商认证或服务不可用 (401/503)'
            : undefined;
        const resolvedError = stderrMessage && (!result.error || GENERIC_NATIVE_ERRORS.has(result.error))
          ? stderrMessage
          : result.error;
        s.error = success || canceled ? undefined : processError ?? resolvedError ?? `原生回合未完整结束（exit=${code}, signal=${signal ?? 'none'}）`;
        this.logs.set(s.id, result.text.slice(-32_768));
        this.processes.delete(s.id);
        this.settling.set(s.id, turnId!);
        this.save();
        s.pendingEnd = { agent: { id: s.id, title: s.title, provider: s.provider }, turnId,
          outcome: canceled ? { kind: 'canceled' } : success ? { kind: 'completed' } : { kind: 'failed', error: { message: s.error! } },
          timeline: result.text ? [{ type: 'assistant_message', text: result.text }] : [] };
        this.save();
        if (!this.closed && this.options.onEnded) {
          await this.options.onEnded(s.pendingEnd);
          s.pendingEnd = undefined; this.save();
        }
      })().catch(error => { s.status = 'error'; s.error = `回合收尾失败：${(error as Error).message}`; this.save(); }).finally(() => { if (this.settling.get(s.id) === turnId) this.settling.delete(s.id); resolveDone(); });
    });
    // A failed spawn must never produce a start acknowledgement.
    child.once('spawn', () => {
      started = Promise.resolve().then(() => this.options.onStarted?.(structuredClone(s)))
        .catch(() => { processError = '回合开始通知失败'; terminate('SIGKILL'); });
    });
    child.stdin.end(prompt);
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    // The start handler writes task.runtime_execution and employee.idle_since.
    // Don't race those writes with this delivery's own finalization. The child
    // has already started: a slow mirror must NOT trigger a resend or wait for
    // the whole turn. The close handler still awaits the actual start event.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await tickStep('start_wait', () => Promise.race([started, new Promise<void>(resolve => {
        timer = setTimeout(() => {
          console.warn('dispatch start mirror: outcome=wait_limit');
          resolve();
        }, this.options.startMirrorWaitMs ?? 5_000);
      })]));
    } finally { clearTimeout(timer); }
  }
  /** Replay recorded ends after binding recovery, without starting another model process. */
  async recoverFinishedTurns(): Promise<void> {
    this.reconcileExitedSessions();
    if (!this.options.onEnded || this.closed) return;
    this.recovering ??= this.deliverPendingEnds(this.options.onEnded).finally(() => { this.recovering = undefined; });
    return this.recovering;
  }
  private async deliverPendingEnds(deliver: (event: TurnEnded) => Promise<void>): Promise<void> {
    for (const session of this.sessions.values()) {
      const event = session.pendingEnd;
      if (!event || this.settling.has(session.id)) continue;
      const turn = event.turnId ?? '';
      this.settling.set(session.id, turn);
      try {
        await deliver(event);
        if (session.pendingEnd === event) { session.pendingEnd = undefined; this.save(); }
      } finally { this.settling.delete(session.id); }
    }
  }
  async stop(id: string): Promise<void> {
    const s = this.get(id), active = this.processes.get(id);
    if (!active) {
      if (s.status === 'unknown') throw new Error('不能接管存活但不属于当前执行端的进程');
      this.pending.delete(id); this.startingSeenAt.delete(id);
      if (s.status === 'starting') {
        s.status = 'error'; s.error = '首轮激活前取消'; s.notStarted = true; this.save();
      }
      return;
    }
    active.cancel(); active.kill('SIGTERM');
    const timer = setTimeout(() => active.kill('SIGKILL'), this.options.stopGraceMs ?? 3000);
    try { await active.done; } finally { clearTimeout(timer); }
  }
  async reload(id: string) {
    const s = this.get(id);
    if (s.status === 'unknown' || s.status === 'running' || s.status === 'starting') throw new Error('运行中或状态不明的会话不能重载');
    if (!s.nativeSessionId) throw new Error('没有可恢复的原生会话 ID');
    if (s.status === 'archived') throw new Error('不能恢复已归档会话');
    s.status = 'idle'; s.error = undefined; this.save();
  }
  async archive(id: string) { await this.stop(id); this.get(id).status = 'archived'; this.save(); }
  async sleep(id: string, beforeClose?: () => Promise<boolean>) { if (!beforeClose || await beforeClose()) await this.stop(id); }
  async listWorkspaces() { return [...this.workspaces.values()].map(w => ({ ...w })); }
  async listProjects() { return []; }
  async createWorkspace(name: string, cwd: string) { const workspaceId = randomUUID(); this.workspaces.set(workspaceId, { workspaceId, name, cwd }); this.save(); return workspaceId; }
  async archiveWorkspace(id: string) { for (const s of this.sessions.values()) if (s.workspaceId === id) await this.archive(s.id); this.workspaces.delete(id); this.save(); }
  async deleteProject(_id: string) { throw new Error('原生执行端不维护宿主项目注册表'); }
  async close() {
    if (this.closed) return;
    // 停止时不触发业务收尾/重新派工，租约由下一次恢复或到期处理。
    this.closed = true;
    await Promise.allSettled([...this.launches]);
    await Promise.all([...this.processes.values()].map(async active => {
      active.cancel(); active.kill('SIGTERM');
      const timer = setTimeout(() => active.kill('SIGKILL'), this.options.stopGraceMs ?? 3000);
      try { await active.done; } finally { clearTimeout(timer); }
    }));
    await Promise.all([...this.turns]);
    await this.recovering?.catch(() => {});
    this.releaseWriter();
  }
}
