/**
 * 协调身份的动作（#2357）：接管、解阻、派工、退回补证/返工。
 * 写动作先在库里复核协调凭证仍有效（登记摘要与启用状态；过期按调用时刻判定）、任务在授权范围内、任务侧的老板保留边界
 * （老板复核、发布/部署/门禁类任务），再在同一事务里核对版本与阶段、员工租约（不打断在途员工）并写状态转移。
 * 理由、引用证据与结果写入任务 audit（actor = coordinator:<sub>）与幂等回执：同一 requestKey 重放读回首次结果，
 * 同键异内容冲突。由协调接口另写一条 ops_audit。动作沿用任务号与当前阶段；接管只切换协调席位本身，不触碰任务与员工。
 * 协调身份不通过验收、不放行老板的决定、不代老板审批：只能派工、退回、解阻与接管。
 */
import { RecordId, type Surreal } from 'surrealdb';
import type { CoordPrincipal } from './coordinator.ts';
import { CompanyError } from './core-errors.ts';
import { isoDateTimeOf } from './iso-time.ts';
import { redactText } from './ops/redact.ts';

const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const SEAT = /^[A-Za-z0-9_.:-]{1,128}$/;
const SESSION = /^[A-Za-z0-9_.:-]{1,128}$/;
export const COORD_UNBLOCK_REASONS = ['missing_tool', 'unclear_context', 'verified_model_limit', 'unknown'] as const;
export type CoordUnblockReason = (typeof COORD_UNBLOCK_REASONS)[number];

export interface ActionContext {
  db: Surreal;
  principal: CoordPrincipal;
  now: Date;
  /** 退回落库后回收任务的工作树（与员工退回的同一事件点）；回收失败不影响退回，周期清扫会重试。 */
  reclaimWorktree?: (treeId: string) => Promise<unknown>;
}

const actorOf = (principal: CoordPrincipal): string => `coordinator:${principal.sub}`;
const taskIdOf = (input: Record<string, unknown>): string => {
  const raw = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  const id = raw.startsWith('task:') ? raw.slice(5) : raw;
  if (!TASK_ID.test(id)) throw new CompanyError('invalid', 'taskId invalid');
  return id;
};
const textOf = (value: unknown, field: string, min: number, max: number): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min || text.length > max) throw new CompanyError('invalid', `${field} invalid`);
  return text;
};
const optionalTextOf = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new CompanyError('invalid', `${field} invalid`);
  return value;
};
const keyOf = (value: unknown, field: string): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!KEY.test(text)) throw new CompanyError('invalid', `${field} invalid`);
  return text;
};
const wholeNumber = (value: unknown, field: string, min = 0): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new CompanyError('invalid', `${field} invalid`);
  return value;
};
/** 文本不得含凭证形状：动作正文会进入任务 audit，先脱敏再核对没有变化。 */
const cleanText = (value: unknown, field: string, min: number, max: number): string => {
  const text = textOf(value, field, min, max);
  if (redactText(text) !== text) throw new CompanyError('invalid', `${field} 不得含凭证`);
  return text;
};
const referencesOf = (value: unknown): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== 'string')) {
    throw new CompanyError('invalid', 'references invalid');
  }
  return (value as string[]).map((item) => cleanText(item, 'reference', 1, 500));
};

/** 库内 THROW 的消息映射到对外错误码；其余原样抛。 */
export function coordActionError(error: unknown): CompanyError {
  if (error instanceof CompanyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/coordinator revoked|coordinator expired/.test(message)) return new CompanyError('unauthorized', '协调凭证已失效');
  if (/coordinator forbidden/.test(message)) return new CompanyError('forbidden', '超出协调授权或属于保留决策边界');
  if (/coordinator verification required/.test(message)) return new CompanyError('forbidden', '分类为模型能力不足时须引用同任务同版本、服务端已核验的机器证据');
  if (/coordinator .*conflict|transaction conflict|already exists|failed transaction/i.test(message)) {
    return new CompanyError('conflict', '席位、任务或幂等键已更新；请重读后重试');
  }
  return new CompanyError('conflict', message.slice(0, 500));
}

