// 运维作业执行器：认领网关写入的 queued 作业，按命令路由到注入的执行函数，结果写回作业记录。
// 本模块不接触任何 secret：员工凭证与租约由注入的 opsCall 解析，主机与发布动作由注入的函数执行。
// 作业字段形状按 schema 058：command、input、actor、result、error 均为 string（input/result/error 为 option<string>），
// input 与 result 存 JSON 文本，error 存 `${code}: ${message}` 形式的一句话。
import { DOT_ROUTE_OPEN_SQL } from '../dot-lane.ts';
import { RecordId, type Surreal } from 'surrealdb';
import { redactJson, redactText } from '../ops/redact.ts';
import { redactDiagnosticLog } from './diagnostic-log-redaction.ts';
import { retryAfterSessionRecovery, type SessionRecovery } from '../db-session-error.ts';
import type { HostExecInput } from './host-exec.ts';
import { MCP_EXECUTOR_WAKE_JOB,MCP_CLOUD_ASSET_JOB,parseMcpCloudAssetJobInput } from '../mcp-bound-jobs.ts';
import { PASEO_WAKE_JOB,matchesPaseoNativeRunner,parsePaseoWakeEnvelope,paseoWakeSettlement } from '../dual-paseo-wake.ts';
import { resolveComputeAsset } from './compute-assets.ts';
import { cloudAssetNeedOf } from '../mcp-cloud-diagnose.ts';


export type OpsJobState = 'queued' | 'running' | 'done' | 'error';

/**
 * 云端会话失权时的受控恢复钩子（由 runner/company.ts 注入 CompanyDatabase.writeScopeRecovery）：
 * 首次失权触发共享的单飞重连（authenticate → use → probe 通过），返回的栅栏保证重写落在同一个已验证会话上。
 * 可安全重发的只有幂等的条件状态写（`WHERE state = 'running' AND runner = $runner`）；
 * 真实的运维副作用（opsCall/hostExec/runnerOnly）绝不重放——副作用已发生而写回丢失的作业保持 running 原样。
 */
export type OpsJobScopeRecovery = () => SessionRecovery | undefined;

export interface OpsJobDeps {
  db: Surreal;
  runner: string; // 执行端标识，例如 plugin:<pid>
  runnerOnlyCommands: ReadonlySet<string>; // 由调用方传入 RUNNER_ONLY_COMMANDS；本模块不 import owner-api
  opsCall(job: { actor: string; task: string; tool: string; args: Record<string, unknown> }): Promise<unknown>;
  runnerOnly(job: { command: string; input: Record<string, unknown> }): Promise<unknown>;
  hostExec(input: { host: string; command: string; timeoutSec?: number }): Promise<unknown>;
  /**
   * v0.13.153：MCP 绑定作业（mcp.verify_auth.issue / mcp.cloud_diagnose.run）。
   * 无员工租约；未注入时此类命令写回 invalid。
   */
  paseoWake?(input:Record<string,unknown>,jobId:string):Promise<unknown>;
  mcpBound?(job: { command: string; input: Record<string, unknown>; actor: string; jobId?:string }): Promise<unknown>;
  /** 注入的会话失权恢复；未注入（本机模式或旧版）时不做任何恢复，行为与既往一致。 */
  scopeRecovery?: OpsJobScopeRecovery;
  /**
   * 本执行端是否持有该作业执行者在该任务上的租约。ops_* 作业只由持有者认领，避免备用执行端把作业以 no_lease 写回失败。
   * 缺省视为持有（单执行端部署）。
   */
  holds?(job: { actor: string; task: string }): Promise<boolean> | boolean;
  log?: (message: string) => void;
}

/** 持有者认领窗口：入队超过这段时间仍无持有者认领的，任何执行端都可认领，由 opsCall 以 no_lease 写回错误。 */
const HOLDER_WINDOW_MS = 120_000;

/** 作业记录中本执行器关心的字段；RecordId 由 SDK 解析为对象。 */
interface OpsJobRow {
  id: RecordId;
  command?: unknown;
  input?: unknown;
  actor?: unknown;
  task?: unknown;
  created_at?: unknown;
}

type Outcome = { state: 'done'; result: string } | { state: 'error'; error: string };

