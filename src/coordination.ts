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
  /** tasks.progress_at，Unix 秒：领取新租约或记录检查点时更新，是调度器的进展时钟。 */
  progressAt?: number;
  submittedBy?: string;
  acceptedBy?: string;
}
/** 一条服务端事实（审计行或运行时活动行）。id 唯一，同一时间戳下用它定序，结果不依赖读取顺序。 */
export interface CoordinationFact {
  id: string;
  task: string;
  action: string;
  actor: string;
  version?: number;
  /** ISO 时间；无法解析的时间排在最前，不会被当成最新事实。 */
  at: string;
  /** 只有模型自报会携带正文（已脱敏、截断）。 */
  text?: string;
}
/** 投影输出的事实引用只含元数据；正文只出现在 selfReport 里。 */
export type CoordinationEvent = Omit<CoordinationFact, 'text'>;
export type CoordinationStage = 'accepted' | 'unaccepted' | 'doing' | 'review' | 'blocked' | 'waiting' | 'unknown';
export type CoordinationLease = 'active' | 'expired' | 'none' | 'unknown';
export type CoordinationScope = { kind: 'owner' } | { kind: 'grant'; projects: string[]; tasks: string[]; roles: string[] };
/** 计数与界面的固定顺序：先看卡住与待复核的，独立验收通过排最后。 */
export const COORDINATION_STAGES: readonly CoordinationStage[] = ['blocked', 'review', 'doing', 'unaccepted', 'waiting', 'unknown', 'accepted'];

export interface CoordinationSnapshot {
  at: number;
  scope: CoordinationScope;
  /** 非作废任务数。不给百分比：完成只以独立验收事实计入。 */
  total: number;
  counts: Record<CoordinationStage, number>;
  tasks: Array<Omit<CoordinationTask, 'progressAt'> & {
    stage: CoordinationStage;
    /** 有效租约的负责人；租约过期或没有租约时为 null。 */
    holder: string | null;
    lease: CoordinationLease;
    /** 进展时钟（ISO）；任务没有该时钟时为 null，界面显示未知。 */
    progressAt: string | null;
    /** 最近一次服务端记录的领取或检查点；无记录为 null，界面显示未知。 */
    progress: CoordinationEvent | null;
    /** 当前有效负责人的机器观测（领取或运行时活动）；与自报、验收分列。 */
    activity: CoordinationEvent | null;
    /** 最近一次模型自报；current 表示属于任务当前版本。自报不计入完成。 */
    selfReport: (CoordinationEvent & { current: boolean; text?: string }) | null;
    /** 独立验收：当前版本，且验收人是任务记录的验收人、不是提交人。 */
    acceptance: CoordinationEvent | null;
  }>;
}

const EVENT_ACTIONS = ['claim', 'checkpoint', 'submit', 'block', 'accept', 'owner_approve'];
const PROGRESS_ACTIONS = ['claim', 'checkpoint'];
const REPORT_ACTIONS = ['checkpoint', 'submit', 'block'];
const ACCEPT_ACTIONS = ['accept', 'owner_approve'];
const ACTIVITY_ACTIONS = ['claim', 'agent_activity'];

const cmp = <T extends number | string>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
const timeOf = (fact: CoordinationFact): number => {
  const ms = Date.parse(fact.at);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};
/** 全序：时间、任务版本、记录标识。只取决于事实本身，与读取顺序无关。 */
const compareFacts = (a: CoordinationFact, b: CoordinationFact): number =>
  cmp(timeOf(a), timeOf(b)) || cmp(a.version ?? -1, b.version ?? -1) || cmp(a.id, b.id);
const latest = (facts: readonly CoordinationFact[]): CoordinationFact | null =>
  facts.reduce<CoordinationFact | null>((best, fact) => (best === null || compareFacts(fact, best) > 0 ? fact : best), null);
