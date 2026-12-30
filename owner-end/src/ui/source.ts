/**
 * 页面的数据来源：用老板自己的令牌直连公司库。
 * - 权限由库里的 DEFINE ACCESS（JWKS 校验 ma_hono 令牌）与表权限执行，和原后端用老板令牌连库完全一样。
 * - LIVE 只订阅记录 id，用作“哪张表变了”的失效通知；页面收到后重新计算。
 * - 大盘与看板用共享核心在浏览器里计算，结果过一次 JSON 序列化，和原 HTTP 接口的形状逐字段一致。
 * 本地设计模式（demo/server.ts）把本模块替换为 demo/source.ts，不连接任何数据库。
 */
import { AuthenticationError, InvalidSessionError, NotAllowedError, RecordId, Surreal, Table, ThrownError } from 'surrealdb';
import { readBoard, RUNNER_STALE_MS } from '../../../src/board.ts';
import type { Requirement } from '../../../src/iteration/requirements.ts';
import { readMessageChains, type MessageChain } from '../../../src/message-chain.ts';
import { readRuntimeDashboard, type HostMetrics, type RuntimeDashboard } from '../../../src/runtime-dashboard.ts';
import { BACKEND_OWNER_COMMANDS } from '../command-routing.ts';
import { LIVE_TABLES } from '../live-tables.ts';
import { accessToken, clearConfigCache, currentSession, loadConfig, refreshSession } from './auth.ts';
import { timeText } from './local-time.ts';
import { SessionKeeper } from './session-keeper.ts';
import type { OwnerBoard } from './types.ts';

export type LiveState = 'connecting' | 'live' | 'offline';

export interface LiveHandlers {
  change(tables: string[]): void;
  state(state: LiveState): void;
  unauthorized(): void;
  /** 明确拒绝老板身份时停止重连、提示切换账号；其余首次建立失败按退避重新打开。 */
  failed(diagnostic?: SourceDiagnostic): void;
}

/** 页面可见的脱敏连接诊断；不得包含 URL、令牌、完整响应正文或凭证。 */
export type SourcePhase = 'config' | 'auth' | 'db_connect' | 'rpc' | 'live_subscribe' | 'timeout' | 'network';
export interface SourceDiagnostic {
  phase: SourcePhase;
  code?: string;
  closeCode?: number;
  closeReason?: string;
  detail?: string;
}
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
function safeCode(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return String(value);
  if (typeof value === 'string' && SAFE_CODE.test(value)) return value;
  return undefined;
}
function safeReason(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const clean = value
    .replace(/wss?:\/\/[^\s]+/gi, '[ws]')
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[redacted]')
    .replace(/[^\p{L}\p{N}\s_.:，。；、（）()【】［］\[\]-]/gu, '')
    .trim()
    .slice(0, 160);
  return clean || undefined;
}
export function diagnosticFromError(error: unknown, phase: SourcePhase): SourceDiagnostic {
  const row = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const details = row.details && typeof row.details === 'object' ? row.details as Record<string, unknown> : {};
  const nested = details.details && typeof details.details === 'object' ? details.details as Record<string, unknown> : {};
  const code = safeCode(row.code) ?? safeCode(row.name) ?? safeCode(details.kind) ?? safeCode(nested.kind);
  const closeCode = typeof row.closeCode === 'number' && Number.isInteger(row.closeCode) ? row.closeCode
    : typeof row.code === 'number' && row.code >= 1000 && row.code <= 4999 ? row.code : undefined;
  const closeReason = safeReason(row.closeReason ?? row.reason ?? details.reason);
  const detail = safeReason(row instanceof Error ? row.message : row.message);
  return { phase, ...(code ? { code } : {}), ...(closeCode !== undefined ? { closeCode } : {}),
    ...(closeReason ? { closeReason } : {}), ...(detail ? { detail } : {}) };
}
/** 数据读取失败的分类：unauthorized 走重新登录，network 显示连接问题，其余显示原因。 */
export class SourceError extends Error {
  constructor(
    readonly code: 'unauthorized' | 'forbidden' | 'network' | 'unavailable',
    message = '',
    readonly diagnostic?: SourceDiagnostic,
  ) {
    super(message);
  }
}