const BATCH_LIMIT = 100; // 每轮最多处理的作业数
const RESULT_LIMIT_BYTES = 64 * 1024; // 结果 JSON 文本上限
const MESSAGE_LIMIT_CHARS = 200; // 错误信息正文上限
const ERROR_LIMIT_CHARS = 500; // 作业 error 字符串总上限（与 058 审计摘要上限一致）
const HOST_COMMAND_LIMIT_BYTES = 8192;
const HOST_TIMEOUT_MIN_SEC = 1;
const HOST_TIMEOUT_MAX_SEC = 900;
// 本模块在 redactText 之外额外遮蔽形如 sk-xxxx 的密钥样式字符串。
const API_KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{8,}/g;
// Bearer 令牌与 URL 中的用户名密码（scheme://user:pass@host）。
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
// 协议名不设长度上限（超长协议名里的凭证也要脱敏）。每段字母数字串只从边界开始尝试一次，且整段捕获后不回溯
// （前瞻 + 回溯引用模拟原子组）。旧写法在长字母数字串上每个起点都回溯到串尾，整体 O(n²)，70 KB 约 2.5 秒。
const URL_CREDENTIAL = /(?<![a-z0-9+.-])(?=([a-z0-9+.-]*[a-z][a-z0-9+.-]*))\1:\/\/[^\s/?#@"']+@/gi;

// 认领仅在行仍为 queued 时成功；写回仅在本执行端仍持有 running 行时成功。两者都用 RETURN AFTER 检查是否真的更新到了行。
const CLAIM_SQL = "UPDATE $job SET state = 'running', runner = $runner, started_at = time::now() WHERE state = 'queued' RETURN AFTER;";
const DONE_SQL = "UPDATE $id SET state = 'done', result = $result, finished_at = time::now() WHERE state = 'running' AND runner = $runner RETURN AFTER;";
const ERROR_SQL = "UPDATE $id SET state = 'error', error = $error, finished_at = time::now() WHERE state = 'running' AND runner = $runner RETURN AFTER;";

/** 本模块内的输入校验错误，携带固定 code 'invalid'。 */
class InvalidJobError extends Error {
  readonly code = 'invalid';
}

function invalid(message: string): InvalidJobError {
  return new InvalidJobError(message);
}

/** 脱敏：先经 redactText，再遮蔽 Bearer 令牌、URL 中的凭证与密钥样式字符串。 */
function scrub(text: string): string {
  return redactText(text)
    .replace(BEARER_TOKEN, 'Bearer [redacted]')
    .replace(URL_CREDENTIAL, '$1://[redacted]@')
    .replace(API_KEY_SHAPE, '[redacted]');
}

/** 按字符截断，不切开代理对。 */
function clipChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, cut);
}

/** 按 UTF-8 字节截断；截断产生的残缺字符被丢弃。 */
function cutBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  return buf.subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD$/, '');
}

/** RecordId 取其 id 字段的字符串形式；普通字符串原样返回；其他类型视为缺失。 */
function idOf(value: unknown): string | undefined {
  if (value instanceof RecordId) return String(value.id);
  return typeof value === 'string' ? value : undefined;
}

/** 入队时刻（毫秒）；取不到或无法解析时按 0 计，即视为早已入队，不会因此被卡住。 */
function createdAtMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? 0 : ms;
}

function plainObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(message);
  return value as Record<string, unknown>;
}

/** 作业 input 按 058 为 JSON 文本；缺失视为空对象；已是对象（非 058 形状的旧数据）原样使用。 */
function jobInput(value: unknown): unknown {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw invalid('input 不是合法的 JSON 文本');
  }
}

/** 校验 host.exec 输入，返回规范化的副本。 */
function hostExecInput(value: unknown): HostExecInput {
  const input = plainObject(value, 'host.exec 输入必须是对象');
  const { host, command, timeoutSec } = input;
  if (typeof host !== 'string') throw invalid('host 必须是字符串');
  if (typeof command !== 'string' || command.trim() === '') throw invalid('command 必须是非空字符串');
  if (Buffer.byteLength(command, 'utf8') > HOST_COMMAND_LIMIT_BYTES || command.includes('\u0000')) {
    throw invalid('command 超过 8192 字节或含 NUL 字符');
  }
  if (timeoutSec !== undefined && timeoutSec !== null) {
    const ok = typeof timeoutSec === 'number' && Number.isInteger(timeoutSec)
      && timeoutSec >= HOST_TIMEOUT_MIN_SEC && timeoutSec <= HOST_TIMEOUT_MAX_SEC;
    if (!ok) throw invalid('timeoutSec 必须是 1..900 的整数');
    return { host, command, timeoutSec: timeoutSec as number };
  }
  return { host, command };
}

