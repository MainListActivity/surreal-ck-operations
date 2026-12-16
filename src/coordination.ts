import { createHash } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { redactText } from './ops/redact.ts';

/** #2357 的身份适配层只传已验签 subject；作用域和撤销始终从公司库重读，不信请求参数。 */
export interface CoordinationGrant {
  subject: string;
  enabled: boolean;
  projects: string[];
  tasks: string[];
  roles: string[];
}
export interface CoordinationTask {
  id: string;
  title: string;
  state: string;
  version: number;
  project?: string;
  role?: string;
  employee?: string;
  leaseExpiresAt?: number;
  submittedBy?: string;
  acceptedBy?: string;
}
export interface CoordinationFact {
  task: string;
  action: string;
  actor: string;
  version?: number;
  at: string;
  text?: string;
}
export type CoordinationStage = 'accepted' | 'doing' | 'review' | 'blocked' | 'waiting' | 'unknown';
export interface CoordinationSnapshot {
  at: number;
  total: number;
  counts: Record<CoordinationStage, number>;
  /** 这是有验收事实的任务占比，不是模型或员工的工作完成度。空集为未知。 */
  acceptedRatio: number | null;
  tasks: Array<CoordinationTask & {
    stage: CoordinationStage;
    holder: string | null;
    lease: 'active' | 'expired' | 'unknown';
    activity: CoordinationFact | null;
    selfReport: CoordinationFact | null;
    acceptance: CoordinationFact | null;
    percent: null;
  }>;
}

/** 纯投影：重放相同任务/审计/时钟必得相同结果。模型 checkpoint、活动和 submit 都不是验收。 */
export function buildCoordinationSnapshot(tasks: CoordinationTask[], facts: CoordinationFact[], now: number): CoordinationSnapshot {
  const counts: CoordinationSnapshot['counts'] = { accepted: 0, doing: 0, review: 0, blocked: 0, waiting: 0, unknown: 0 };
  const ordered = [...facts].sort((a, b) => a.at.localeCompare(b.at));
  const rows = tasks.filter(t => t.state !== 'void').map(t => {
    const history = ordered.filter(f => f.task === t.id);
    const latest = (...actions: string[]) => history.filter(f => actions.includes(f.action)).at(-1) ?? null;
    const accepted = latest('accept', 'owner_approve');
    // 当前终态 + 验收人匹配 + 提交人与验收人不同 + 当前版本验收审计，不能用陈旧签署冒充本轮通过。
    const acceptance = t.state === 'done' && t.submittedBy && t.acceptedBy && t.acceptedBy !== t.submittedBy && accepted &&
      accepted.actor.replace(/^employee:/, '') === t.acceptedBy && accepted.version === t.version ? accepted : null;
    const stage: CoordinationStage = acceptance ? 'accepted'
      : t.state === 'doing' ? 'doing' : t.state === 'review' ? 'review'
      : t.state === 'blocked' ? 'blocked' : ['ready', 'planned'].includes(t.state) ? 'waiting' : 'unknown';
    counts[stage]++;
    const lease: 'active' | 'expired' | 'unknown' = !t.employee || !Number.isFinite(t.leaseExpiresAt) ? 'unknown'
      : t.leaseExpiresAt! > now / 1000 ? 'active' : 'expired';
    return { ...t, stage, holder: lease === 'active' ? t.employee! : null, lease,
      activity: latest('claim', 'heartbeat', 'agent_activity'), selfReport: latest('checkpoint', 'submit', 'block'),
      acceptance, percent: null };
  });
  return { at: now, total: rows.length, counts, acceptedRatio: rows.length ? counts.accepted / rows.length : null, tasks: rows };
}

export const coordinationRecord = (kind: string, key: string) =>
  new RecordId('company_meta', `coordination:${kind}:${key}`);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = (value: unknown): string | undefined => value instanceof RecordId ? String(value.id)
  : typeof value === 'string' ? value.replace(/^(task|project|employee):/, '') : undefined;