/** 令牌在这之内到期就先续期再交给库，避免把将过期的令牌用于新会话。 */
const RENEW_WITHIN_MS = 5 * 60_000;
/** 同一批变更合并成一次通知，避免一次写入多表时页面连续重算。 */
const FLUSH_MS = 400;
/** 会话保活的检查间隔（按真实时钟判断，休眠唤醒后第一次检查就会补上）。 */
const SESSION_TICK_MS = 30_000;
const READ_TIMEOUT_MS = 25_000;
const WRITE_TIMEOUT_MS = 30_000;
/**
 * 弱网保活：SDK 默认 ping 后 10 秒没收到 pong 就关连接。老板端在跨洋弱网（约 50KB/s）上，
 * pong 会排在 LIVE 推送与大读之后超过 10 秒，于是每约 100 秒断一次；重连又触发全量重读与
 * 22 张表 LIVE 重注册，下一次 pong 依旧超时，形成死循环（2026-12-03 生产观测：每条连接
 * 101.5–103.5 秒、约 1.4MB 下行，重注册冲击共享的生产库）。放宽到 60 秒：真断线仍由
 * socket close 与下一次 ping 发现，只是不再把“慢”误判成“断”。
 */
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 60_000;

interface DbChannel {
  connection?: Promise<Surreal>;
  keeper?: SessionKeeper;
}

const readChannel: DbChannel = {};
const commandChannel: DbChannel = {};
let rejected = false;
let activeCommands = 0;
const commandIdleWaiters = new Set<() => void>();
/** 保活时发现令牌已无法续期：通知打开中的 LIVE 回登录页。 */
const sessionLost = new Set<() => void>();

function waitCommandsIdle(): Promise<void> {
  if (activeCommands === 0) return Promise.resolve();
  return new Promise((resolve) => commandIdleWaiters.add(resolve));
}

function leaveCommand(): void {
  activeCommands = Math.max(0, activeCommands - 1);
  if (activeCommands === 0) {
    for (const wake of [...commandIdleWaiters]) wake();
    commandIdleWaiters.clear();
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SourceError('network', message, { phase: 'timeout' })), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function token(): Promise<string | null> {
  const session = currentSession();
  if (session && session.expiresAt - Date.now() < RENEW_WITHIN_MS) await refreshSession();
  const value = await accessToken();
  if (!value) rejected = true;
  return value ?? null;
}

/**
 * 只有鉴权本身失败才算未登录（会清会话、回登录页）。表权限拒绝、库里事件抛出的业务错误等按普通错误处理，
 * 不能因为消息里带 token / permission / expired 之类的词就退出登录。
 */
export function isAuthFailure(error: unknown): boolean {
  if (rejected) return true;
  if (error instanceof SourceError) return error.code === 'unauthorized';
  if (error instanceof AuthenticationError || error instanceof InvalidSessionError) return true;
  return error instanceof NotAllowedError && (error.isTokenExpired || error.isInvalidAuth);
}

/**
 * 只识别建连阶段 055 AUTHENTICATE 的明确拒绝。业务 THROW、表权限和网络错误不能
 * 清空登录态；也不能把库返回的其它原文、地址或令牌交给页面。
 */
export function ownerAdmissionError(error: unknown): SourceError | undefined {
  if (!(error instanceof ThrownError)) return undefined;
  if (error.message === 'An error occurred: 老板身份不在部署名单内') {
    return new SourceError('forbidden', '当前账号未获老板端授权，请核对登录账号和部署名单。', { phase: 'auth', code: 'owner_not_allowed' });
  }
  if (error.message === 'An error occurred: 令牌签发方不属于公司库') {
    return new SourceError('forbidden', '登录签发方与公司库配置不一致，请核对登录配置。', { phase: 'auth', code: 'issuer_mismatch' });
  }
  return undefined;
}

async function open(channel: DbChannel): Promise<Surreal> {
  const cfg = await loadConfig();
  if (!cfg.db?.url || !cfg.db.namespace || !cfg.db.database) {
    clearConfigCache();
    throw new SourceError('unavailable', '登录配置缺少公司库地址或库名', { phase: 'config' });
  }
  const dbConfig = cfg.db;
  const db = new Surreal({ streaming: false, pingInterval: PING_INTERVAL_MS, pongTimeout: PONG_TIMEOUT_MS });
  rejected = false;
  const authenticateAndUse = async () => {
    const value = await token();
    if (!value) throw new SourceError('unauthorized', '登录已过期，请重新登录', { phase: 'auth', code: 'missing_token' });
    // SurrealDB token sessions are established in three explicit RPC steps.
    // Passing namespace/database/authentication into connect caused production WSS to return Method not allowed.
    await db.authenticate(value);
    await db.use({ namespace: dbConfig.namespace, database: dbConfig.database });
  };
  const session = new SessionKeeper(authenticateAndUse);
  db.subscribe('connected', () => session.authenticated());
  try {
    // SDK 在首次握手前也会无限重连；共享首读不能一直等在同一个未决 Promise。
    await withTimeout(db.connect(cfg.db.url, {
      reconnect: { enabled: true, attempts: -1, retryDelay: 1000, retryDelayMax: 30_000 },
    }), READ_TIMEOUT_MS, '连接公司库超时，请稍后重试');
    await withTimeout(authenticateAndUse(), READ_TIMEOUT_MS, '公司库身份校验超时，请稍后重试');
  } catch (error) {
    await db.close().catch(() => undefined);
    const denied = ownerAdmissionError(error);
    if (denied) throw denied;
    if (isAuthFailure(error)) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('unauthorized', '登录校验失败，请重新登录', diagnosticFromError(error, 'auth'));
    }
    // 启动失败后下次从同源重新取公开配置，避免继续复用本标签页里失效的旧地址。
    clearConfigCache();
    throw error instanceof SourceError ? error
      : new SourceError('network', '公司库连接或身份校验失败，请稍后重试', diagnosticFromError(error, 'db_connect'));
  }
  session.authenticated();
  channel.keeper = session;
  setInterval(() => {
    session.ensure().catch((error: unknown) => {
      // 网络问题交给 SDK 重连与下一次检查；令牌续不上才回登录页。
      if (isAuthFailure(error)) for (const fn of [...sessionLost]) fn();
    });
  }, SESSION_TICK_MS);
  return db;
}