/**
 * 执行端错误 details 里唯一允许跨作业边界保留的脱敏事实：need 列表（修复建议，如 project_env.health_url）。
 * 不携带 project 之外的任何结构化字段，杜绝秘密/路径/主机经作业 error 外泄；每项先脱敏再截断到 200 字符。
 */
function boundaryNeed(err: unknown): string[] | undefined {
  const details = (err as { details?: unknown } | null | undefined)?.details;
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined;
  const raw = (details as { need?: unknown }).need;
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, 8)
    .map((item) => clipChars(scrub(item), 200));
  return items.length ? items : undefined;
}

/**
 * 把任意错误转为作业 error 字符串：`${code}: ${message}`。
 * code 为字符串时沿用，否则为 upstream_error；message 先脱敏再截断到 200 字符（空白折叠成单空格），
 * 整体再脱敏并截断到 500 字符。
 * 带 need 的失败在行尾追加机器可读后缀 `\nneed: [...]`（正文空白已折叠，后缀必为最后一次出现），
 * 网关据此还原确切错误类别（如 not_configured）与脱敏修复建议，不再被通用 upstream 错误掩盖。
 */
export function failure(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const raw = err instanceof Error ? err.message : String(err);
  const name = typeof code === 'string' ? code : 'upstream_error';
  const message = scrub(clipChars(scrub(raw), MESSAGE_LIMIT_CHARS)).replace(/\s+/g, ' ').trim();
  const need = boundaryNeed(err);
  return clipChars(scrub(`${name}: ${message}${need ? `\nneed: ${JSON.stringify(need)}` : ''}`), ERROR_LIMIT_CHARS);
}

/**
 * 结果存库形式（JSON 文本字符串）：
 * - 未超过 64 KiB 且脱敏后仍为合法 JSON：返回脱敏并经 redactJson（遮蔽 token 类字段）后的 JSON 文本；
 * - 否则返回 {"truncated":true,"preview":...} 的 JSON 文本，preview 为先脱敏再按字节截断的文本，整体不超过 64 KiB。
 */
export function storeResult(value: unknown): string {
  const text = JSON.stringify(value) ?? 'null';
  if (Buffer.byteLength(text, 'utf8') <= RESULT_LIMIT_BYTES) {
    try {
      const stored = JSON.stringify(redactJson(JSON.parse(scrub(text))));
      if (Buffer.byteLength(stored, 'utf8') <= RESULT_LIMIT_BYTES) return stored;
    } catch {
      // 脱敏后的文本不是合法 JSON，按预览形式存放。
    }
  }
  const redacted = scrub(text);
  // 预览经 JSON 转义后可能变长，逐步收紧字节预算，直到包装后的整体不超过上限。
  let budget = RESULT_LIMIT_BYTES;
  for (;;) {
    const preview = JSON.stringify({ truncated: true, preview: cutBytes(redacted, budget) });
    if (Buffer.byteLength(preview, 'utf8') <= RESULT_LIMIT_BYTES || budget <= 0) return preview;
    budget -= 1024;
  }
}

/**
 * verify_auth 作业落库（v0.13.154）：禁止任何阶段把明文 ticket 写入普通作业库。
 * 执行端只应交出 sealedTicket（ECDH+AES-GCM 密文）；若仍见 ticket 字段则剥除后按
 * 普通 storeResult 脱敏存储。VPS 用内存私钥打开密文，随后 scrubJobResult 清掉密文。
 */
export function storeMcpVerifyAuthResult(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return storeResult(value);
  const row = { ...(value as Record<string, unknown>) };
  // 硬剥离：即便上游误把明文塞进来，落库路径也不保留。
  for (const key of ['ticket', 'token', 'accessToken', 'refreshToken', 'session', 'password', 'secret', 'privateKey']) {
    delete row[key];
  }
  // sealedTicket 是认证密文，可短时驻留作业行；其余字段走 redactJson。
  const sealed = row.sealedTicket;
  delete row.sealedTicket;
  const redacted = redactJson(row) as Record<string, unknown>;
  if (sealed && typeof sealed === 'object' && !Array.isArray(sealed)) {
    redacted.sealedTicket = sealed;
  }
  const text = JSON.stringify(redacted);
  if (Buffer.byteLength(text, 'utf8') <= RESULT_LIMIT_BYTES) return text;
  return storeResult(redacted);
}