/** 同一记录只留一份，带正文的副本优先；重复输入不改变结果。 */
const distinct = (facts: readonly CoordinationFact[]): CoordinationFact[] => {
  const byId = new Map<string, CoordinationFact>();
  for (const fact of facts) {
    const kept = byId.get(fact.id);
    if (kept === undefined || (kept.text === undefined && fact.text !== undefined)) byId.set(fact.id, fact);
  }
  return [...byId.values()];
};
const groupByTask = (facts: readonly CoordinationFact[]): Map<string, CoordinationFact[]> => {
  const groups = new Map<string, CoordinationFact[]>();
  for (const fact of distinct(facts)) {
    const group = groups.get(fact.task) ?? [];
    group.push(fact);
    groups.set(fact.task, group);
  }
  return groups;
};
const meta = ({ id, task, action, actor, version, at }: CoordinationFact): CoordinationEvent => ({ id, task, action, actor, version, at });
/** 独立验收：任务已完成，存在当前版本、由任务记录的验收人签署的 accept/owner_approve；验收人不得是提交人。 */
const independentAcceptance = (task: CoordinationTask, history: readonly CoordinationFact[]): CoordinationFact | null => {
  if (task.state !== 'done' || !task.submittedBy || !task.acceptedBy || task.acceptedBy === task.submittedBy) return null;
  const accept = latest(history.filter(f => ACCEPT_ACTIONS.includes(f.action) && f.version === task.version));
  return accept !== null && accept.actor === task.acceptedBy ? accept : null;
};

/** Unix 秒转 ISO；缺失或超出 Date 范围都视为未知，不编造时间。 */
const clockOf = (seconds: number | undefined): string | null => {
  if (seconds === undefined) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

/**
 * 纯投影：同一任务与事实集合重放必得同一结果，与事实的读取顺序无关。
 * 进展由任务的进展时钟与服务端记录的领取、检查点共同给出；活动只属于当前有效租约的负责人；自报与独立验收各自独立，互不推算完成。
 */
export function buildCoordinationSnapshot(tasks: CoordinationTask[], facts: CoordinationFact[], now: number,
  scope: CoordinationScope): CoordinationSnapshot {
  const groups = groupByTask(facts);
  const counts = Object.fromEntries(COORDINATION_STAGES.map(stage => [stage, 0])) as Record<CoordinationStage, number>;
  const rows = tasks.filter(task => task.state !== 'void').map(task => {
    const history = groups.get(task.id) ?? [];
    const acceptance = independentAcceptance(task, history);
    const stage: CoordinationStage = task.state === 'done' ? (acceptance ? 'accepted' : 'unaccepted')
      : task.state === 'doing' ? 'doing' : task.state === 'review' ? 'review' : task.state === 'blocked' ? 'blocked'
      : task.state === 'ready' || task.state === 'planned' ? 'waiting' : 'unknown';
    const lease: CoordinationLease = !task.employee ? 'none'
      : !Number.isFinite(task.leaseExpiresAt) ? 'unknown' : task.leaseExpiresAt! > now / 1000 ? 'active' : 'expired';
    const holder = lease === 'active' ? task.employee! : null;
    const progress = latest(history.filter(f => PROGRESS_ACTIONS.includes(f.action)));
    const activity = holder === null ? null : latest(history.filter(f => f.actor === holder && ACTIVITY_ACTIONS.includes(f.action)));
    const report = latest(history.filter(f => REPORT_ACTIONS.includes(f.action)));
    counts[stage]++;
    const { progressAt: clock, ...base } = task;
    return {
      ...base, stage, holder, lease, progressAt: clockOf(clock),
      progress: progress === null ? null : meta(progress),
      activity: activity === null ? null : meta(activity),
      selfReport: report === null ? null : { ...meta(report), current: report.version === task.version,
        ...(report.text !== undefined ? { text: report.text } : {}) },
      acceptance: acceptance === null ? null : meta(acceptance),
    };
  });
  rows.sort((a, b) => COORDINATION_STAGES.indexOf(a.stage) - COORDINATION_STAGES.indexOf(b.stage) || cmp(a.id, b.id));
  return { at: now, scope, total: rows.length, counts, tasks: rows };
}

export const coordinationRecord = (kind: string, key: string) =>
  new RecordId('company_meta', `coordination:${kind}:${key}`);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = (value: unknown): string | undefined => value instanceof RecordId ? String(value.id)
  : typeof value === 'string' ? value.replace(/^(task|project|employee):/, '') : undefined;
const recordText = (value: unknown): string => value instanceof RecordId ? value.toString() : String(value ?? '');
const isoOf = (value: unknown): string => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return '';
};
const bodyOf = (evidence: string): string => redactText(evidence).slice(0, 2000);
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

