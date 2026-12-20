/**
 * The coordinator identity adjudicating one submission (#2365): the same question the employee seat answers
 * (#2356), but reached through the entry the coordinator identity actually holds — the native coordination CLI — so
 * that one company-issued, revocable, explicitly-scoped identity covers progress, reports and evidence, the seat and
 * the adjudication, and nothing else.
 *
 * The rules are the employee seat's rules (src/self-test.ts, unchanged): a complete and consistent report is
 * forwarded and nothing is accepted here — the independent reviewer still decides; missing evidence goes back to the
 * executor to supplement; a report that contradicts itself or its evidence goes back for rework. A contradiction is
 * stated as a verifiable fact and never as an accusation of forgery.
 *
 * What differs from the employee seat is who may ask, and what may be asked:
 * - the credential is re-checked inside the transaction (a revoked or expired identity is refused there too);
 * - the task must be inside the identity's authorized scope; a task outside it and a task that does not exist are the
 *   same refusal, and the owner's reserved boundary (the owner's own review, release, deploy and gate tasks) is
 *   refused as well;
 * - the read capability alone does not adjudicate. A separate capability does, so a read-only identity stays a reader.
 *
 * One submission is adjudicated once: the answer's key is derived from (task, submission, report bytes, head) and the
 * audit record's id is derived from that key, so a retry or another session reads the first answer back instead of
 * writing it twice. The identity, the scope it acted under, the version, the time, the reasons and the acceptance
 * items they bear on are all recorded in that audit row.
 */
import { RecordId, type Surreal } from 'surrealdb';
import { ADJUDICATION_RETURN_BODY } from './adjudication-sql.ts';
import { coordInScope, type CoordScope } from './coordinator.ts';
import {
  COORD_BOUNDARY_SQL, COORD_LIVE_SQL, COORD_SCOPE_SQL, coordActionError, coordFailureOf, coordScopeVars, type ActionContext,
} from './coordinator-actions.ts';
import type { SelfTestReason, SelfTestVerdict } from './contracts.ts';
import { CompanyError } from './core-errors.ts';
import { adjudicationKey, adjudicationText, judgeSelfTest, requiredExecutorSelfTestIds, type ReportFacts } from './self-test.ts';

const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SEAT = /^[A-Za-z0-9_.:-]{1,128}$/;
/** 老板保留边界（任务侧）：与协调动作同一份清单。 */
const RESERVED_KINDS = ['release', 'deploy', 'gate'];

export interface CoordAdjudication {
  taskId: string;
  verdict: SelfTestVerdict;
  reasons: SelfTestReason[];
  /** 同一送审在任意会话下都是同一个键。 */
  key: string;
  head?: string;
  rawSha256: string | null;
  /** true 表示这次只读回了先前已记录的答案，没有再写一次。 */
  replayed: boolean;
  state: string;
  /** 记录这次裁决凭哪一条授权范围成立。 */
  subject: string;
  scopeBasis: string;
  seat: string;
  session: string;
}

/** 审计里存的那份答案：身份、范围、版本、理由与验收条目都在这里。 */
interface StoredAnswer {
  key: string;
  verdict: SelfTestVerdict;
  reasons: SelfTestReason[];
  head: string | null;
  rawSha256: string | null;
  submitId: string;
  subject?: string;
  scopeBasis?: string;
  seat?: string;
  session?: string;
}

interface TaskRow {
  state?: unknown;
  version?: unknown;
  kind?: unknown;
  project?: unknown;
  goal_project?: unknown;
  executor_role?: unknown;
  reviewer_role?: unknown;
  acceptance_head?: unknown;
  acceptance_criteria?: unknown;
  worktree_id?: unknown;
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const keyOf = (value: unknown, table: string): string | undefined => {
  if (value instanceof RecordId) return String(value.id);
  if (typeof value === 'string' && value.startsWith(`${table}:`)) return value.slice(table.length + 1);
  return undefined;
};
const taskIdOf = (input: Record<string, unknown>): string => {
  const raw = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  const id = raw.startsWith('task:') ? raw.slice(5) : raw;
  if (!TASK_ID.test(id)) throw new CompanyError('invalid', 'taskId invalid');
  return id;
};
const seatOf = (value: unknown): string => {
  const text = typeof value === 'string' && value.trim() !== '' ? value.trim() : 'default';
  if (!SEAT.test(text)) throw new CompanyError('invalid', 'seat invalid');
  return text;
};
const expectedOf = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new CompanyError('invalid', 'expectedVersion invalid');
  return value;
};
/** 验收条目 id：任务上存的是对象数组（{ id, text }），旧数据可能是字符串数组。 */
const criteriaOf = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return item;
    if (typeof item === 'object' && item !== null) return textOf((item as { id?: unknown }).id) ?? '';
    return '';
  }).filter((item) => item !== '').slice(0, 40);
};