/** 库回复会话过期（details: Auth / SessionExpired）。SDK 没有对应的判断属性。 */
export function isSessionExpired(error: unknown): boolean {
  const details = (error as { details?: { kind?: string; details?: { kind?: string } } } | null)?.details;
  return error instanceof NotAllowedError && details?.kind === 'Auth' && details.details?.kind === 'SessionExpired';
}

/**
 * 读数据前确保会话未过期（休眠唤醒后计时器可能还没来得及续期）；
 * 仍收到会话过期就立即重新鉴权（同时触发 LIVE 重建）并重试一次。
 * priority=false 的后台读取会在有交互命令执行时让路，避免抢占单条 WSS 带宽。
 */
async function withSession<T>(
  read: (db: Surreal) => Promise<T>,
  retry = true,
  priority = false,
  timeoutMs = READ_TIMEOUT_MS,
  channel: DbChannel = readChannel,
): Promise<T> {
  if (!priority && activeCommands > 0) await waitCommandsIdle();
  const db = await database(channel);
  await channel.keeper?.ensure();
  try {
    return await withTimeout(read(db), timeoutMs, '公司库响应超时，请稍后重试');
  } catch (error) {
    if (!channel.keeper || !isSessionExpired(error)) throw error;
    await channel.keeper.ensure(true);
    if (!retry) throw new SourceError('network', '与公司库的会话已过期并已恢复，请重试');
    return withTimeout(read(db), timeoutMs, '公司库响应超时，请稍后重试');
  }
}

/** 通道内复用一个连接；连接失败后下次调用重新建立。 */
function database(channel: DbChannel = readChannel): Promise<Surreal> {
  if (!channel.connection) {
    channel.connection = open(channel).catch((error) => {
      channel.connection = undefined;
      throw error;
    });
  }
  return channel.connection;
}

function classify(error: unknown, phase: SourcePhase = 'rpc'): SourceError {
  if (error instanceof SourceError) return error;
  if (isAuthFailure(error)) return new SourceError('unauthorized', '登录校验失败，请重新登录', diagnosticFromError(error, 'auth'));
  return new SourceError('network', '公司库连接或身份校验失败，请稍后重试', diagnosticFromError(error, phase));
}

/** 轻量归一化：把 RecordId / Date / DateTime 等 SDK 对象转为字符串，避免全量 JSON 序列化卡顿；安全透传 undefined。 */
function normalizePlain<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString() as unknown as T;
  const jsonable = value as { toJSON?: () => unknown; toDate?: () => Date };
  if (typeof jsonable.toJSON === 'function') {
    const next = jsonable.toJSON();
    if (next !== value) return normalizePlain(next) as T;
  }
  if (typeof jsonable.toDate === 'function') return jsonable.toDate().toISOString() as unknown as T;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : normalizePlain(item))) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = normalizePlain(v);
  }
  return out as T;
}