export interface CoordSeat {
  seat: string;
  revision: number;
  subject: string;
  session: string;
  handoff: string;
  /** 毫秒 ISO；库里是数据库 datetime，SDK 给的是 DateTime 对象，统一归一化后再给调用方。 */
  at: string | null;
}

/** 授权范围在事务内的复核：范围维度都用 OR 连接，与 coordinator.ts 的 coordInScope、进度查询的 scopeWhere 同一语义。 */
export const COORD_SCOPE_SQL = `
  LET $in_scope = ($t.id IN $scope_tasks)
    OR (array::len($scope_projects) > 0 AND ($t.project IN $scope_projects OR (($t.project IS NONE OR $t.project IS NULL) AND $t.goal.project IN $scope_projects)))
    OR (array::len($scope_roles) > 0 AND ($t.executor_role IN $scope_roles OR $t.reviewer_role IN $scope_roles));
  IF $t = NONE OR !$in_scope { THROW 'coordinator forbidden' };
`;
/** 凭证仍有效：以库里当前登记为准（撤销即时生效）；过期按调用时刻 $at 判定。摘要比对的是凭证本身（$digest），不是请求摘要。 */
export const COORD_LIVE_SQL = `
  LET $p = SELECT principals FROM ONLY $principals;
  LET $list = IF $p != NONE AND $p.principals != NONE THEN $p.principals ELSE [] END;
  LET $me = $list[WHERE sub = $sub][0] ?? NONE;
  IF $me = NONE OR $me.enabled != true OR $me.digest != $digest { THROW 'coordinator revoked' };
  IF (<datetime>$me.expires_at) <= $at { THROW 'coordinator expired' };
`;
/** 老板保留边界（任务侧）：老板复核的任务，以及发布、部署、门禁类任务，协调身份不处理。命令级的老板保护在 coordinator-api.ts 判定。 */
export const COORD_BOUNDARY_SQL = `
  IF $t.reviewer_role = 'owner' OR $t.kind IN ['release', 'deploy', 'gate'] { THROW 'coordinator forbidden' };
`;
/** 员工租约仍有效：在途员工的任务不被协调动作打断。 */
const LEASE_HELD_SQL = `($t.current_employee != NONE AND ($t.lease_expires_at ?? 0) > time::unix(time::now()))`;

export const coordScopeVars = (principal: CoordPrincipal) => ({
  sub: principal.sub,
  digest: principal.digest ?? '',
  principals: new RecordId('company_meta', 'coordinator_principals'),
  scope_tasks: principal.scope.tasks.map((item) => new RecordId('task', item)),
  scope_projects: principal.scope.projects.map((item) => new RecordId('project', item)),
  scope_roles: principal.scope.roles,
});

/** 幂等回执（company_meta 一条）：result 是返回给调用方的内容；tree 只用于退回后回收工作树，不对外。 */
type Receipt = { digest?: string; tree?: unknown; result?: Record<string, unknown> };

/** 语句失败的原因：第一条真正的失败，其余“因前面失败而未执行”的不作为原因。 */
export function coordFailureOf(responses: ReadonlyArray<{ success: boolean; error?: { message?: string } }>): Error | undefined {
  const failed = responses.filter((response) => !response.success);
  if (failed.length === 0) return undefined;
  const message = failed.map((response) => response.error?.message ?? '').find((text) => !text.includes('not executed due to'))
    ?? failed[0]?.error?.message ?? 'transaction failed';
  return new Error(message);
}

/** 语句的结果；失败的语句没有结果。 */
const resultOf = (response: unknown): unknown => (typeof response === 'object' && response !== null && 'result' in response
  ? (response as { result: unknown }).result : undefined);

/**
 * 读回同键回执。先复核凭证仍有效（撤销与过期即使是重放也立即拒绝）；同键同内容返回首次结果，同键异内容冲突；没有回执返回 undefined。
 */
async function readReceipt(ctx: ActionContext, receipt: RecordId, digest: string): Promise<Receipt | undefined> {
  const responses = await ctx.db.query<unknown[]>(`${COORD_LIVE_SQL}\nSELECT * FROM ONLY $receipt;`, { ...coordScopeVars(ctx.principal), at: ctx.now, receipt })
    .responses().catch((error: unknown) => { throw coordActionError(error); });
  const failure = coordFailureOf(responses);
  if (failure) throw coordActionError(failure);
  const row = resultOf(responses.at(-1));
  if (row === undefined || row === null) return undefined;
  const prior = row as Receipt;
  if (prior.digest !== digest) throw new CompanyError('conflict', '同一 requestKey 的内容不同；请换一个 requestKey');
  return prior;
}