/** Asset job responses retain result fields under the existing 64KiB result
 * limit, including JSON escaping overhead. No exception/raw command may reach storage. */
export function storeCloudAssetResult(value:unknown):string {
  const row=plainObject(value,'asset_result_invalid');
  if(typeof row.asset!=='string'||! /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.asset)||
    (row.exitCode!==null&&(typeof row.exitCode!=='number'||!Number.isInteger(row.exitCode)))||
    typeof row.timedOut!=='boolean'||typeof row.truncated!=='boolean'||typeof row.stdout!=='string'||typeof row.stderr!=='string')
    throw invalid('asset_result_invalid');
  // The strong text projection also preserves valid redacted JSON, so repeating
  // it at storage and gateway cannot damage an already-masked event.
  const stdout=redactDiagnosticLog(row.stdout),stderr=redactDiagnosticLog(row.stderr);
  let budget=RESULT_LIMIT_BYTES-256;
  const fixed={asset:row.asset,exitCode:row.exitCode,timedOut:row.timedOut};
  for(;;){
    const a=cutBytes(stdout,Math.floor(budget*0.75)),b=cutBytes(stderr,budget-Buffer.byteLength(a,'utf8'));
    const text=JSON.stringify({...fixed,stdout:a,stderr:b,truncated:row.truncated||a!==stdout||b!==stderr});
    if(Buffer.byteLength(text,'utf8')<=RESULT_LIMIT_BYTES)return text;
    budget=Math.max(0,budget-4096);
  }
}
export class OpsJobRunner {
  private inflight: Promise<number> | undefined;
  // 执行中又有人请求 drain：本轮结束后补跑一轮，免得漏掉轮次开始之后才入队的作业。
  private again = false;

  constructor(private readonly deps: OpsJobDeps) {}

