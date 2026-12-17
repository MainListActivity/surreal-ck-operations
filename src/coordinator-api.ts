/**
 * 协调身份的命令（#2357）：读进度与报告，按授权范围与能力判定。每次调用（含拒绝与失败）都写一条 ops_audit，
 * 记真实调用身份 coordinator:<sub>、命令与任务；参数与结果只存摘要。写动作（派工、退回、解阻、接管）同样先核对能力
 * 与任务范围，再在事务内复核凭证、范围与版本，记任务 audit 并写本条 ops_audit。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { audit, guardRowsOf, HARD_OWNER_ONLY, matchesCommand, protectedOwnerOnlyOf } from './command-guard.ts';
import { coordInScope, judgeCoord, type CoordPrincipal, type CoordScope } from './coordinator.ts';
import { coordAdjudicate } from './coordinator-adjudication.ts';
import { coordDispatch, coordReturn, coordTakeover, coordUnblock, readCoordSeat } from './coordinator-actions.ts';
import { CompanyError } from './core-errors.ts';
import { isoDateTimeOf, isoSecondsOf } from './iso-time.ts';
import type { ReportFacts } from './self-test.ts';
import { clip, redactText } from './ops/redact.ts';
import { buildSubmission, type SubmissionAuditRow } from './submission-receipt.ts';

/** 单次进度明细的上限；汇总总数不受分页影响，超出时明示 truncated。 */
export const COORD_PROGRESS_LIMIT_MAX = 100;
const PROGRESS_LIMIT_DEFAULT = 50;
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** 进度与详情共用的任务列；goal.project 是目标所属项目（任务没有覆盖时的有效项目）。created_at 只为排序：没有进展的任务按创建时间倒序。 */
const TASK_COLUMNS = 'id, title, state, project, goal.project AS goal_project, executor_role, reviewer_role, current_employee, lease_expires_at, progress_at, created_at, blocked_to, resume_state, delivery_id, fence';