const text = (value: unknown, field: string, max = 4000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new CompanyError('invalid', `${field} 无效`);
  return value.trim();
};
const key = (value: unknown, field: string): string => {
  const result = text(value, field, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(result)) throw new CompanyError('invalid', `${field} 无效`);
  return result;
};
const revision = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new CompanyError('invalid', '修订号无效');
  return value as number;
};
const safe = (value: unknown, field: string, max = 4000) => {
  const result = text(value, field, max);
  if (redactText(result) !== result) throw new CompanyError('invalid', `${field} 不得含凭证`);
  return result;
};
const dateOf = (value: unknown): string => String(value ?? '');

export interface CoordinationSeat {
  kind: 'coordination_seat';
  seat: string;
  revision: number;
  subject: string;
  session: string;
  handoff: string;
  at: unknown;
}
export const UNBLOCK_REASONS = ['missing_tool', 'unclear_context', 'verified_model_limit', 'unknown'] as const;
export type UnblockReason = typeof UNBLOCK_REASONS[number];
export interface CoordinationResolution {
  kind: 'coordination_resolution';
  task: RecordId;
  seat: string;
  subject: string;
  session: string;
  at: unknown;
  reason: UnblockReason;
  explanation: string;
  supplement: string;
  references: string[];
  beforeVersion: number;
  afterVersion: number;
  beforeState: string;
  afterState: string;
  digest: string;
}

/** Grant 的写入由正式身份签发流程调用一次，普通协调动作绝不需要老板逐步确认。 */
export function parseCoordinationGrant(input: Record<string, unknown>): CoordinationGrant {
  const list = (name: string) => {
    const v = input[name];
    if (!Array.isArray(v) || v.length > 100 || v.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(x))) {
      throw new CompanyError('invalid', `${name} 无效`);
    }
    return [...new Set(v as string[])];
  };
  const grant = { subject: key(input.subject, 'subject'), enabled: input.enabled === true,
    projects: list('projects'), tasks: list('tasks'), roles: list('roles') };
  if (!grant.projects.length && !grant.tasks.length) throw new CompanyError('invalid', '必须显式指定项目或任务范围');
  if (!grant.roles.length) throw new CompanyError('invalid', '必须显式指定岗位范围');
  return grant;
}

/** 在事务内重读授权，同时写 fence 形成与撤销的读写冲突；不允许先验权、后无条件写。 */
const GRANT = `
  LET $g = SELECT * FROM ONLY $grant;
  IF $g.enabled != true OR $g.subject != $subject { THROW 'coordination forbidden' };
  UPDATE ONLY $grant SET fence = (fence ?? 0) + 1;
`;
const SCOPE = `
  IF $t = NONE OR $t.executor_role NOT IN $g.roles OR
    (record::id($task) NOT IN $g.tasks AND $t.project NOT IN $g.projects.map(|$p| type::record('project', $p))) { THROW 'coordination forbidden' };
`;
const SEAT = `
  LET $s = SELECT * FROM ONLY $seat_record;
  IF $s.revision != $seat_revision OR $s.subject != $subject OR $s.session != $session_id { THROW 'coordination seat conflict' };
  UPDATE ONLY $seat_record SET fence = (fence ?? 0) + 1;
`;
const NO_OWNER_GATE = `
  IF $t.kind IN ['release', 'deploy', 'gate'] OR $t.reviewer_role = 'owner' OR
    $t.high_impact = true OR $t.owner_only = true OR $t.wait_kind != NONE OR $t.wait_event != NONE OR
    $t.fault_id != NONE OR $t.quota_resets_at != NONE { THROW 'coordination reserved boundary' };
  LET $protected = SELECT id FROM protected_command WHERE owner_only = true AND
    command IN ['reply', 'coordination_unblock', 'coordination.*', '*'] LIMIT 1;
  IF array::len($protected) > 0 { THROW 'coordination reserved boundary' };
`;