const keyOf = (value: unknown): string =>
  value !== null && typeof value === 'object' && 'id' in value ? String((value as { id: unknown }).id) : String(value ?? '');

export async function readDashboardData(): Promise<RuntimeDashboard> {
  try {
    return normalizePlain(await withSession((db) => readRuntimeDashboard(db, { timingTtlMs: 5 * 60_000 })));
  } catch (error) {
    throw classify(error);
  }
}

export interface HeartbeatPatch {
  at: number;
  beats: Array<{ runner: string; host?: string; at?: number }>;
  telemetry: Array<{ runner: string; node?: string; at?: number; metrics?: HostMetrics }>;
}

/** 仅刷新心跳与资源遥测，用于 runner_heartbeat 变更时原地更新主机状态而不重算整份大盘。 */
export async function readHeartbeatsData(): Promise<HeartbeatPatch> {
  try {
    return normalizePlain(await withSession(async (db) => {
      const [beats, telemetry] = await db.query<[
        Array<{ runner: string; host?: string; at?: unknown }>,
        Array<{ runner: string; node?: string; at?: unknown; metrics?: HostMetrics }>,
      ]>(
        'SELECT runner, host, at FROM runner_heartbeat;\nSELECT runner, node, at, metrics FROM company_meta WHERE kind = "runner_telemetry";',
      );
      const ms = (v: unknown): number | undefined => {
        if (typeof v === 'number') return v;
        if (!v) return undefined;
        const t = new Date(typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate() : String(v)).getTime();
        return Number.isFinite(t) ? t : undefined;
      };
      return {
        at: Date.now(),
        beats: (beats ?? []).map((b) => ({ runner: String(b.runner), host: b.host ? String(b.host) : undefined, at: ms(b.at) })),
        telemetry: (telemetry ?? []).map((t) => ({
          runner: String(t.runner),
          node: typeof t.node === 'string' ? t.node : undefined,
          at: ms(t.at),
          metrics: t.metrics,
        })),
      };
    }));
  } catch (error) {
    throw classify(error);
  }
}

/** 单条点查派工开关，替代扫全表的 status 命令，也不拉起 commands.js 分块。 */
export async function readDispatchPausedData(): Promise<{ paused: boolean }> {
  try {
    return await withSession(async (db) => {
      const [rows] = await db.query<[unknown[]]>('SELECT VALUE paused FROM company_meta:config;');
      return { paused: rows?.[0] === true };
    });
  } catch (error) {
    throw classify(error);
  }
}

/** 裁剪字段读取任务列表，不拉长正文，也不拉起 commands.js 分块。 */
export async function readTaskSummariesData(): Promise<Array<Record<string, unknown>>> {
  try {
    return normalizePlain(await withSession(async (db) => {
      const [rows] = await db.query<[Array<Record<string, unknown>>]>(
        `SELECT id, title, state, project, executor_role, reviewer_role, type, parent, runtime_execution, created_at, updated_at,
                incident_escalation_level, incident_red, incident_priority_boost, incident_substitute,
                incident_substitute_reason, incident_escalation_at, incident_escalation_reason, incident_recovered_at,
                incident_severity, incident_source, incident_key
         FROM task ORDER BY created_at DESC LIMIT 300;`,
      );
      return rows ?? [];
    }));
  } catch (error) {
    throw classify(error);
  }
}

/** 执行端写入的派工停滞状态（原因、起始时间）；没有记录即未停滞。 */
export async function readDispatchStallData(): Promise<Record<string, unknown>> {
  try {
    return normalizePlain(await withSession(async (db) => {
      const [row, beats] = await db.query<[Record<string, unknown> | undefined, Array<{ at?: unknown }>]>(
        'SELECT stalled, reason, detail, since, at, skipped, consecutive FROM ONLY company_meta:dispatch_stall;\nSELECT at FROM runner_heartbeat;',
      );
      if (row?.stalled === true) return row;
      const times = (beats ?? []).map(beat => {
        const at = beat.at as { toDate?: () => Date } | string | undefined;
        return at && typeof at === 'object' && typeof at.toDate === 'function' ? at.toDate().getTime()
          : typeof at === 'string' ? Date.parse(at) : typeof at === 'number' ? at : NaN;
      }).filter(Number.isFinite);
      const latest = times.length ? Math.max(...times) : NaN;
      if (Number.isFinite(latest) && Date.now() - latest > RUNNER_STALE_MS) {
        return { stalled: true, reason: 'runner_offline', detail: `最近心跳 ${timeText(latest)}`,
          since: new Date(latest).toISOString(), at: new Date().toISOString() };
      }
      return row ?? { stalled: false };
    })) as Record<string, unknown>;
  } catch (error) {
    throw classify(error);
  }
}