/**
 * 写动作的统一入口：先读回同键回执，有则返回首次结果、不再执行；没有才开事务执行。
 * 事务失败时再读一次回执：并发的同键请求若已先落库，就读回它，不重复动作。
 */
async function runAction(ctx: ActionContext, receipt: RecordId, digest: string, sql: string, vars: Record<string, unknown>): Promise<{ receipt: Receipt; replayed: boolean }> {
  const prior = await readReceipt(ctx, receipt, digest);
  if (prior) return { receipt: prior, replayed: true };
  try {
    const responses = await ctx.db.query<unknown[]>(sql, { ...coordScopeVars(ctx.principal), at: ctx.now, req_digest: digest, receipt, ...vars }).responses();
    const failure = coordFailureOf(responses);
    if (failure) throw failure;
    const row = resultOf(responses.at(-2));
    if (!row || typeof row !== 'object') throw new Error('transaction returned no receipt');
    return { receipt: row as Receipt, replayed: false };
  } catch (error) {
    const written = await readReceipt(ctx, receipt, digest);
    if (written) return { receipt: written, replayed: true };
    throw coordActionError(error);
  }
}

/** 一次席位交接：修订、会话、时间与上一棒会话，供下一棒直接续接。 */
export interface CoordSeatHandoff {
  at: string | null;
  subject: string;
  seat: string;
  revision: number;
  session: string;
  previousSession?: string;
}

/** 当前席位：同一协调身份的同一席位，跨会话复用；修订号从 0 起。 */
export async function readCoordSeat(db: Surreal, principal: CoordPrincipal, seatInput: unknown): Promise<{ current: CoordSeat | null; history: CoordSeatHandoff[] }> {
  const seat = textOf(seatInput, 'seat', 1, 128);
  if (!SEAT.test(seat)) throw new CompanyError('invalid', 'seat invalid');
  const record = new RecordId('company_meta', `coord-seat:${principal.sub}:${seat}`);
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $record;', { record });
  const [history] = await db.query<[Array<Record<string, unknown>>]>(
    "SELECT at, subject, seat, result.revision AS revision, result.session AS session, previous.session AS previousSession FROM company_meta WHERE kind = 'coord-handoff' AND seat = $seat AND subject = $subject ORDER BY at DESC LIMIT 25;",
    { seat, subject: principal.sub });
  const row = rows?.[0];
  const current: CoordSeat | null = row ? {
    seat, revision: Number(row.revision ?? 0), subject: String(row.subject ?? principal.sub),
    session: String(row.session ?? ''), handoff: String(row.handoff ?? ''), at: isoDateTimeOf(row.at) || null,
  } : null;
  // 交接历史的时间同样归一化：调用方按时间倒序读它来决定接哪一棒。
  const handoffs = (history ?? []).map((item) => ({
    at: isoDateTimeOf(item.at) || null, subject: String(item.subject ?? ''), seat: String(item.seat ?? seat),
    revision: Number(item.revision ?? 0), session: String(item.session ?? ''),
    ...(item.previousSession !== undefined ? { previousSession: String(item.previousSession) } : {}),
  }));
  return { current, history: handoffs };
}

/**
 * 接管/交接席位：只在协调席自身记录上做，不动任务、员工、租约。expectedRevision 不符（并发接管已改更新席位）即冲突；
 * 同一 requestKey 重放读回首次结果，同键不同内容冲突。
 */