/** 这次裁决凭哪一条授权范围成立：点名的任务、授权的项目，或授权的岗位。 */
function scopeBasisOf(scope: CoordScope, facts: { id: string; project?: string; executorRole?: string; reviewerRole?: string }): string {
  if (scope.tasks.includes(facts.id)) return `任务 ${facts.id}`;
  if (facts.project !== undefined && scope.projects.includes(facts.project)) return `项目 ${facts.project}`;
  const role = [facts.executorRole, facts.reviewerRole].find((item) => item !== undefined && scope.roles.includes(item));
  return role !== undefined ? `岗位 ${role}` : '范围外';
}

/** 读回先前记录的答案（同一送审的第一次裁决）；没有就是 undefined。 */
async function readStored(db: Surreal, auditId: RecordId): Promise<StoredAnswer | undefined> {
  const [rows] = await db.query<[Array<{ adjudication?: unknown }>]>('SELECT adjudication FROM $audit;', { audit: auditId });
  const stored = rows?.[0]?.adjudication;
  if (typeof stored !== 'object' || stored === null) return undefined;
  const value = stored as Partial<StoredAnswer>;
  if (typeof value.key !== 'string' || typeof value.verdict !== 'string') return undefined;
  return {
    key: value.key, verdict: value.verdict as SelfTestVerdict, reasons: Array.isArray(value.reasons) ? value.reasons : [],
    head: typeof value.head === 'string' ? value.head : null, rawSha256: typeof value.rawSha256 === 'string' ? value.rawSha256 : null,
    submitId: typeof value.submitId === 'string' ? value.submitId : 'unsubmitted',
    ...(typeof value.subject === 'string' ? { subject: value.subject } : {}),
    ...(typeof value.scopeBasis === 'string' ? { scopeBasis: value.scopeBasis } : {}),
    ...(typeof value.seat === 'string' ? { seat: value.seat } : {}),
    ...(typeof value.session === 'string' ? { session: value.session } : {}),
  };
}

/** 放行：只记裁决，任务原地留在 review，接收仍由独立复核裁决。 */
const FORWARD_BODY = `
  CREATE ONLY $audit CONTENT { task: $task, actor: $actor, action: 'coordinator_adjudication', evidence: $evidence, version: $t.version, at: time::now(), phase: 'review', adjudication: $adjudication };
`;

/**
 * 裁决一个送审中的任务。读权限与裁决权限分开：只有带裁决能力的主体能走到这里；范围外与不存在是同一条拒绝，
 * 老板保留边界同样拒绝；拒绝与失败都不写任务。
 */