/** 批量读取需求列表与活跃执行阶段（2 条 SQL 替代 1+20×4 条 N+1）。 */
export async function readRequirementsWithStageData(project?: string, offset = 0): Promise<Array<Requirement & { stage?: string }>> {
  try {
    return normalizePlain(await withSession(async (db) => {
      const [rows] = await db.query<[Array<Record<string, unknown>>]>(
        'SELECT * FROM product_requirement WHERE $project = NONE OR project = $project ORDER BY updated_at DESC, id LIMIT 100 START $offset;',
        { project: project || undefined, offset },
      );
      const list = (rows ?? []).map((r) => ({ ...r, id: keyOf(r.id) })) as Array<Requirement & { stage?: string }>;
      const active = list.filter((r) => r.state === 'release_pending' || r.state === 'implementing').slice(0, 20);
      if (active.length) {
        const ids = active.map((r) => new RecordId('requirement_execution', `${r.id}:${r.approved_revision ?? r.revision}`));
        const [execRows] = await db.query<[Array<{ id: unknown; stage?: string }>]>(
          'SELECT id, stage FROM requirement_execution WHERE id IN $ids;',
          { ids },
        ).catch(() => [[]]);
        const stageBy = new Map((execRows ?? []).map((e) => [keyOf(e.id), e.stage]));
        for (const r of active) {
          const stage = stageBy.get(`${r.id}:${r.approved_revision ?? r.revision}`);
          if (stage) r.stage = stage;
        }
      }
      return list;
    }));
  } catch (error) {
    throw classify(error);
  }
}

/** 该命令能否在页面里直接执行。读服务端配置或调外部服务的命令仍经 /api/cmd。 */
export function runsInPage(command: string): boolean {
  return !BACKEND_OWNER_COMMANDS.has(command);
}

/** 令牌里的 sub：审计与核心写入里记录的老板身份，与服务端从已验签令牌取得的一致。 */
function ownerSub(): string {
  const raw = currentSession()?.accessToken.split('.')[1];
  if (!raw) throw new SourceError('unauthorized');
  try {
    const payload = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown };
    if (typeof payload.sub === 'string' && payload.sub) return payload.sub;
  } catch {
    // 落到下方
  }
  throw new SourceError('unauthorized');
}

/**
 * 在页面里执行老板命令：老板令牌直连，用与服务端相同的 dispatch 与审计（commands.ts）。
 * 业务错误原样抛出（由调用方按 errors.ts 的同一套规则映射）；鉴权失败抛 SourceError('unauthorized')。
 */
export async function runOwnerCommand(command: string, input: Record<string, unknown>): Promise<unknown> {
  // 命令执行链（共享核心的大部分）单独成块，第一次在页面里执行命令时才下载。
  activeCommands++;
  try {
    const { parseCommandBody, runOwnerCommandOn } = await import('../commands.ts');
    const body = parseCommandBody({ command, input });
    const actor = ownerSub();
    // 一条命令可能分多条语句写库，会话中途过期时前面的写入已生效，所以不自动重试，交给老板重试。
    // 命令走独立 WSS 连接，不与大盘/看板读取及 LIVE 订阅争抢队头阻塞。
    return normalizePlain(await withSession((db) => runOwnerCommandOn({}, db, actor, body.command, body.input), false, true, WRITE_TIMEOUT_MS, commandChannel));
  } catch (error) {
    if (error instanceof SourceError || isAuthFailure(error)) throw classify(error);
    throw error;
  } finally {
    leaveCommand();
  }
}

export async function readBoardData(): Promise<OwnerBoard> {
  try {
    return normalizePlain(await withSession(readBoard)) as unknown as OwnerBoard;
  } catch (error) {
    throw classify(error);
  }
}