interface TaskRow {
  id?: unknown;
  title?: unknown;
  state?: unknown;
  project?: unknown;
  goal_project?: unknown;
  executor_role?: unknown;
  reviewer_role?: unknown;
  current_employee?: unknown;
  lease_expires_at?: unknown;
  progress_at?: unknown;
  blocked_to?: unknown;
  resume_state?: unknown;
  delivery_id?: unknown;
  fence?: unknown;
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
/** RecordId 或 "table:key" 文本的键；其余为空。 */
const keyOf = (value: unknown, table: string): string | undefined => {
  if (value instanceof RecordId) return String(value.id);
  if (typeof value === 'string' && value.startsWith(`${table}:`)) return value.slice(table.length + 1);
  return undefined;
};
/**
 * 时间：任务的租约与进展字段是 unix 秒，审计与验收证据的 at 是数据库 datetime。
 * SDK 2.2.2 给的 datetime 是 DateTime 对象（不是 Date 实例，instanceof Date 为 false），String() 即带纳秒的 ISO 文本；
 * 只认 Date 会把这类时间全部读成 null，所以 datetime 走共用的毫秒 ISO 归一化（与协调席快照同一条转换）。
 */
const isoOf = (value: unknown): string | null => {
  if (typeof value === 'number') return isoSecondsOf(value);
  const iso = isoDateTimeOf(value);
  return iso === '' ? null : iso;
};
const clipped = (value: unknown, max: number): string | null => (typeof value === 'string' ? clip(redactText(value), max) : null);

/** 任务键：接受 task: 前缀；格式不合格即 invalid。 */
function taskIdOf(input: Record<string, unknown>): string {
  const raw = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  const id = raw.startsWith('task:') ? raw.slice(5) : raw;
  if (!TASK_ID.test(id)) throw new CompanyError('invalid', 'taskId invalid');
  return id;
}

const factsOf = (row: TaskRow) => ({
  project: keyOf(row.project, 'project') ?? keyOf(row.goal_project, 'project'),
  executorRole: textOf(row.executor_role),
  reviewerRole: textOf(row.reviewer_role),
});

/** 授权范围转成查询条件：只有范围里列出的维度参与。范围全空时返回 undefined，调用方不查库（默认不读）。 */
function scopeWhere(scope: CoordScope): { where: string; vars: Record<string, unknown> } | undefined {
  const clauses: string[] = [];
  const vars: Record<string, unknown> = {};
  if (scope.tasks.length > 0) {
    clauses.push('id IN $scopeTasks');
    vars.scopeTasks = scope.tasks.map((id) => new RecordId('task', id));
  }
  if (scope.projects.length > 0) {
    clauses.push('(project IN $scopeProjects OR ((project IS NONE OR project IS NULL) AND goal.project IN $scopeProjects))');
    vars.scopeProjects = scope.projects.map((id) => new RecordId('project', id));
  }
  if (scope.roles.length > 0) {
    clauses.push('(executor_role IN $scopeRoles OR reviewer_role IN $scopeRoles)');
    vars.scopeRoles = scope.roles;
  }
  return clauses.length > 0 ? { where: `(${clauses.join(' OR ')})`, vars } : undefined;
}

/** 进度行：阶段、有效负责人（只有租约有效时才有）、最后进展、阻塞。不含需求正文。 */
function taskView(id: string, row: TaskRow, nowSec: number) {
  const state = textOf(row.state) ?? 'unknown';
  const facts = factsOf(row);
  // 有效负责人：员工 id 在库里是纯字符串（库不接受链接形式）；租约过期就不是负责人。
  const holder = typeof row.current_employee === 'string' && typeof row.lease_expires_at === 'number' && row.lease_expires_at > nowSec
    ? row.current_employee : null;
  return {
    taskId: id,
    title: textOf(row.title) ?? '',
    stage: state,
    project: facts.project ?? null,
    executorRole: facts.executorRole ?? null,
    reviewerRole: facts.reviewerRole ?? null,
    holder,
    lastProgressAt: typeof row.progress_at === 'number' ? isoOf(row.progress_at) : null,
    blocked: state === 'blocked' ? { to: textOf(row.blocked_to) ?? null, resumeState: textOf(row.resume_state) ?? null } : null,
  };
}

/** 读进度：只查授权范围内的任务；汇总 total 不受明细条数限制。 */
async function progressOf(db: Surreal, principal: CoordPrincipal, input: Record<string, unknown>, now: Date) {
  const limit = input.limit ?? PROGRESS_LIMIT_DEFAULT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > COORD_PROGRESS_LIMIT_MAX) {
    throw new CompanyError('invalid', 'limit invalid');
  }
  const scope = scopeWhere(principal.scope);
  if (!scope) return { tasks: [], total: 0, truncated: false };
  const [rows] = await db.query<[TaskRow[]]>(`SELECT ${TASK_COLUMNS} FROM task WHERE ${scope.where} ORDER BY progress_at DESC, created_at DESC, id DESC LIMIT $limit;`, { ...scope.vars, limit });
  const [counted] = await db.query<[Array<{ n?: number }>]>(`SELECT count() AS n FROM task WHERE ${scope.where} GROUP ALL;`, scope.vars);
  const list = rows ?? [];
  const total = counted?.[0]?.n ?? 0;
  const nowSec = Math.floor(now.getTime() / 1000);
  // 一页任务的交卷回执一次读完：协调席在进度列表里就能看出「暂存未入审」与「中断待核实」。
  const stagedRows = await submissionRowsOf(db, list.map((row) => keyOf(row.id, 'task') ?? '').filter(Boolean));
  const tasks = list.map((row) => {
    const id = keyOf(row.id, 'task') ?? '';
    const bucket = stagedRows.get(id) ?? [];
    const delivery = textOf(row.delivery_id);
    const fence = typeof row.fence === 'number' ? row.fence : undefined;
    return {
      ...taskView(id, row, nowSec),
      submission: buildSubmission({
        ...(delivery ? { deliveryId: delivery } : {}),
        ...(fence !== undefined ? { fence } : {}),
        ...(textOf(row.state) ? { taskState: textOf(row.state)! } : {}),
      }, bucket),
    };
  });
  return { tasks, total, truncated: total > tasks.length };
}

/** 读出任务并核对范围。范围外与不存在返回同一条 forbidden，不让人据此探测任务是否存在。 */
async function scopedTask(db: Surreal, principal: CoordPrincipal, id: string): Promise<TaskRow> {
  const [rows] = await db.query<[TaskRow[]]>(`SELECT ${TASK_COLUMNS} FROM $task;`, { task: new RecordId('task', id) });
  const row = rows?.[0];
  const denied = () => new CompanyError('forbidden', '任务不在该协调身份的授权范围内');
  if (!row) throw denied();
  if (!coordInScope(principal.scope, { id, ...factsOf(row) })) throw denied();
  return row;
}