/** 任务行 → 投影输入。SQL 读取与测试重放共用这一映射。 */
export function coordinationTaskOf(row: Record<string, unknown>): CoordinationTask {
  return {
    id: keyOf(row.id) ?? '', title: String(row.title ?? ''), state: String(row.state ?? ''), version: Number(row.version),
    project: keyOf(row.project), role: typeof row.executor_role === 'string' ? row.executor_role : undefined,
    employee: keyOf(row.current_employee),
    leaseExpiresAt: typeof row.lease_expires_at === 'number' ? row.lease_expires_at : undefined,
    progressAt: typeof row.progress_at === 'number' ? row.progress_at : undefined,
    submittedBy: keyOf(row.submitted_by), acceptedBy: keyOf(row.accepted_by),
  };
}
/** 审计行 → 事实。 */
export function coordinationFactOf(task: string, row: Record<string, unknown>): CoordinationFact {
  return {
    id: recordText(row.id), task, action: String(row.action ?? ''), actor: keyOf(row.actor) ?? '',
    version: typeof row.version === 'number' ? row.version : undefined, at: isoOf(row.at),
    ...(typeof row.evidence === 'string' ? { text: bodyOf(row.evidence) } : {}),
  };
}
/** 运行时活动行 → 事实；没有观测时间的记录无法定序，直接不计入。 */
export function coordinationLiveOf(task: string, row: Record<string, unknown>): CoordinationFact | null {
  if (typeof row.last_at !== 'number' || !Number.isFinite(row.last_at)) return null;
  const at = new Date(row.last_at);
  if (!Number.isFinite(at.getTime())) return null;
  return { id: recordText(row.id), task, action: 'agent_activity', actor: keyOf(row.employee) ?? '', at: at.toISOString() };
}
/** 读取正文前先定位每个任务的最新自报，规则与投影完全相同。 */
export function selfReportIds(tasks: readonly CoordinationTask[], facts: readonly CoordinationFact[]): string[] {
  const groups = groupByTask(facts);
  return tasks.filter(task => task.state !== 'void').flatMap(task => {
    const report = latest((groups.get(task.id) ?? []).filter(f => REPORT_ACTIONS.includes(f.action)));
    return report === null ? [] : [report.id];
  });
}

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
/**
 * 服务端核验的模型能力探针种类。仓库里目前没有这类探针，所以列表为空：verified_model_limit 不可用，
 * 自报、任意 acceptance_evidence 行与自称的 coordination_reason 都不能让它通过。
 */
export const MODEL_LIMIT_PROBE_KINDS: readonly string[] = [];
const MODEL_LIMIT_REFUSED = '没有服务端可核验的模型能力探针，不能以模型能力归因；请改选 missing_tool、unclear_context 或 unknown';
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
  constructor(private readonly db: Surreal, private readonly subject: string,
    private readonly modelLimitProbes: readonly string[] = MODEL_LIMIT_PROBE_KINDS) {}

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
      if (/coordination model limit unverified/.test(message)) throw new CompanyError('forbidden', MODEL_LIMIT_REFUSED);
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

  /** 只读快照，经由同一投影；协调主体只能读授权范围。 */
  async snapshot(): Promise<CoordinationSnapshot> {
    const grant = await this.grant();
    return readCoordinationSnapshot(this.db, { kind: 'grant', grant });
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
    // 没有可信探针种类时，模型能力归因在查库前就拒绝，不接受任何自报或任意证据行。
    if (reason === 'verified_model_limit' && (verification === undefined || this.modelLimitProbes.length === 0)) {
      throw new CompanyError('forbidden', MODEL_LIMIT_REFUSED);
    }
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
          IF $v = NONE OR $v.kind != 'machine' OR $v.verified != true OR $v.evidence_type != 'probe' OR
            $v.verifier != 'github-actions' OR $v.task != $task OR $v.task_version != $expected OR
            $v.source.probe.kind NOT IN $model_probes {
            THROW 'coordination model limit unverified'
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
      model_probes: [...this.modelLimitProbes],
      verification: verification ? new RecordId('acceptance_evidence', verification) : undefined });
  }
}

