/**
 * 执行端任务队列（ops_job）。只有执行端（本机服务）能执行的命令先排队，网关最多等 25 秒，
 * 超时返回 pending 与 jobId，之后用 ops.job.get 取结果。
 * 执行端把 state 改为 running，完成后写 result（done）或 error（error）。input、result、error 按 058 存 JSON 文本。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError, CORE_ERROR_CODES } from '../../src/core-errors.ts';
import { boundedInt, isoOf, keyOf, parsedJson, textOf, type Row } from './rows.ts';

export const JOB_WAIT_MS = 25_000;
const POLL_MS = 500;

export type JobState = 'queued' | 'running' | 'done' | 'error';

export interface JobRequest {
  command: string;
  input: Record<string, unknown>;
  actorKind: 'owner' | 'agent';
  actor: string;
  task?: string;
}

export interface JobRecord {
  id: string;
  command: string;
  state: JobState;
  result?: unknown;
  error?: unknown;
  actor_kind?: string;
  actor?: string;
  created_at?: unknown;
  started_at?: unknown;
  finished_at?: unknown;
  runner?: string;
}

export type JobOutcome =
  | { state: 'done'; result: unknown }
  | { state: 'error'; code: string; message: string; need?: string[] }
  | { state: 'pending' };

/** 等待超时：任务仍在队列或执行中，调用方应返回 202 并附 jobId。 */
export class PendingJob extends Error {
  readonly jobId: string;

  constructor(jobId: string) {
    super('执行端尚未完成，请稍后用 ops.job.get 取结果');
    this.name = 'PendingJob';
    this.jobId = jobId;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 排队一个执行端任务，返回 jobId。 */
export async function enqueueJob(db: Surreal, job: JobRequest, now: Date = new Date(), reservedWakeId?:string): Promise<string> {
  if(reservedWakeId!==undefined&&(job.command!=='mcp.executor_wake.run'||!/^([a-f\d]{8}-([a-f\d]{4}-){3}[a-f\d]{12})$/i.test(reservedWakeId))) throw new CompanyError('invalid','wake_job_invalid');
  const id = reservedWakeId??crypto.randomUUID();
  const content: Record<string, unknown> = {
    command: job.command,
    input: JSON.stringify(job.input),
    actor_kind: job.actorKind,
    actor: job.actor,
    state: 'queued',
    created_at: now,
  };
  if (job.task) content.task = new RecordId('task', job.task);
  await db.query('CREATE $job CONTENT $content;', { job: new RecordId('ops_job', id), content });
  return id;
}

/** 文本列里的 JSON 尽量还原为对象；不是 JSON 的原样返回。 */
function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** 读取一个任务；不存在时返回 undefined。 */
export async function readJob(db: Surreal, id: string): Promise<JobRecord | undefined> {
  const [rows] = await db.query<[JobRecord[]]>('SELECT * FROM $job;', { job: new RecordId('ops_job', id) });
  const row = rows?.[0];
  if (!row) return undefined;
  return { ...row, id, result: parsed(row.result), error: parsed(row.error) };
}

type ErrorCode = ConstructorParameters<typeof CompanyError>[0];

// 全部错误码的列表与编译期检查都在 src/core-errors.ts，网关客户端共用同一份。
export { CORE_ERROR_CODES };

const KNOWN_CODES: ReadonlySet<string> = new Set<string>(CORE_ERROR_CODES);

/** 执行端把失败写成 `${code}: ${message}`，带修复建议时行尾再挂机器可读的 `\nneed: [...]` 后缀。 */
const JOB_FAILURE_LINE = /^([A-Za-z_][A-Za-z0-9_]*): ([\s\S]*?)(?:\nneed: (\[[\s\S]*\]))?$/;
/** need 后缀解析：JSON 数组，元素限于字符串，最多 8 项，异常即放弃（不猜）。 */
const NEED_LIMIT = 8;

function needOf(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || !raw.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > NEED_LIMIT) return undefined;
    if (!parsed.every((item) => typeof item === 'string' && item.length > 0)) return undefined;
    return parsed as string[];
  } catch {
    return undefined;
  }
}

/**
 * 还原执行端记录的失败：优先对象形态（历史行），其次解析 `${code}: ${message}`（+\nneed: [...]）字符串形态，
 * 都不匹配则按通用上游失败处理（不猜测类别，不把执行端未写的内容编造出来）。
 */
function errorFields(value: unknown): { code: string; message: string; need?: string[] } {
  if (typeof value === 'string') {
    const match = JOB_FAILURE_LINE.exec(value);
    if (match) {
      const [, code = '', message = '', need = ''] = match;
      return { code, message: message.trim() || '执行端任务失败', ...(needOf(need) ? { need: needOf(need)! } : {}) };
    }
    return { code: 'upstream_error', message: '执行端任务失败' };
  }
  const record = typeof value === 'object' && value !== null ? value as { code?: unknown; message?: unknown; need?: unknown } : {};
  return {
    code: typeof record.code === 'string' ? record.code : 'upstream_error',
    message: typeof record.message === 'string' ? record.message : '执行端任务失败',
    ...(needOf(record.need) ? { need: needOf(record.need)! } : {}),
  };
}

/** 把执行端记录的失败还原为 CompanyError，供接口统一映射。未知错误码按上游失败处理；need 作为脱敏 details 保留。 */
export function jobFailure(outcome: { code: string; message: string; need?: string[] }): CompanyError {
  const code = KNOWN_CODES.has(outcome.code) ? outcome.code as ErrorCode : 'upstream_error';
  return new CompanyError(code, outcome.message, false, outcome.need ? { need: outcome.need } : undefined);
}