/** 消息链与看板一样直接读库：页面每次实时刷新都会读，不走命令通道（那里每次调用都记一条审计）。 */
export async function readChainsData(): Promise<MessageChain[]> {
  try {
    return normalizePlain(await withSession(readMessageChains));
  } catch (error) {
    throw classify(error);
  }
}

/**
 * 订阅全部老板端表的变更。连上（含断线重连成功）时通知 ['*'] 让页面全量重读；
 * 断线重连后 SDK 会自动重建托管的 LIVE 订阅（ManagedLiveSubscription 在 connected 时重新注册）。
 * LIVE 绑定注册时的会话，会话 15 分钟到期后不再推送：每次定期重新鉴权后（见 session-keeper.ts）在新会话下重建全部订阅；
 * 会话可能已失效过（休眠、节流）时再全量重读补上空档。
 * 返回的函数关闭订阅（连接保留给数据读取复用）。
 */
export function openLive(handlers: LiveHandlers): () => void {
  let closed = false;
  const offs: Array<() => void> = [];
  const subs: Array<{ off(): void; kill(): Promise<void> }> = [];
  const pending = new Set<string>();
  let flush: ReturnType<typeof setTimeout> | undefined;
  const scheduleFlush = () => {
    flush ??= setTimeout(() => {
      flush = undefined;
      if (closed) return;
      if (activeCommands > 0) {
        void waitCommandsIdle().then(() => {
          if (!closed && pending.size) scheduleFlush();
        });
        return;
      }
      const tables = [...pending];
      pending.clear();
      if (tables.length) handlers.change(tables);
    }, FLUSH_MS);
  };
  const changed = (table: string) => {
    if (closed) return;
    pending.add(table);
    scheduleFlush();
  };
  const drop = (list: typeof subs) => {
    for (const sub of list) {
      sub.off();
      void sub.kill().catch(() => undefined);
    }
  };
  const release = () => drop(subs.splice(0));
  /** 并发在当前会话下注册全部新订阅，再撤掉旧的，替换期间不漏推送。 */
  const subscribeAll = async (db: Surreal) => {
    const fresh: typeof subs = [];
    try {
      await Promise.all(LIVE_TABLES.map(async (table) => {
        if (closed) return;
        const live = await db.live(new Table(table)).fields('id');
        if (closed) {
          void live.kill().catch(() => undefined);
          return;
        }
        fresh.push({ off: live.subscribe(() => changed(table)), kill: () => live.kill() });
      }));
    } catch (error) {
      drop(fresh);
      throw error;
    }
    if (closed) drop(fresh);
    else drop(subs.splice(0, subs.length, ...fresh));
  };
  const fail = (error: unknown) => {
    if (closed) return;
    handlers.state('offline');
    if (isAuthFailure(error)) handlers.unauthorized();
    else handlers.failed(diagnosticFromError(error, error instanceof SourceError && error.code === 'forbidden' ? 'auth' : 'live_subscribe'));
  };

  void (async () => {
    handlers.state('connecting');
    try {
      const db = await database(readChannel);
      if (closed) return;
      offs.push(
        db.subscribe('connected', () => {
          if (closed) return;
          handlers.state('live');
          handlers.change(['*']);
        }),
        db.subscribe('reconnecting', () => { if (!closed) handlers.state('offline'); }),
        db.subscribe('disconnected', () => {
          if (closed) return;
          handlers.state('offline');
          if (rejected) handlers.unauthorized();
        }),
      );
      const lost = () => { if (!closed) { handlers.state('offline'); handlers.unauthorized(); } };
      sessionLost.add(lost);
      offs.push(() => sessionLost.delete(lost));
      if (readChannel.keeper) {
        offs.push(readChannel.keeper.onRenewed((lapsed) => {
          if (closed) return;
          subscribeAll(db).then(() => {
            if (closed || !lapsed) return;
            handlers.state('live');
            handlers.change(['*']);
          }, fail);
        }));
      }
      await subscribeAll(db);
      if (closed) return;
      // 首次建连成功不再广播 ['*']：各 store 与页面挂载时已触发首读，避免首屏刚读完再全量重读一遍。
      handlers.state('live');
    } catch (error) {
      fail(error);
    }
  })();

  return () => {
    closed = true;
    clearTimeout(flush);
    for (const off of offs.splice(0)) off();
    release();
  };
}