/**
 * 交卷回执：暂存检查点与权威动作都从审计读。只有权威动作（submit/owner_submit 等）算「已入审」，
 * 交卷工具返回 ok、结果暂存与外发草稿都不算。旧轮的暂存结论保持可辨，并标明旧轮与当前投递的
 * 边界：协调席据此判断是否要人工核实，不得据此自动接纳或复投。
 */
async function submissionRowsOf(db: Surreal, taskIds: string[]): Promise<Map<string, SubmissionAuditRow[]>> {
  const views = new Map<string, SubmissionAuditRow[]>();
  if (!taskIds.length) return views;
  const [rows] = await db.query<[Array<SubmissionAuditRow & { task?: unknown }>]>(
    `SELECT task, id, action, delivery, staged_action, fence, version, evidence, summary_digest, sha, <string>at AS at FROM audit
      WHERE task IN $tasks AND action IN ['submit_staged', 'submit', 'owner_submit'] ORDER BY at DESC, id DESC LIMIT 2000;`,
    { tasks: taskIds.map(id => new RecordId('task', id)) });
  const grouped = new Map<string, Array<SubmissionAuditRow>>();
  for (const row of rows ?? []) {
    const key = keyOf(row.task, 'task');
    if (!key) continue;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  for (const [key, group] of grouped) views.set(key, group);
  return views;
}

/** 任务详情：进度行，加执行者提交的报告（最近 5 条）、验收证据引用（最近 20 条）与协调身份自己的动作（最近 20 条）。 */
async function taskDetailOf(db: Surreal, row: TaskRow, id: string, now: Date) {
  const task = new RecordId('task', id);
  const [reports] = await db.query<[Array<{ at?: unknown; action?: unknown; actor?: unknown; evidence?: unknown }>]>(
    "SELECT at, action, actor, string::slice(evidence ?? '', 0, 4000) AS evidence FROM audit WHERE task = $task AND action IN ['submit', 'block', 'checkpoint'] ORDER BY at DESC LIMIT 5;",
    { task });
  const [proofs] = await db.query<[Array<Record<string, unknown>>]>(
    'SELECT at, ac_id, kind, evidence_type, verifier, verified, sha, environment, source FROM acceptance_evidence WHERE task = $task ORDER BY at DESC LIMIT 20;',
    { task });
  const [coordinated] = await db.query<[Array<{ at?: unknown; action?: unknown; actor?: unknown; version?: unknown; evidence?: unknown }>]>(
    "SELECT at, action, actor, version, string::slice(evidence ?? '', 0, 1000) AS evidence FROM audit WHERE task = $task AND string::starts_with(type::string(actor ?? ''), 'coordinator:') ORDER BY at DESC LIMIT 20;",
    { task });
  const evidence = proofs ?? [];
  const stagedRows = (await submissionRowsOf(db, [id])).get(id) ?? [];
  const delivery = textOf(row.delivery_id);
  const fence = typeof row.fence === 'number' ? row.fence : undefined;
  return {
    ...taskView(id, row, Math.floor(now.getTime() / 1000)),
    submission: buildSubmission({
      ...(delivery ? { deliveryId: delivery } : {}),
      ...(fence !== undefined ? { fence } : {}),
      ...(textOf(row.state) ? { taskState: textOf(row.state)! } : {}),
    }, stagedRows),
    reports: (reports ?? []).map((item) => ({
      at: isoOf(item.at), action: textOf(item.action) ?? null, actor: textOf(item.actor) ?? null, text: clipped(item.evidence, 4000),
    })),
    evidence: evidence.map((item) => ({
      at: isoOf(item.at), acId: textOf(item.ac_id) ?? null, kind: textOf(item.kind) ?? null, evidenceType: textOf(item.evidence_type) ?? null,
      verified: item.verified === true, verifier: textOf(item.verifier) ?? null, sha: textOf(item.sha) ?? null,
      environment: textOf(item.environment) ?? null,
      source: typeof item.source === 'object' && item.source !== null ? clipped(JSON.stringify(item.source), 300) : null,
    })),
    verifiedCount: evidence.filter((item) => item.verified === true).length,
    /** 协调身份自己对该任务的动作（派工、解阻、退回），按时间倒序，便于续接与核对。 */
    coordination: (coordinated ?? []).map((item) => ({
      at: isoOf(item.at), action: textOf(item.action) ?? null, actor: textOf(item.actor) ?? null,
      version: typeof item.version === 'number' ? item.version : null, text: clipped(item.evidence, 1000),
    })),
  };
}

export interface CoordActionDeps {
  /** 退回落库后回收任务的工作树；未注入时不回收（周期清扫仍会回收）。 */
  reclaimWorktree?: (treeId: string) => Promise<unknown>;
  /** 读一个任务的自测报告与其证据索引（只读该任务自己的证据目录）；未注入时裁决不可用。 */
  selfTestReader?: (taskId: string) => Promise<ReportFacts>;
}

async function run(db: Surreal, command: string, input: Record<string, unknown>, principal: CoordPrincipal, now: Date, deps: CoordActionDeps = {}): Promise<unknown> {
  switch (command) {
    case 'coord.whoami':
      return { sub: principal.sub, label: principal.label, capabilities: principal.capabilities, scope: principal.scope, issuedAt: principal.issued_at, expiresAt: principal.expires_at };
    case 'coord.progress':
      return progressOf(db, principal, input, now);
    case 'coord.task': {
      const id = taskIdOf(input);
      return taskDetailOf(db, await scopedTask(db, principal, id), id, now);
    }
    case 'coord.seat':
      return readCoordSeat(db, principal, input.seat);
    case 'coord.dispatch':
      return coordDispatch({ db, principal, now }, input);
    case 'coord.return':
      return coordReturn({ db, principal, now, reclaimWorktree: deps.reclaimWorktree }, input);
    case 'coord.unblock':
      return coordUnblock({ db, principal, now }, input);
    case 'coord.takeover':
      return coordTakeover({ db, principal, now }, input);
    case 'coord.adjudicate':
      return coordAdjudicate({ db, principal, now, reclaimWorktree: deps.reclaimWorktree }, input, { selfTestReader: deps.selfTestReader });
    default:
      throw new CompanyError('forbidden', '协调身份不能调用该命令（老板专属或未开放）');
  }
}

interface Draft {
  actor: string;
  command: string;
  task?: string;
  args: unknown;
  outcome: 'ok' | 'denied' | 'error';
  reason?: string;
  result?: unknown;
  summary: string;
}

const record = (db: Surreal, draft: Draft): Promise<void> => audit(db, { actorKind: 'automation', ...draft });

/**
 * 协调身份的一次调用：白名单与能力判定，核对任务范围，再执行。拒绝与失败同样写审计后原样抛给调用方。
 */
export async function coordinatorApi(db: Surreal, input: Record<string, unknown>, principal: CoordPrincipal, now: Date, deps: CoordActionDeps = {}): Promise<unknown> {
  const command = textOf(input.command) ?? '';
  const actor = `coordinator:${principal.sub}`;
  const args = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'command'));
  const judged = judgeCoord(principal, command);
  let task: string | undefined;
  let value: unknown;
  try {
    if (!judged.allow) throw new CompanyError('forbidden', judged.reason);
    // 写死的老板专属命令与老板保护清单（protected_command）里仅老板的命令，协调身份一律拒绝；判定与员工相同。
    const guard = await guardRowsOf(db);
    if (HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, command)) || protectedOwnerOnlyOf(guard.protectedRows, command)) {
      throw new CompanyError('forbidden', '老板保护的命令，只有老板可以调用');
    }
    if (judged.spec.taskBound) task = taskIdOf(input);
    value = await run(db, command, input, principal, now, deps);
  } catch (error) {
    const denied = error instanceof CompanyError && error.code === 'forbidden';
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    await record(db, { actor, command, task, args, outcome: denied ? 'denied' : 'error', reason, summary: `协调身份 ${principal.sub} 调用 ${command}，${denied ? '被拒绝' : '未完成'}` });
    throw error;
  }
  await record(db, { actor, command, task, args, outcome: 'ok', result: value, summary: `协调身份 ${principal.sub} 调用 ${command}` });
  return value;
}