/** 所有调用使用已验签主体。没有服务端授权行即拒绝，不能借普通员工/MCP provider 或老板令牌代行。 */
export class CoordinationDesk {
  constructor(private readonly db: Surreal, private readonly subject: string) {}

  private vars() {
    return { subject: key(this.subject, 'subject'), grant: coordinationRecord('grant', this.subject) };
  }

  private async grant(): Promise<CoordinationGrant> {
    const grant = await this.db.select<CoordinationGrant>(this.vars().grant);
    if (!grant?.enabled || grant.subject !== this.subject) throw new CompanyError('forbidden', '没有有效协调授权');
    return grant;
  }

  private async run<T>(sql: string, vars: Record<string, unknown>): Promise<T> {
    try {
      const result = await this.db.query<unknown[]>(sql, { ...this.vars(), ...vars });
      const receipt = result.at(-2);
      if (receipt === undefined || receipt === null) throw new CompanyError('unavailable', '协调事务未返回回执，请重读状态确认');
      return receipt as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/coordination forbidden|reserved boundary/.test(message)) throw new CompanyError('forbidden', '超出协调授权或属于保留决策边界');
      if (/coordination .*conflict|transaction conflict|already exists/i.test(message)) throw new CompanyError('conflict', '席位、任务或幂等键已更新；请重读后重试');
      throw error;
    }
  }

  async seat(seatId: string): Promise<{ current: CoordinationSeat | null; history: unknown[] }> {
    await this.grant();
    const seat = key(seatId, 'seat');
    // 同一席位的访问者也必须显式有席位许可；不得因有其他项目授权读出交接上下文。
    const [rows, history] = await this.db.query<[CoordinationSeat[], unknown[]]>(`
      SELECT * FROM $seat WHERE subject = $subject;
      SELECT result.revision AS revision, result.session AS session, previous.session AS previousSession, subject, at
        FROM company_meta WHERE kind = 'coordination_handoff' AND seat = $seat_id AND subject = $subject ORDER BY at DESC LIMIT 25;`,
    { seat: coordinationRecord('seat', `${this.subject}:${seat}`), seat_id: seat, subject: this.subject });
    return { current: rows?.[0] ?? null, history: history ?? [] };
  }

  async takeover(input: Record<string, unknown>): Promise<CoordinationSeat> {
    const seat = key(input.seat, 'seat'), session = key(input.session, 'session');
    const expected = revision(input.expectedRevision), handoff = safe(input.handoff, 'handoff', 8000);
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ seat, session, expected, handoff });
    const seatRecord = coordinationRecord('seat', `${this.subject}:${seat}`);
    const receipt = coordinationRecord('handoff', hash([this.subject, seat, requestKey]));
    return this.run<CoordinationSeat>(`BEGIN;
      ${GRANT}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        LET $live = SELECT * FROM ONLY $seat_record;
        IF $live.revision != $prior.result.revision OR $live.session != $session_id { THROW 'coordination seat conflict' };
        RETURN $prior.result;
      } ELSE {
        LET $s = SELECT * FROM ONLY $seat_record;
        IF ($s.revision ?? 0) != $expected { THROW 'coordination seat conflict' };
        LET $next = UPSERT ONLY $seat_record CONTENT {
          kind: 'coordination_seat', seat: $seat_id, revision: $expected + 1,
          subject: $subject, session: $session_id, handoff: $handoff, at: time::now()
        } RETURN AFTER;
        CREATE ONLY $receipt CONTENT { kind: 'coordination_handoff', seat: $seat_id, subject: $subject,
          previous: $s, result: $next, at: time::now(), digest: $digest };
        RETURN $next;
      };
      COMMIT;`, { seat_record: seatRecord, seat_id: seat, session_id: session, expected, handoff, digest, receipt });
  }

  async snapshot(): Promise<CoordinationSnapshot> {
    const g = await this.grant();
    return readCoordinationSnapshot(this.db, g);
  }

  async resolutions(taskId: string): Promise<CoordinationResolution[]> {
    const task = new RecordId('task', key(taskId.replace(/^task:/, ''), 'taskId'));
    const g = await this.grant();
    const row = await this.db.select<{ project?: RecordId; executor_role?: string }>(task);
    if (!row || !g.roles.includes(row.executor_role ?? '') ||
      (!g.tasks.includes(String(task.id)) && !g.projects.includes(keyOf(row.project) ?? ''))) throw new CompanyError('forbidden', '任务不在协调范围');
    return readCoordinationResolutions(this.db, task);
  }

  async unblock(input: Record<string, unknown>): Promise<CoordinationResolution> {
    const task = new RecordId('task', key(String(input.taskId ?? '').replace(/^task:/, ''), 'taskId'));
    const seat = key(input.seat, 'seat'), session = key(input.session, 'session');
    const seatRevision = revision(input.seatRevision), expected = revision(input.expectedVersion);
    const reason = (input.reason ?? 'unknown') as UnblockReason;
    if (!UNBLOCK_REASONS.includes(reason)) throw new CompanyError('invalid', '阻塞分类无效');
    const explanation = safe(input.explanation, 'explanation'), supplement = safe(input.supplement, 'supplement', 8000);
    if (!Array.isArray(input.references) || input.references.length > 20 || input.references.some(x => typeof x !== 'string')) throw new CompanyError('invalid', 'references 无效');
    const references = input.references.map(x => safe(x, 'reference', 500));
    const verification = input.verification === undefined ? undefined : key(input.verification, 'verification');
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ task: String(task), seat, session, seatRevision, expected, reason, explanation, supplement, references, verification });
    const receipt = coordinationRecord('resolution', hash([this.subject, requestKey]));
    return this.run<CoordinationResolution>(`BEGIN;
      ${GRANT}
      LET $t = SELECT * FROM ONLY $task;
      ${SCOPE}
      ${SEAT}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        RETURN $prior;
      } ELSE {
        ${NO_OWNER_GATE}
        IF $t.version != $expected OR $t.state != 'blocked' OR $t.blocked_to != 'owner' OR
          $t.dispatch_attempt != NONE OR ($t.current_employee != NONE AND $t.lease_expires_at > time::unix(time::now())) {
          THROW 'coordination task conflict'
        };
        LET $blocks = SELECT id FROM audit WHERE task = $task AND action IN ['block', 'escalate'] AND version = $expected LIMIT 1;
        IF array::len($blocks) != 1 { THROW 'coordination task conflict' };
        IF $reason = 'verified_model_limit' {
          LET $v = SELECT * FROM ONLY $verification;
          IF $v.kind != 'machine' OR $v.verified != true OR $v.task != $task OR
            $v.source.coordination_reason != 'model_capability' OR $v.task_version != $expected {
            THROW 'coordination forbidden'
          };
        };
        LET $state = IF $t.resume_state IN ['doing', 'review', 'ready'] THEN $t.resume_state ELSE 'ready' END;
        LET $next = UPDATE ONLY $task SET state = $state, blocked_to = NONE, resume_role = NONE, resume_state = NONE,
          current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE, version = $t.version + 1 RETURN AFTER;
        LET $resolution = CREATE ONLY $receipt CONTENT { kind: 'coordination_resolution', task: $task,
          seat: $seat_id, subject: $subject, session: $session_id, at: time::now(),
          reason: $reason, explanation: $explanation, supplement: $supplement, references: $references,
          verification: $verification, beforeVersion: $t.version, afterVersion: $next.version,
          blockAudit: $blocks[0].id,
          beforeState: $t.state, afterState: $next.state, digest: $digest } RETURN AFTER;
        CREATE audit CONTENT { task: $task, actor: $subject, action: 'coordination_unblock',
          evidence: $supplement, version: $next.version, at: time::now() };
        RETURN $resolution;
      };
      COMMIT;`, { task, seat_record: coordinationRecord('seat', `${this.subject}:${seat}`), seat_id: seat, session_id: session,
      seat_revision: seatRevision, expected, reason, explanation, supplement, references, digest, receipt,
      verification: verification ? new RecordId('acceptance_evidence', verification) : undefined });
  }
}