export async function coordTakeover(ctx: ActionContext, input: Record<string, unknown>): Promise<CoordSeat> {
  const { principal } = ctx;
  const seat = textOf(input.seat, 'seat', 1, 128);
  if (!SEAT.test(seat)) throw new CompanyError('invalid', 'seat invalid');
  const session = textOf(input.session, 'session', 1, 128);
  if (!SESSION.test(session)) throw new CompanyError('invalid', 'session invalid');
  const expected = wholeNumber(input.expectedRevision, 'expectedRevision');
  const handoff = cleanText(input.handoff, 'handoff', 1, 8000);
  const requestKey = keyOf(input.requestKey, 'requestKey');
  const digest = await sha256Hex(JSON.stringify({ seat, session, expected, handoff }));
  const { receipt } = await runAction(ctx, new RecordId('company_meta', `coord-handoff:${principal.sub}:${requestKey}`), digest, `BEGIN;
    ${COORD_LIVE_SQL}
    LET $seat_now = SELECT * FROM ONLY $seat_record;
    IF ($seat_now.revision ?? 0) != $expected { THROW 'coordinator seat conflict' };
    LET $next = UPSERT ONLY $seat_record CONTENT { kind: 'coord-seat', seat: $seat_id, revision: $expected + 1, subject: $subject, session: $session_id, handoff: $handoff, at: time::now() } RETURN AFTER;
    CREATE ONLY $receipt CONTENT { kind: 'coord-handoff', seat: $seat_id, subject: $subject, previous: $seat_now, digest: $req_digest, at: time::now(),
      result: { seat: $seat_id, revision: $next.revision, subject: $next.subject, session: $next.session, handoff: $next.handoff, at: $next.at } };
    SELECT * FROM ONLY $receipt;
    COMMIT;`, {
    seat_record: new RecordId('company_meta', `coord-seat:${principal.sub}:${seat}`), seat_id: seat, subject: principal.sub, session_id: session, expected, handoff,
  });
  const result = receipt.result ?? {};
  return {
    seat, revision: Number(result.revision), subject: String(result.subject ?? principal.sub), session: String(result.session ?? session),
    handoff: String(result.handoff ?? handoff), at: isoDateTimeOf(result.at) || null,
  };
}

/**
 * 回复有权处理的阻塞：只在真实的老板阻塞、版本相符、无有效员工租约（不中断在途员工）时，按原阶段恢复。
 * 答复写进任务 audit（协调席答复），下一条消息会带给员工并标明来源，不冒充老板。分类为模型能力不足时，必须引用同任务同版本、
 * 服务端已核验的机器证据；无此证据时拒绝该分类，不自动归罪模型。同 requestKey 重放读回首次结论。
 */