/** 快照的读取范围。老板是公司唯一真人，老板视图读全公司未作废任务，并在快照的 scope 中明示；协调主体视图只读授权范围。 */
export type CoordinationView = { kind: 'owner' } | { kind: 'grant'; grant: CoordinationGrant };

/**
 * 只读快照：一条语句取出任务、其审计事实与未过期的运行时活动，正文只为每个任务的最新自报读取，
 * 然后交给同一纯投影。与对全部事实的完整重放结果一致（见 fork 测试）。
 */
export async function readCoordinationSnapshot(db: Surreal, view: CoordinationView, now = Date.now()): Promise<CoordinationSnapshot> {
  const grant = view.kind === 'grant' ? view.grant : undefined;
  const scope: CoordinationScope = grant
    ? { kind: 'grant', projects: grant.projects, tasks: grant.tasks, roles: grant.roles } : { kind: 'owner' };
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(`
    SELECT id, title, state, version, project, executor_role, current_employee, lease_expires_at, progress_at, submitted_by, accepted_by,
      (SELECT id, action, actor, version, at FROM audit WHERE task = $parent.id AND action IN $event_actions) AS events,
      (SELECT id, employee, activity.lastActivityAt AS last_at FROM agent_activity
        WHERE task = $parent.id AND expires_at > $now) AS live
    FROM task WHERE state != 'void' AND
      ($owner OR (executor_role IN $roles AND (record::id(id) IN $tasks_scope OR project IN $projects)));`, {
    owner: view.kind === 'owner', roles: grant?.roles ?? [], tasks_scope: grant?.tasks ?? [],
    projects: (grant?.projects ?? []).map(project => new RecordId('project', project)),
    event_actions: EVENT_ACTIONS, now: new Date(now),
  });
  const tasks: CoordinationTask[] = [];
  const facts: CoordinationFact[] = [];
  const records = new Map<string, unknown>();
  for (const row of rows ?? []) {
    const task = coordinationTaskOf(row);
    tasks.push(task);
    for (const event of (Array.isArray(row.events) ? row.events : []) as Array<Record<string, unknown>>) {
      const fact = coordinationFactOf(task.id, event);
      facts.push(fact);
      records.set(fact.id, event.id);
    }
    for (const live of (Array.isArray(row.live) ? row.live : []) as Array<Record<string, unknown>>) {
      const fact = coordinationLiveOf(task.id, live);
      if (fact !== null) facts.push(fact);
    }
  }
  const reports = selfReportIds(tasks, facts).flatMap(id => records.has(id) ? [records.get(id)] : []);
  if (reports.length > 0) {
    const [bodies] = await db.query<[Array<Record<string, unknown>>]>(
      "SELECT id, string::slice(evidence ?? '', 0, 10000) AS evidence FROM $ids;", { ids: reports });
    const byId = new Map((bodies ?? []).map(row => [recordText(row.id), row.evidence] as const));
    for (const fact of facts) {
      const body = byId.get(fact.id);
      if (typeof body === 'string') fact.text = bodyOf(body);
    }
  }
  return buildCoordinationSnapshot(tasks, facts, now, scope);
}

export async function readCoordinationResolutions(db: Surreal, task: RecordId): Promise<CoordinationResolution[]> {
  const [rows] = await db.query<[CoordinationResolution[]]>(`
    SELECT * FROM company_meta WHERE kind = 'coordination_resolution' AND task = $task ORDER BY at;`, { task });
  return rows ?? [];
}