export async function coordAdjudicate(ctx: ActionContext, input: Record<string, unknown>,
  deps: { selfTestReader?: (taskId: string) => Promise<ReportFacts> }): Promise<CoordAdjudication> {
  const { principal } = ctx;
  const taskId = taskIdOf(input);
  const expected = expectedOf(input.expectedVersion);
  const seat = seatOf(input.seat);
  const session = seatOf(input.session);
  const reader = deps.selfTestReader;
  if (!reader) throw new CompanyError('not_configured', '自测报告读取器未配置');
  const task = new RecordId('task', taskId);
  const [rows] = await ctx.db.query<[TaskRow[]]>(
    'SELECT state, version, kind, project, goal.project AS goal_project, executor_role, reviewer_role, acceptance_head, acceptance_criteria, worktree.id AS worktree_id FROM $task;',
    { task });
  const row = rows?.[0];
  // 范围外与不存在是同一条拒绝：不让人据此探测任务是否存在。
  const denied = () => new CompanyError('forbidden', '任务不在该协调身份的授权范围内');
  if (!row) throw denied();
  const facts = {
    id: taskId,
    project: keyOf(row.project, 'project') ?? keyOf(row.goal_project, 'project'),
    executorRole: textOf(row.executor_role),
    reviewerRole: textOf(row.reviewer_role),
  };
  if (!coordInScope(principal.scope, facts)) throw denied();
  // 老板保留边界：老板自己复核的任务与发布、部署、门禁类任务，协调身份不处理（独立验收路径）。
  if (facts.reviewerRole === 'owner' || (textOf(row.kind) !== undefined && RESERVED_KINDS.includes(textOf(row.kind)!))) {
    throw new CompanyError('forbidden', '该任务属于老板保留边界，协调身份不处理');
  }
  const scopeBasis = scopeBasisOf(principal.scope, facts);
  const state = textOf(row.state) ?? 'unknown';

  // 最近的送审决定这次问的是什么：复核员认领会推进版本，但不换送审。
  const [submits] = await ctx.db.query<[Array<{ id?: unknown }>]>(
    "SELECT id FROM audit WHERE task = $task AND action IN ['submit', 'owner_submit'] ORDER BY at DESC LIMIT 1;", { task });
  const submitId = submits?.[0]?.id instanceof RecordId ? String(submits[0].id.id) : 'unsubmitted';
  const report = await reader(taskId);
  const head = textOf(row.acceptance_head);
  const rawSha256 = report.status === 'missing' ? null : report.rawSha256;
  const key = adjudicationKey({ taskId, submitId, rawSha256, head: head ?? '' });
  const auditId = new RecordId('audit', `adjudication-${key}`);

  // 同一送审只裁一次：先前已记下答案就读回来，不重复写（与员工协调席同序：先读回答案，再看当前状态；
  // 退回补证/返工后任务已回 ready，重放仍读回同一结论）。
  const prior = await readStored(ctx.db, auditId);
  if (prior) return reply(ctx, taskId, prior, true, scopeBasis);
  if (state !== 'review') throw new CompanyError('conflict', '任务不在送审复核中');

  const judged = judgeSelfTest({ taskId, head, criteria: criteriaOf(row.acceptance_criteria),
    requiredReportIds: requiredExecutorSelfTestIds(row.acceptance_criteria, row.kind), facts: report });
  const stored: StoredAnswer = {
    key, verdict: judged.verdict, reasons: judged.reasons, head: head ?? null, rawSha256, submitId,
    subject: principal.sub, scopeBasis, seat, session,
  };
  const version = typeof row.version === 'number' ? row.version : 0;
  const evidence = `${adjudicationText(judged.verdict, judged.reasons, head ?? '未绑定', rawSha256)}\n`
    + `协调身份 ${principal.sub}（范围：${scopeBasis}；席位 ${seat}/${session}）裁决任务 ${taskId}，任务版本 ${version}。`;
  const sql = `BEGIN;
    ${COORD_LIVE_SQL}
    LET $now = time::unix(time::now());
    LET $t = SELECT * FROM ONLY $task;
    ${COORD_SCOPE_SQL}
    ${COORD_BOUNDARY_SQL}
    IF $t.state != 'review' { THROW 'coordinator task conflict' };${expected === undefined ? '' : '\n    IF $t.version != $expected { THROW \'coordinator task conflict\' };'}
    ${judged.verdict === 'forward' ? FORWARD_BODY : ADJUDICATION_RETURN_BODY}
    SELECT * FROM ONLY $audit;
    COMMIT;`;
  try {
    const responses = await ctx.db.query<unknown[]>(sql, {
      ...coordScopeVars(principal), at: ctx.now, task, ...(expected === undefined ? {} : { expected }), actor: `coordinator:${principal.sub}`,
      audit: auditId, adjudication: stored, evidence,
    }).responses();
    const failure = coordFailureOf(responses);
    if (failure) throw failure;
  } catch (error) {
    // 并发的同一送审可能已由另一个会话先写下：读回它，不重复写。
    const written = await readStored(ctx.db, auditId);
    if (written) return reply(ctx, taskId, written, true, scopeBasis);
    throw coordActionError(error);
  }
  // 退回后回收工作树（与员工退回的同一事件点）；回收失败不影响裁决本身。
  if (judged.verdict !== 'forward') {
    const tree = textOf(row.worktree_id);
    if (tree && ctx.reclaimWorktree) await ctx.reclaimWorktree(tree).catch(() => undefined);
  }
  return reply(ctx, taskId, stored, false, scopeBasis);
}

/** 回给调用方的答案：读回任务当前阶段，重放时状态是这次读到的当前状态。 */
async function reply(ctx: ActionContext, taskId: string, stored: StoredAnswer, replayed: boolean, scopeBasis: string): Promise<CoordAdjudication> {
  const [rows] = await ctx.db.query<[Array<{ state?: unknown }>]>('SELECT state FROM $task;', { task: new RecordId('task', taskId) });
  const state = textOf(rows?.[0]?.state) ?? 'unknown';
  return {
    taskId, verdict: stored.verdict, reasons: stored.reasons, key: stored.key,
    ...(stored.head ? { head: stored.head } : {}), rawSha256: stored.rawSha256, replayed, state,
    subject: stored.subject ?? ctx.principal.sub, scopeBasis: stored.scopeBasis ?? scopeBasis,
    seat: stored.seat ?? 'default', session: stored.session ?? 'default',
  };
}