export async function coordUnblock(ctx: ActionContext, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { principal } = ctx;
  const taskId = taskIdOf(input);
  const seat = textOf(input.seat ?? 'default', 'seat', 1, 128);
  if (!SEAT.test(seat)) throw new CompanyError('invalid', 'seat invalid');
  const session = textOf(input.session ?? 'default', 'session', 1, 128);
  if (!SESSION.test(session)) throw new CompanyError('invalid', 'session invalid');
  const expected = wholeNumber(input.expectedVersion, 'expectedVersion');
  const reason = typeof input.reason === 'string' ? input.reason : '';
  if (!(COORD_UNBLOCK_REASONS as readonly string[]).includes(reason)) throw new CompanyError('invalid', '阻塞分类无效');
  const explanation = cleanText(input.explanation, 'explanation', 1, 4000);
  const supplement = cleanText(input.supplement, 'supplement', 1, 8000);
  const references = referencesOf(input.references);
  const requestKey = keyOf(input.requestKey, 'requestKey');
  const verification = optionalTextOf(input.verification, 'verification', 128);
  const digest = await sha256Hex(JSON.stringify({ taskId, seat, session, expected, reason, explanation, supplement, references, verification: verification ?? null }));
  const task = new RecordId('task', taskId);
  const { receipt } = await runAction(ctx, new RecordId('company_meta', `coord-unblock:${principal.sub}:${requestKey}`), digest, `BEGIN;
    ${COORD_LIVE_SQL}
    LET $t = SELECT * FROM ONLY $task;
    ${COORD_SCOPE_SQL}
    ${COORD_BOUNDARY_SQL}
    IF $t.version != $expected OR $t.state != 'blocked' OR $t.blocked_to != 'owner' OR $t.dispatch_attempt != NONE OR ${LEASE_HELD_SQL} {
      THROW 'coordinator task conflict'
    };
    LET $blocks = SELECT id, at FROM audit WHERE task = $task AND action IN ['block', 'escalate'] ORDER BY at DESC LIMIT 1;
    IF array::len($blocks) != 1 { THROW 'coordinator task conflict' };
    IF $reason = 'verified_model_limit' {
      LET $v = IF $verification = NULL THEN NONE ELSE (SELECT * FROM ONLY $verification) END;
      IF $v = NONE OR $v.kind != 'machine' OR $v.verified != true OR $v.task != $task
        OR $v.source.coordination_reason != 'model_capability' OR $v.task_version != $expected { THROW 'coordinator verification required' };
    };
    LET $state = IF $t.resume_state IN ['doing', 'review', 'ready'] THEN $t.resume_state ELSE 'ready' END;
    LET $next = UPDATE ONLY $task SET state = $state, blocked_to = NONE, resume_role = NONE, resume_state = NONE,
      current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE, version = $t.version + 1 RETURN AFTER;
    CREATE ONLY $receipt CONTENT { kind: 'coord-unblock', task: $task, seat: $seat_id, subject: $subject, session: $session_id, digest: $req_digest, at: time::now(),
      result: { taskId: record::id($task), seat: $seat_id, session: $session_id, reason: $reason, explanation: $explanation, supplement: $supplement,
        references: $references, verification: $verification_key, beforeVersion: $t.version, afterVersion: $next.version,
        beforeState: $t.state, afterState: $next.state, blockAudit: <string>$blocks[0].id } };
    CREATE audit CONTENT { task: $task, actor: $actor, action: 'coordination_unblock', evidence: $evidence, version: $next.version, at: time::now() };
    SELECT * FROM ONLY $receipt;
    COMMIT;`, {
    task, expected, reason, explanation, supplement, references, verification_key: verification ?? null, seat_id: seat, session_id: session, subject: principal.sub,
    verification: verification ? new RecordId('acceptance_evidence', verification) : null,
    actor: actorOf(principal),
    evidence: `协调席答复（${principal.sub}，分类：${reason}）：\n${explanation}\n补充：${supplement}${references.length ? `\n引用：${references.join('；')}` : ''}`,
  });
  return receipt.result ?? {};
}

/**
 * 派工：只作用于 ready（无有效租约、没有派工尝试在途）的任务，沿用任务号与当前阶段，版本相符才推进版本并记理由。
 * planned 任务要等父任务验收后才激活，blocked 任务要先经解阻留下答复，都不能在这里直接派工；派工不替老板放行被扣住的消息。
 * 与 requestKey 绑定，重放读回首次结果。
 */
export async function coordDispatch(ctx: ActionContext, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { principal } = ctx;
  const taskId = taskIdOf(input);
  const expected = wholeNumber(input.expectedVersion, 'expectedVersion');
  const reason = cleanText(input.reason, 'reason', 2, 2000);
  const requestKey = keyOf(input.requestKey, 'requestKey');
  const digest = await sha256Hex(JSON.stringify({ taskId, expected, reason }));
  const task = new RecordId('task', taskId);
  const { receipt } = await runAction(ctx, new RecordId('company_meta', `coord-dispatch:${principal.sub}:${requestKey}`), digest, `BEGIN;
    ${COORD_LIVE_SQL}
    LET $t = SELECT * FROM ONLY $task;
    ${COORD_SCOPE_SQL}
    ${COORD_BOUNDARY_SQL}
    IF $t.version != $expected OR $t.state != 'ready' OR $t.dispatch_attempt != NONE OR ${LEASE_HELD_SQL} { THROW 'coordinator task conflict' };
    LET $next = UPDATE ONLY $task SET version = $t.version + 1 RETURN AFTER;
    CREATE ONLY $receipt CONTENT { kind: 'coord-dispatch', task: $task, subject: $subject, digest: $req_digest, at: time::now(),
      result: { taskId: record::id($task), reason: $reason, beforeVersion: $t.version, afterVersion: $next.version,
        beforeState: $t.state, afterState: $next.state } };
    CREATE audit CONTENT { task: $task, actor: $actor, action: 'coordination_dispatch', evidence: $evidence, version: $next.version, at: time::now() };
    SELECT * FROM ONLY $receipt;
    COMMIT;`, {
    task, expected, reason, subject: principal.sub, actor: actorOf(principal),
    evidence: `协调席 ${principal.sub} 派工：${reason}`,
  });
  return receipt.result ?? {};
}

