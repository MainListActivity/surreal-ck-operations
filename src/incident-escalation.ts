/**
 * 严重故障单（critical / [P0]）无人接单时的两级升级与恢复通知关联。
 *
 * - 升级判断完全在派工 tick 之外运行：tick 暂停、连续 skipped、更新排空或失败时仍会评估并写标红。
 * - 只写公司库既有表（task / audit / company_meta），不新增 schema；不调用任何外发通道，不改全局暂停和阈值。
 * - 每次写入在一个事务里重新读取并核对状态、版本、租约与在途派工；两级升级各用固定审计 id 去重。
 */
import { RecordId } from 'surrealdb';
import type { Surreal } from 'surrealdb';
import {
  INCIDENT_ESCALATION_LEVEL1_MS,
  dueEscalationLevels,
  isEscalatableIncident,
  type DispatchStallView,
} from './incident-escalation-shared.ts';
import { bareId, timeMs, withConflictRetry } from './incident-recovery.ts';
import { inWorkHours, parseWorkHours } from './work-hours.ts';

const ACTOR = 'system:incident-escalation';
const PROGRESS_ACTIONS = [
  'claim', 'checkpoint', 'submit', 'owner_submit', 'return', 'accept', 'reject', 'release', 'revoke',
  'block', 'approve', 'reassign', 'resume', 'dependency_unlocked', 'owner_reply', 'owner_edit', 'owner_task_update',
];

export interface EscalationHook {
  /** 测试接缝：在最终事务写入前运行，用来制造接单/升级并发。生产不传。 */
  beforeWrite?: (info: { taskId: string; level: 1 | 2 }) => Promise<void>;
}

export interface TickStallSignal {
  skipped?: string;
  failed?: boolean;
  consecutiveSkipped?: number;
}

export interface EvaluateOptions {
  /** 毫秒时钟；生产用真实时间，测试/演练用注入时钟。 */
  now?: number;
  tick?: TickStallSignal;
  hook?: EscalationHook;
  /** 只评估指定任务（演练用），不触碰其它故障单，也不改写派工停滞状态。 */
  onlyTaskIds?: readonly string[];
}

export interface DispatchStallRecord {
  stalled: boolean;
  reason?: string;
  detail?: string;
  since?: number;
  at?: number;
  skipped?: string;
  consecutive?: number;
}