  /**
   * 认领并执行当前所有 queued 作业。单飞：执行中再次调用返回同一个 promise，并让它在本轮结束后再跑一轮。
   * 返回整段执行中写入 done/error 的作业数。
   */
  drain(): Promise<number> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = this.rounds();
    return this.inflight;
  }

  /**
   * 连续执行轮次，直到某轮结束时没有新的 drain 请求。inflight 在最后一次检查 again 的同一个同步步骤里清掉，
   * 两者之间不让出，所以不会漏掉在此之前到达的 drain 请求。
   */
  private async rounds(): Promise<number> {
    let written = 0;
    try {
      for (;;) {
        this.again = false;
        written += await this.round();
        if (!this.again) return written;
      }
    } finally {
      this.inflight = undefined;
    }
  }

  private async round(): Promise<number> {
    const [rows] = await this.deps.db.query<[OpsJobRow[]]>(
      `SELECT id, command, input, actor, task, created_at FROM ops_job WHERE state = 'queued' ORDER BY created_at LIMIT ${BATCH_LIMIT};`,
    );
    let written = 0;
    for (const row of (rows ?? []).slice(0, BATCH_LIMIT)) {
      try {
        if (!(await this.mayClaim(row))) continue;
        if (await this.handle(row)) written++;
      } catch (err) {
        // 单个作业异常只记录，不中断本轮。
        this.deps.log?.(`运维作业 ${String(row.id)} 处理异常：${clipChars(scrub(errorText(err)), MESSAGE_LIMIT_CHARS)}`);
      }
    }
    return written;
  }

  /** 在注入的恢复下重发一个幂等状态写；不可恢复时按原样抛出（恢复失败的原因挂在 cause 上）。 */
  private async writeWithScopeRecovery<T>(write: () => Promise<T>, error: unknown): Promise<T> {
    return await retryAfterSessionRecovery(write, this.deps.scopeRecovery?.(), error);
  }

  /**
   * ops_* 作业只由持有该员工租约的执行端认领：本机不持有且入队不久的作业留给持有者。
   * 入队超过 HOLDER_WINDOW_MS 仍无人认领时，任何执行端都可认领，由 opsCall 以 no_lease 写回错误，不会一直停在 queued。
   */
  private async mayClaim(row: OpsJobRow): Promise<boolean> {
    // Retired jobs may still arrive from a rolling-release peer. Claim only to mark
    // them failed; never invoke a host, browser, or webhook through the runner.
    if(row.command===MCP_EXECUTOR_WAKE_JOB)return true;
    if(row.command===PASEO_WAKE_JOB){try{const envelope=parsePaseoWakeEnvelope(jobInput(row.input)); if(!envelope)return true; if(matchesPaseoNativeRunner(envelope.runnerId,this.deps.runner))return true; const [stamp]=await this.deps.db.query<[string]>('RETURN <string>time::now();'); return Date.parse(stamp)>createdAtMs(row.created_at)+20000;}catch{return false;}}
    if(row.command===MCP_CLOUD_ASSET_JOB){
      try{
        const job=parseMcpCloudAssetJobInput(jobInput(row.input));
        const asset=resolveComputeAsset(job.project,job.assetId,job.scope);
        // Expired jobs cannot execute; any runner may mark stale abandoned rows safely failed.
        return Date.parse(job.expiresAt)<=Date.now()||asset.target.nodeId===this.deps.runner;
      }catch{return true;} // malformed jobs may be claimed to record a safe denial, never executed.
    }
    const { holds } = this.deps;
    if (!holds || typeof row.command !== 'string' || !row.command.startsWith('ops_')) return true;
    const actor = idOf(row.actor);
    const task = idOf(row.task);
    if (!actor || !task) return true; // 交给 route 判为 invalid，写回 error
    if (await holds({ actor, task })) return true;
    return Date.now() - createdAtMs(row.created_at) > HOLDER_WINDOW_MS;
  }

  /** 认领、执行并写回一个作业；返回是否写入了 done/error。 */
  private async handle(row: OpsJobRow): Promise<boolean> {
    const { db, runner } = this.deps;
    // 认领也是幂等的条件写：失权时经受控恢复在同一会话上重发一次；拿不到认领（已被别的执行端认领）不算错误。
    const [claimed] = await db.query<[unknown[]]>(CLAIM_SQL, { job: row.id, runner })
      .catch((error: unknown) => this.writeWithScopeRecovery(
        () => db.query<[unknown[]]>(CLAIM_SQL, { job: row.id, runner }), error));
    if (!claimed || claimed.length === 0) return false; // 已被其他执行端认领

    let outcome: Outcome;
    try {
      const value = await this.route(row);
      const command = typeof row.command === 'string' ? row.command : '';
      outcome = {
        state: 'done',
        result: command === 'mcp.verify_auth.issue' ? storeMcpVerifyAuthResult(value) : command===MCP_CLOUD_ASSET_JOB?storeCloudAssetResult(value):storeResult(value),
      };
    } catch (err) {
      const name=(err as {code?:unknown}|null)?.code;
      const safeCode=typeof name==='string'&&['invalid','forbidden','not_configured','upstream_error'].includes(name)?name:'upstream_error';
      const need=row.command===MCP_CLOUD_ASSET_JOB&&safeCode==='not_configured'?cloudAssetNeedOf(err):undefined;
      outcome = { state: 'error', error: row.command===MCP_EXECUTOR_WAKE_JOB?'forbidden: wake_channel_retired':row.command===MCP_CLOUD_ASSET_JOB?`${safeCode}: asset_execution_refused${need?'\nneed: '+JSON.stringify(need):''}`:failure(err) };
    }

    // 写回按原条件重发：`WHERE state = 'running' AND runner = $runner` 保证幂等——
    // 若副作用已执行而写回丢失（生产 dbd9adb9 等卡在 running 的根因），恢复后只补写状态，不重跑真实作业。
    if(row.command===PASEO_WAKE_JOB){
      const settle=paseoWakeSettlement(db,row.id,runner,row.actor,row.input,outcome);
      if(settle)return await settle().catch((error:unknown)=>this.writeWithScopeRecovery(settle,error));
    }
    const [written] = outcome.state === 'done'
      ? await db.query<[unknown[]]>(DONE_SQL, { id: row.id, runner, result: outcome.result })
          .catch((error: unknown) => this.writeWithScopeRecovery(
            () => db.query<[unknown[]]>(DONE_SQL, { id: row.id, runner, result: outcome.result }), error))
      : await db.query<[unknown[]]>(ERROR_SQL, { id: row.id, runner, error: outcome.error })
          .catch((error: unknown) => this.writeWithScopeRecovery(
            () => db.query<[unknown[]]>(ERROR_SQL, { id: row.id, runner, error: outcome.error }), error));
    if (!written || written.length === 0) {
      this.deps.log?.(`运维作业 ${String(row.id)} 状态已变化，未写回结果`);
      return false;
    }
    return true;
  }

  /** 按 command 路由到注入的执行函数；actor 缺失或为空一律 invalid。 */
  private async route(row: OpsJobRow): Promise<unknown> {
    const { command } = row;
    if (typeof command !== 'string') throw invalid('未知命令');
    if(command===MCP_EXECUTOR_WAKE_JOB)throw invalid('wake_channel_retired');
    const actor = idOf(row.actor);
    if (!actor || actor.trim() === '') throw invalid('作业缺少 actor');
    const input = jobInput(row.input);

    if(command===PASEO_WAKE_JOB){if(!this.deps.paseoWake)throw invalid('paseo_wake_unavailable');return this.deps.paseoWake(plainObject(input,'input'),idOf(row.id)??'');}
    if (command.startsWith('ops_')) {
      const task = idOf(row.task);
      if (!task || task.trim() === '') throw invalid('ops_* 作业缺少 task');
      const args = plainObject(input, 'input 必须是对象');
      // The marker is emitted inside the gateway's reservation/CREATE transaction; never
      // pass it (or a caller-selected environment) to the host command.
      if ('_dotRound' in args) {
        const round = plainObject(args._dotRound, '轮次无效');
        if (command !== 'ops_origin_backup_summary' || typeof round.delivery !== 'string' || !Number.isInteger(round.fence) ||
          Object.keys(args).some(key => key !== '_dotRound' && key !== 'limit')) throw invalid('轮次无效');
        const [rows] = await this.deps.db.query<[unknown[]]>(`SELECT VALUE id FROM $task
          WHERE state = 'doing' AND type = 'ops-origin-backup-summary' AND project = $project AND current_employee = $actor
          AND lease_expires_at > time::unix(time::now()) AND delivery_id = $delivery AND fence = $fence
          AND dot_offer.employee = $actor AND dot_offer.delivery = $delivery AND dot_offer.fence = $fence
          AND dot_offer.expires_at > time::unix(time::now())
          AND dot_accept.employee = $actor AND dot_accept.delivery = $delivery AND dot_accept.fence = $fence
          AND ${DOT_ROUTE_OPEN_SQL} AND $job IN dot_accept.jobs AND $def.enabled = true AND $def.provider = 'chatgpt-dot'
          AND $def.max_instances = 1 AND $def.dot_seat = $task AND $employee.revoked != true AND $employee.retired != true AND $employee.def = $def AND $employee.provider = 'chatgpt-dot';`,
          {task:new RecordId('task',task),project:new RecordId('project','surreal_ck'), actor,
            job:idOf(row.id), delivery:round.delivery,fence:round.fence,def:new RecordId('employee_def','chatgpt-dot-backup-summary'),
            employee:new RecordId('employee',actor)});
        if (!rows?.length) throw invalid('已过期的取证作业');
        return this.deps.opsCall({actor,task,tool:command,args:{limit:args.limit}});
      }
      return this.deps.opsCall({ actor, task, tool: command, args });
    }
    // MCP 绑定作业：无 task/租约；执行器内再次核验主体与 grant。
    if (command === 'mcp.verify_auth.issue' || command === 'mcp.cloud_diagnose.run' || command === 'mcp.device_verify.run' || command===MCP_CLOUD_ASSET_JOB) {
      if (!this.deps.mcpBound) throw invalid('当前执行端未注入 MCP 绑定执行器');
      return this.deps.mcpBound({
        command,
        input: plainObject(input, 'input 必须是对象'),
        actor,
        ...(command===MCP_CLOUD_ASSET_JOB?{jobId:idOf(row.id)}:{}),
      });
    }
    if (this.deps.runnerOnlyCommands.has(command)) {
      return this.deps.runnerOnly({ command, input: plainObject(input, 'input 必须是对象') });
    }
    if (command === 'host.exec') {
      return this.deps.hostExec(hostExecInput(input));
    }
    throw invalid('未知命令');
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