/**
 * 退回补证/返工：只在 review（送审待复核）时生效，把任务退回 ready 等执行者补证或返工，写回因（含引用证据与验收条目）。
 * 与独立复核的退回一致：未采纳的提议（lane 笔记）与本次送审派生的提议任务作废，员工占用解除，退回后回收工作树。
 * 不修改提交证据、不代替独立复核；version 相符才生效。
 */
export async function coordReturn(ctx: ActionContext, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { principal } = ctx;
  const taskId = taskIdOf(input);
  const expected = wholeNumber(input.expectedVersion, 'expectedVersion');
  const mode = typeof input.mode === 'string' ? input.mode : 'rework';
  if (mode !== 'rework' && mode !== 'supplement') throw new CompanyError('invalid', 'mode 须为 rework 或 supplement');
  const reason = cleanText(input.reason, 'reason', 2, 4000);
  const references = referencesOf(input.references);
  const acIds = Array.isArray(input.acIds) ? input.acIds.filter((item): item is string => typeof item === 'string' && item.length <= 80).slice(0, 20) : [];
  const requestKey = keyOf(input.requestKey, 'requestKey');
  const digest = await sha256Hex(JSON.stringify({ taskId, expected, mode, reason, references, acIds }));
  const task = new RecordId('task', taskId);
  const { receipt, replayed } = await runAction(ctx, new RecordId('company_meta', `coord-return:${principal.sub}:${requestKey}`), digest, `BEGIN;
    ${COORD_LIVE_SQL}
    LET $t = SELECT * FROM ONLY $task;
    ${COORD_SCOPE_SQL}
    ${COORD_BOUNDARY_SQL}
    IF $t.version != $expected OR $t.state != 'review' OR $t.dispatch_attempt != NONE OR ${LEASE_HELD_SQL} { THROW 'coordinator task conflict' };
    UPDATE lane_note SET state = 'removed', updated_at = time::now() WHERE source_task = $task AND state = 'proposed' AND phase = 'execute';
    LET $sid = SELECT VALUE <string>record::id(id) FROM audit WHERE task = $task AND action = 'submit' ORDER BY at DESC LIMIT 1;
    LET $proposal_rows = SELECT * FROM task WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
    UPDATE task SET state = 'void', version += 1 WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
    FOR $c IN $proposal_rows {
      CREATE audit CONTENT { task: $c.id, actor: $actor, action: 'proposal_voided', evidence: '提交被退回，提议任务作废', version: $c.version + 1, at: time::now() };
    };
    LET $next = UPDATE ONLY $task SET state = 'ready', current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE,
      previous_employee = NONE, handover = NONE, version = $t.version + 1 RETURN AFTER;
    UPDATE employee SET active_task = NONE WHERE active_task = $task;
    CREATE ONLY $receipt CONTENT { kind: 'coord-return', task: $task, subject: $subject, digest: $req_digest, at: time::now(), tree: $t.worktree.id,
      result: { taskId: record::id($task), mode: $mode, reason: $reason, references: $references, acIds: $ac_ids,
        beforeVersion: $t.version, afterVersion: $next.version, beforeState: $t.state, afterState: $next.state } };
    CREATE audit CONTENT { task: $task, actor: $actor, action: 'return', evidence: $evidence, version: $next.version, at: time::now(), phase: 'review' };
    SELECT * FROM ONLY $receipt;
    COMMIT;`, {
    task, expected, mode, reason, references, ac_ids: acIds, subject: principal.sub, actor: actorOf(principal),
    evidence: `协调席 ${principal.sub} 退回${mode === 'supplement' ? '补证' : '返工'}：${reason}${references.length ? `\n引用：${references.join('；')}` : ''}${acIds.length ? `\n验收条目：${acIds.join('、')}` : ''}`,
  });
  // 退回落库后回收工作树（与员工退回的事件点一致）；回收失败不影响退回本身。重放不再回收。
  const tree = receipt.tree;
  if (!replayed && typeof tree === 'string' && ctx.reclaimWorktree) await ctx.reclaimWorktree(tree).catch(() => undefined);
  return receipt.result ?? {};
}

export async function sha256Hex(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