export interface EscalationOutcome {
  evaluated: number;
  level1: string[];
  level2: string[];
  skipped: Array<{ taskId: string; reason: string }>;
  stall: DispatchStallRecord;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const isDuplicate = (error: unknown) => /incident-escalation:duplicate|incident-recovery:duplicate|already exists/i.test(errorText(error));
const isSkipped = (error: unknown) => /incident-escalation:skipped|incident-recovery:changed/i.test(errorText(error));

const LEVEL1_RECEIPT = (taskId: string) => new RecordId('audit', ['incident-escalation', taskId, 'level1']);
const LEVEL2_RECEIPT = (taskId: string) => new RecordId('audit', ['incident-escalation', taskId, 'level2']);

interface CandidateRow {
  id: RecordId;
  title?: string;
  state?: string;
  version?: number;
  current_employee?: unknown;
  dispatch_attempt?: unknown;
  lease_expires_at?: number;
  delivery_id?: unknown;
  created_at?: unknown;
  incident_severity?: string;
  incident_escalation_policy?: number;
  incident_escalation_level?: number;
  incident_priority_boost?: boolean;
  incident_substitute?: string | null;
  incident_source?: string;
  incident_key?: string;
  incident_occurrence?: unknown;
  submitted_by?: unknown;
  previous_employee?: unknown;
  runtime_execution?: { state?: string } | null;
  type?: string;
}

interface EmployeeRow {
  id: RecordId;
  role?: string;
  def?: RecordId | string;
  runtime_state?: string;
  active_task?: unknown;
  paseo_agent_id?: string;
  last_wake_at?: number;
  retired?: boolean;
  revoked?: boolean;
}
interface DefRow {
  id: RecordId;
  role?: string;
  provider?: string;
  enabled?: boolean;
  tracks?: string[];
  weight?: number;
  priority?: number;
  work_hours?: unknown;
}
interface ProviderHealthRow { provider?: string; state?: string; until?: number }

type SubstitutePick = { employeeId?: string; reason?: string };

async function chooseSubstitute(db: Surreal, task: CandidateRow, now: number): Promise<SubstitutePick> {
  const [employees] = await db.query<[EmployeeRow[]]>(
    `SELECT id, role, def, runtime_state, active_task, paseo_agent_id, last_wake_at, retired, revoked FROM employee
       WHERE retired != true AND revoked != true ORDER BY id;`);
  const [defs] = await db.query<[DefRow[]]>(
    'SELECT id, role, provider, enabled, tracks, weight, priority, work_hours FROM employee_def ORDER BY id;');
  const [health] = await db.query<[ProviderHealthRow[]]>('SELECT provider, state, until FROM provider_health;');
  const defsById = new Map(defs.map(def => [bareId(def.id, 'employee_def'), def]));
  const blocked = new Set((health ?? []).filter(row => row.state === 'exhausted' && (row.until ?? 0) > Math.floor(now / 1000))
    .map(row => String(row.provider ?? '')));
  const role = String((task as CandidateRow & { executor_role?: string }).executor_role ?? 'engineering');
  const discipline = (task as CandidateRow & { discipline?: string }).discipline;
  const previous = bareId(task.previous_employee, 'employee');
  const matchedDefs = defs.filter(def => def.enabled !== false && def.role === role
    && !(discipline && def.tracks?.length && !def.tracks.includes(discipline))
    && inWorkHours(parseWorkHours(def.work_hours), new Date(now)));
  if (!matchedDefs.length) return { reason: '没有符合岗位条件的启用编制' };
  const eligible = employees.filter(emp => {
    if (emp.role !== role || emp.runtime_state !== 'idle' || emp.paseo_agent_id === undefined) return false;
    if (emp.active_task !== undefined && emp.active_task !== null) return false;
    const defId = bareId(emp.def, 'employee_def');
    const def = defsById.get(defId);
    return !!def && matchedDefs.some(candidate => bareId(candidate.id, 'employee_def') === defId);
  });
  if (!eligible.length) return { reason: '没有符合条件的空闲员工' };
  const order = [...eligible].sort((a, b) => {
    const aPrev = bareId(a.id, 'employee') === previous ? 1 : 0;
    const bPrev = bareId(b.id, 'employee') === previous ? 1 : 0;
    if (aPrev !== bPrev) return aPrev - bPrev;
    const aDef = defsById.get(bareId(a.def, 'employee_def'));
    const bDef = defsById.get(bareId(b.def, 'employee_def'));
    const blockedRank = Number(blocked.has(String(aDef?.provider ?? ''))) - Number(blocked.has(String(bDef?.provider ?? '')));
    if (blockedRank) return blockedRank;
    const weight = (bDef?.weight ?? 0) - (aDef?.weight ?? 0);
    if (weight) return weight;
    const priority = (aDef?.priority ?? 100) - (bDef?.priority ?? 100);
    if (priority) return priority;
    const wake = (a.last_wake_at ?? 0) - (b.last_wake_at ?? 0);
    if (wake) return wake;
    return bareId(a.id, 'employee').localeCompare(bareId(b.id, 'employee'));
  });
  // Provider health cooldown may rule out every idle candidate; only pick one still dispatchable.
  const pick = order.find(emp => {
    const def = defsById.get(bareId(emp.def, 'employee_def'));
    return def ? !blocked.has(String(def.provider ?? '')) : false;
  });
  if (!pick) return { reason: '符合岗位条件的空闲员工都在订阅冷却中' };
  return { employeeId: bareId(pick.id, 'employee') };
}

async function progressed(db: Surreal, task: CandidateRow, taskId: string): Promise<boolean> {
  if ((task.version ?? 1) > 1) return true;
  if (task.submitted_by !== undefined && task.submitted_by !== null) return true;
  if (task.previous_employee !== undefined && task.previous_employee !== null) return true;
  const actions = PROGRESS_ACTIONS.map(action => `'${action}'`).join(', ');
  const [rows] = await db.query<[unknown[]]>(
    `SELECT VALUE id FROM audit WHERE task = $task AND action IN [${actions}] LIMIT 1;`,
    { task: task.id });
  return Array.isArray(rows) && rows.length > 0;
}

function levelEvidence(input: {
  level: 1 | 2; minutes: number; source?: string; key?: string; substitute?: string; substituteReason?: string;
  reason?: string; regressed?: boolean;
}): string {
  const target = `严重故障单（${input.source ?? '未知来源'} / ${input.key ?? '未知告警键'}）`;
  if (input.level === 1) {
    const extra = input.substitute
      ? `已改派替补员工 ${input.substitute}，并排到普通等待单之前`
      : `未找到可接替的空闲员工（${input.substituteReason ?? '无人可派'}），只提升优先级并保留记录，不抢占正在处理的工作`;
    return `${target}建单 ${input.minutes} 分钟仍无人接单：${extra}。`;
  }
  const why = input.regressed ? '有进展后又回到等待' : '建单超过 4 小时仍无人接单';
  return `${target}${why}：已升级至第二级并在老板端标红，仍排到普通等待单之前。`;
}

async function applyLevel(db: Surreal, task: CandidateRow, taskId: string, level: 1 | 2, input: {
  now: number; version: number; evidence: string; substitute?: string; substituteReason?: string; reason?: string;
}): Promise<'applied' | 'duplicate' | 'skipped'> {
  const receipt = level === 1 ? LEVEL1_RECEIPT(taskId) : LEVEL2_RECEIPT(taskId);
  const at = new Date(input.now).toISOString();
  const nowSec = Math.floor(input.now / 1000);
  const substitute = level === 1 ? (input.substitute ?? null) : null;
  const substituteReason = level === 1 ? (input.substituteReason ?? null) : null;
  const reason = level === 2 ? (input.reason ?? null) : null;
  const guard = `
      LET $t = SELECT * FROM ONLY $task;
      LET $existing = SELECT * FROM ONLY $receipt;
      LET $pending = SELECT id FROM dispatch_attempt WHERE task = $taskId AND state = 'pending' LIMIT 1;
      IF $t = NONE OR $t.type != 'incident' OR $t.incident_escalation_policy != 1
        OR $t.state != 'ready' OR $t.current_employee != NONE OR $t.dispatch_attempt != NONE
        OR (($t.lease_expires_at ?? NONE) != NONE AND $t.lease_expires_at > $nowSec)
        OR (($t.delivery_id ?? NONE) != NONE)
        OR (($t.runtime_execution ?? NONE) != NONE AND ($t.runtime_execution.state ?? '') NOT IN ['settled', 'superseded'])
        OR $t.version != $version
        OR array::len($pending) > 0
      THEN THROW 'incident-escalation:skipped'; END;
      IF $existing != NONE THEN THROW 'incident-escalation:duplicate'; END;`;
  const update = level === 1
    ? `LET $updated = UPDATE $task SET
          incident_escalation_level = math::max([incident_escalation_level ?? 0, 1]),
          incident_priority_boost = true,
          incident_escalation_at = <datetime>$at,
          incident_escalation_level1_at = <datetime>$at,
          incident_substitute = $substitute,
          incident_substitute_reason = $substituteReason
        WHERE version = $version AND state = 'ready' AND current_employee = NONE AND dispatch_attempt = NONE RETURN AFTER;`
    : `LET $updated = UPDATE $task SET
          incident_escalation_level = 2,
          incident_priority_boost = true,
          incident_red = true,
          incident_escalation_at = <datetime>$at,
          incident_escalation_level2_at = <datetime>$at,
          incident_escalation_reason = $reason
        WHERE version = $version AND state = 'ready' AND current_employee = NONE AND dispatch_attempt = NONE RETURN AFTER;`;
  const sql = `BEGIN TRANSACTION;
${guard}
      CREATE $receipt CONTENT {
        task: $task, actor: $actor, action: 'incident_escalated', level: $level, version: $version,
        evidence: $evidence, reason: $reason, substitute: $substitute, substitute_reason: $substituteReason,
        alert_source: $source, alert_key: $key, at: <datetime>$at
      };
${update}
      IF array::len($updated) != 1 THEN THROW 'incident-escalation:skipped'; END;
      COMMIT TRANSACTION;`;
  try {
    await withConflictRetry(() => db.query(sql, {
      task: task.id, taskId, receipt, receiptId: receipt, actor: ACTOR, level, version: input.version,
      evidence: input.evidence, reason, substitute, substituteReason,
      source: task.incident_source ?? null, key: task.incident_key ?? null,
      at, nowSec,
    }).retry(false));
    return 'applied';
  } catch (error) {
    if (isDuplicate(error)) return 'duplicate';
    if (isSkipped(error)) return 'skipped';
    throw error;
  }
}

async function computeStall(db: Surreal, now: number, tick: TickStallSignal, missingSubstitute?: { taskId: string; reason: string }): Promise<DispatchStallRecord> {
  let stalled = false, reason: string | undefined, detail: string | undefined;
  if (tick.failed) {
    stalled = true; reason = 'tick_failed'; detail = '派工 tick 抛错，本轮未完成';
  }
  if (!stalled) {
    const [drains] = await db.query<[Array<{ reason?: string }>]>(
      "SELECT reason FROM company_meta WHERE kind = 'runner_drain' AND drain = true;").catch(() => [[]] as [Array<{ reason?: string }>]);
    const reasons = [...new Set((drains ?? []).map(row => String(row.reason ?? '')).filter(Boolean))];
    if (reasons.length) {
      stalled = true; reason = 'update_drain';
      detail = reasons.join('、') || '更新排空';
    }
  }
  if (!stalled && tick.skipped) {
    stalled = true;
    reason = ['paused', 'budget', 'resources', 'scheduling-unavailable'].includes(tick.skipped) ? tick.skipped : 'skipped_streak';
    const rounds = tick.consecutiveSkipped && tick.consecutiveSkipped > 1 ? `连续 ${tick.consecutiveSkipped} 轮跳过：` : '';
    detail = `${rounds}${tick.skipped}`;
  }
  if (!stalled && tick.consecutiveSkipped && tick.consecutiveSkipped >= 2 && !tick.skipped) {
    stalled = true; reason = 'skipped_streak'; detail = `连续 ${tick.consecutiveSkipped} 轮跳过`;
  }
  if (!stalled && missingSubstitute) {
    stalled = true; reason = 'no_available_employee';
    detail = `任务 ${missingSubstitute.taskId}：${missingSubstitute.reason}`;
  }
  const [prev] = await db.query<[DispatchStallView | undefined]>(
    'SELECT stalled, since FROM ONLY company_meta:dispatch_stall;').catch(() => [undefined] as [DispatchStallView | undefined]);
  const prevSince = timeMs(prev?.since);
  const since = stalled ? (prev?.stalled && Number.isFinite(prevSince) ? prevSince : now) : now;
  const record: DispatchStallRecord = {
    stalled,
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
    since,
    at: now,
    ...(tick.skipped ? { skipped: tick.skipped } : {}),
    ...(tick.consecutiveSkipped !== undefined ? { consecutive: tick.consecutiveSkipped } : {}),
  };
  await withConflictRetry(() => db.query(
    `UPSERT company_meta:dispatch_stall CONTENT { kind: 'dispatch_stall', stalled: $stalled, reason: $reason,
      detail: $detail, since: <datetime>$since, at: <datetime>$at, skipped: $skipped, consecutive: $consecutive };`, {
      stalled, reason: reason ?? null, detail: detail ?? null,
      since: new Date(since).toISOString(), at: new Date(now).toISOString(),
      skipped: tick.skipped ?? null, consecutive: tick.consecutiveSkipped ?? null,
    }).retry(false)).catch(() => undefined);
  return record;
}

export async function evaluateIncidentEscalations(db: Surreal, options: EvaluateOptions = {}): Promise<EscalationOutcome> {
  const now = options.now ?? Date.now();
  const tick = options.tick ?? {};
  const [candidates] = await db.query<[CandidateRow[]]>(
    `SELECT id, title, state, version, current_employee, dispatch_attempt, lease_expires_at, delivery_id, created_at,
            incident_severity, incident_escalation_policy, incident_escalation_level, incident_priority_boost,
            incident_substitute, incident_source, incident_key, incident_occurrence, submitted_by, previous_employee,
            runtime_execution, type, executor_role, discipline
     FROM task WHERE type = 'incident' AND incident_escalation_policy = 1 AND state = 'ready' AND current_employee = NONE
     ORDER BY created_at, id;`);
  const outcome: EscalationOutcome = { evaluated: 0, level1: [], level2: [], skipped: [], stall: { stalled: false, at: now } };
  const only = options.onlyTaskIds ? new Set(options.onlyTaskIds) : undefined;
  let missingSubstitute: { taskId: string; reason: string } | undefined;
  for (const task of candidates ?? []) {
    const taskId = bareId(task.id, 'task');
    if (only && !only.has(taskId)) continue;
    const createdAt = timeMs(task.created_at);
    const rowForCheck = { ...task, created_at: createdAt };
    if (!isEscalatableIncident(rowForCheck)) continue;
    if (task.state !== 'ready' || task.current_employee !== undefined && task.current_employee !== null) continue;
    outcome.evaluated++;
    const currentLevel = Math.max(Number(task.incident_escalation_level ?? 0) || 0, 0);
    const regressed = await progressed(db, task, taskId);
    const due = dueEscalationLevels({ createdAt, now, currentLevel, regressed });
    if (!due.length) {
      // 已升级但仍无人可派：持续记录没有可用员工，直到有合格空闲员工可用或被接单。
      if (currentLevel >= 1 && !task.incident_substitute && !missingSubstitute) {
        const pick = await chooseSubstitute(db, task, now);
        if (!pick.employeeId) missingSubstitute = { taskId, reason: pick.reason ?? '无人可派' };
      }
      continue;
    }
    for (const level of due) {
      if (options.hook?.beforeWrite) await options.hook.beforeWrite({ taskId, level });
      if (level === 1) {
        const pick = await chooseSubstitute(db, task, now);
        if (!pick.employeeId && !missingSubstitute) missingSubstitute = { taskId, reason: pick.reason ?? '无人可派' };
        const evidence = levelEvidence({
          level: 1, minutes: Math.max(0, Math.round((now - createdAt) / 60_000)),
          source: task.incident_source, key: task.incident_key,
          substitute: pick.employeeId, substituteReason: pick.reason,
        });
        const result = await applyLevel(db, task, taskId, 1, {
          now, version: task.version ?? 1, evidence, substitute: pick.employeeId, substituteReason: pick.reason,
        });
        if (result === 'applied') outcome.level1.push(taskId);
        else if (result === 'skipped') outcome.skipped.push({ taskId, reason: 'level1:state-changed' });
      } else {
        const age4h = now - createdAt >= 4 * 60 * 60_000;
        const reason = !age4h && regressed ? 'regression' : 'age_4h';
        const evidence = levelEvidence({
          level: 2, minutes: Math.max(0, Math.round((now - createdAt) / 60_000)),
          source: task.incident_source, key: task.incident_key, regressed: reason === 'regression',
        });
        const result = await applyLevel(db, task, taskId, 2, {
          now, version: task.version ?? 1, evidence, reason,
        });
        if (result === 'applied') outcome.level2.push(taskId);
        else if (result === 'skipped') outcome.skipped.push({ taskId, reason: 'level2:state-changed' });
      }
    }
  }
  // 演练只动指定演练单，不覆盖生产派工停滞状态。
  outcome.stall = only ? await readDispatchStall(db) : await computeStall(db, now, tick, missingSubstitute);
  return outcome;
}

export async function readDispatchStall(db: Surreal): Promise<DispatchStallRecord> {
  const [row] = await db.query<[DispatchStallView | undefined]>('SELECT * FROM ONLY company_meta:dispatch_stall;');
  if (!row) return { stalled: false };
  const since = timeMs(row.since), at = timeMs(row.at);
  return {
    stalled: row.stalled === true,
    ...(typeof row.reason === 'string' && row.reason ? { reason: row.reason } : {}),
    ...(typeof row.detail === 'string' && row.detail ? { detail: row.detail } : {}),
    ...(Number.isFinite(since) ? { since } : {}),
    ...(Number.isFinite(at) ? { at } : {}),
    ...(typeof row.skipped === 'string' ? { skipped: row.skipped } : {}),
    ...(typeof row.consecutive === 'number' ? { consecutive: row.consecutive } : {}),
  };
}

export { recordIncidentRecovery, replayPendingIncidentRecoveries, markAlertStreamRecovered } from './incident-recovery.ts';
export type { RecoveryInput, RecoveryOutcome } from './incident-recovery.ts';

export { INCIDENT_ESCALATION_LEVEL1_MS };