/** 等待任务结束，最多 waitMs 毫秒。 */
export async function waitForJob(db: Surreal, id: string, waitMs = JOB_WAIT_MS, strictDeadline = false): Promise<JobOutcome> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    // Only bounded asset jobs have an authorization deadline. Keep the old
    // one-read-at-zero behavior for other owner/job APIs.
    if (strictDeadline && Date.now() >= deadline) return { state: 'pending' };
    const job = await readJob(db, id);
    if (strictDeadline && Date.now() >= deadline) return { state: 'pending' };
    if (job?.state === 'done') return { state: 'done', result: job.result };
    if (job?.state === 'error') return { state: 'error', ...errorFields(job.error) };
    if (Date.now() >= deadline) return { state: 'pending' };
    await sleep(strictDeadline ? Math.min(POLL_MS, Math.max(0, deadline - Date.now())) : POLL_MS);
  }
}

/**
 * 覆写作业 result 为脱敏后的摘要（用于 MCP verify_auth：同步取回票据后立即剥除明文）。
 * 仅在仍为 done 时写入；失败忽略（不回滚调用方已拿到的回执）。
 */
export async function scrubJobResult(db: Surreal, id: string, safeResult: unknown): Promise<void> {
  try {
    await db.query(
      "UPDATE $job SET result = $result WHERE state = 'done';",
      { job: new RecordId('ops_job', id), result: JSON.stringify(safeResult ?? null) },
    );
  } catch {
    /* 剥除失败不抬高为调用失败：票据已在合法调用方回执中。 */
  }
}

export const JOB_STATES: readonly JobState[] = ['queued', 'running', 'done', 'error'];

/** 页面看到的作业（字段名与页面一致）。列表不带 input 与 result，详情带。 */
export interface JobView {
  id: string;
  command: string;
  state: JobState;
  actorKind: string | null;
  actor: string | null;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  runner: string | null;
  error: unknown;
  input?: unknown;
  result?: unknown;
}

const textOrNull = (value: unknown): string | null => typeof value === 'string' && value ? value : null;

function viewOf(row: Row, detail: boolean): JobView {
  const command = String(row.command ?? '');
  const view: JobView = {
    id: keyOf(row.id),
    command,
    state: String(row.state) as JobState,
    actorKind: textOrNull(row.actor_kind),
    actor: textOrNull(row.actor),
    createdAt: isoOf(row.created_at),
    startedAt: isoOf(row.started_at),
    finishedAt: isoOf(row.finished_at),
    runner: textOrNull(row.runner),
    error: parsedJson(row.error) ?? null,
  };
  if (detail) {
    view.input = parsedJson(row.input) ?? null;
    const rawResult = parsedJson(row.result) ?? null;
    // MCP 验证票据作业：对外详情永不回显 ticket 明文（同步 waitForJob 走 readJob 原样，由适配器读后覆写）。
    view.result = command === 'mcp.verify_auth.issue'
      ? (awaitableVerifyAuthAuditSafe(rawResult))
      : rawResult;
  }
  return view;
}

/** 避免 jobs.ts 静态依赖 mcp-verify 模块进部分图；运行时动态剥除明文与密封密文。 */
function awaitableVerifyAuthAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  for (const key of [
    'ticket', 'sealedTicket', 'deliverySeal', 'token', 'accessToken',
    'password', 'secret', 'session', 'refreshToken', 'privateKey',
  ]) {
    delete row[key];
  }
  return row;
}

/** 作业列表，新的在前；state 可选筛选。 */
export async function listJobs(db: Surreal, input: Record<string, unknown>): Promise<JobView[]> {
  const limit = boundedInt(input.limit, 50, 200);
  const state = input.state === undefined || input.state === null || input.state === '' ? undefined : String(input.state);
  if (state !== undefined && !JOB_STATES.includes(state as JobState)) throw new CompanyError('invalid', 'state invalid');
  const [rows] = await db.query<[Row[]]>(
    `SELECT * FROM ops_job ${state ? 'WHERE state = $state' : ''} ORDER BY created_at DESC LIMIT $limit;`,
    { limit, ...(state ? { state } : {}) });
  return (rows ?? []).map((row) => viewOf(row, false));
}

/**
 * 作业是否由该员工发起（员工取作业详情时用：只能取自己的）。作业不存在、id 不合法都视为否，不泄露作业是否存在。
 */
export async function jobOwnedBy(db: Surreal, id: unknown, employee: string): Promise<boolean> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return false;
  const [rows] = await db.query<[Array<{ actor_kind?: unknown; actor?: unknown }>]>(
    'SELECT actor_kind, actor FROM $job;', { job: new RecordId('ops_job', id) });
  const row = rows?.[0];
  return row?.actor_kind === 'agent' && row.actor === employee;
}

/** 单个作业的详情（含 input 与 result）；不存在即 not_found。 */
export async function jobDetail(db: Surreal, id: string): Promise<JobView> {
  const [rows] = await db.query<[Row[]]>('SELECT * FROM $job;', { job: new RecordId('ops_job', id) });
  const row = rows?.[0];
  if (!row) throw new CompanyError('not_found', 'job not found');
  return viewOf(row, true);
}

/**
 * ops.job.get 的结果：{ job: 作业详情 }。老板端命令（commands.ts）与网关测试替身共用这一个函数，
 * 网关客户端按这个包装解析，形状只在这里定义。
 */
export async function jobGet(db: Surreal, input: Row): Promise<{ job: JobView }> {
  return { job: await jobDetail(db, textOf(input.id, 'id', 200)) };
}