/** 老板视图只读：不以老板身份调用 CoordinationDesk 写动作。范围为空的任务也会显示为未知而非“已完成”。 */
export async function readCoordinationSnapshot(db: Surreal, grant?: CoordinationGrant): Promise<CoordinationSnapshot> {
  const results = await db.query<unknown[]>(`BEGIN;
    LET $tasks = SELECT id, title, state, version, project, executor_role, current_employee, lease_expires_at,
      submitted_by, accepted_by,
      (SELECT task, action, actor, version, at FROM audit WHERE task = $parent.id
        AND action IN ['accept', 'owner_approve'] ORDER BY at DESC LIMIT 1) AS acceptance_fact,
      (SELECT task, action, actor, version, at FROM audit WHERE task = $parent.id
        AND action IN ['claim', 'heartbeat'] ORDER BY at DESC LIMIT 1) AS activity_fact,
      (SELECT task, action, actor, version, at, string::slice(evidence ?? '', 0, 2000) AS evidence FROM audit WHERE task = $parent.id
        AND action IN ['checkpoint', 'submit', 'block'] ORDER BY at DESC LIMIT 1) AS self_report_fact,
      (SELECT task, employee, activity.state AS state, activity.lastActivityAt AS last_at FROM agent_activity
        WHERE task = $parent.id AND employee = $parent.current_employee AND expires_at > time::now()
        ORDER BY last_at DESC LIMIT 1) AS live_activity
      FROM task WHERE state != 'void' AND
      ($owner OR (executor_role IN $roles AND (record::id(id) IN $tasks_scope OR project IN $projects)));
    RETURN $tasks;
    COMMIT;`, { owner: !grant, roles: grant?.roles ?? [], tasks_scope: grant?.tasks ?? [],
    projects: (grant?.projects ?? []).map(p => new RecordId('project', p)) });
  const tasks = results.at(-2) as Array<Record<string, unknown>>;
  const facts = tasks.flatMap(t => ['acceptance_fact', 'activity_fact', 'self_report_fact']
    .flatMap(k => Array.isArray(t[k]) ? t[k] as Array<Record<string, unknown>> : []));
  for (const t of tasks) for (const a of (t.live_activity ?? []) as Array<Record<string, unknown>>) {
    if (typeof a.last_at === 'number' && Number.isFinite(a.last_at)) facts.push({
      task: a.task, action: 'agent_activity', actor: a.employee,
      at: new Date(a.last_at).toISOString(), evidence: typeof a.state === 'string' ? a.state : '',
    });
  }
  return buildCoordinationSnapshot((tasks ?? []).map(t => ({
    id: keyOf(t.id)!, title: String(t.title ?? ''), state: String(t.state ?? ''), version: Number(t.version),
    project: keyOf(t.project), role: typeof t.executor_role === 'string' ? t.executor_role : undefined,
    employee: keyOf(t.current_employee), leaseExpiresAt: typeof t.lease_expires_at === 'number' ? t.lease_expires_at : undefined,
    submittedBy: keyOf(t.submitted_by), acceptedBy: keyOf(t.accepted_by),
  })), (facts ?? []).map(f => ({ task: keyOf(f.task)!, action: String(f.action), actor: keyOf(f.actor) ?? '',
    version: typeof f.version === 'number' ? f.version : undefined, at: dateOf(f.at),
    text: typeof f.evidence === 'string' ? redactText(f.evidence).slice(0, 2000) : undefined })), Date.now());
}

export async function readCoordinationResolutions(db: Surreal, task: RecordId): Promise<CoordinationResolution[]> {
  const [rows] = await db.query<[CoordinationResolution[]]>(`
    SELECT * FROM company_meta WHERE kind = 'coordination_resolution' AND task = $task ORDER BY at;`, { task });
  return rows ?? [];
}
