/**
 * 生产演练：用固定键、标题注明「演练」的严重告警验证两级升级、老板端标红与只记一次恢复。
 * 只操作固定键对应的演练单；可用注入时钟证明 30 分钟 / 4 小时时长。
 */
import type { Surreal } from 'surrealdb';
import { reconcileOpsAlerts } from '../ops-alert.ts';
import { evaluateIncidentEscalations, recordIncidentRecovery, type EscalationOutcome, type RecoveryOutcome, type TickStallSignal } from '../incident-escalation.ts';
import {
  INCIDENT_ESCALATION_DRILL_ALERT_TITLE, INCIDENT_ESCALATION_DRILL_KEY, INCIDENT_ESCALATION_DRILL_TITLE,
} from '../incident-escalation-shared.ts';

export const INCIDENT_DRILL_SOURCE = 'surreal-ck-server';

interface DrillTaskRow {
  id: { id?: unknown };
  title?: string;
  state?: string;
  incident_source?: string;
  incident_key?: string;
  incident_occurrence?: unknown;
}

const taskIdOf = (row: DrillTaskRow): string => {
  const inner = row.id?.id;
  return typeof inner === 'string' ? inner.replace(/^⟨|⟩$/g, '') : String(inner ?? '').replace(/^⟨|⟩$/g, '');
};

async function drillTask(db: Surreal, preferOpen = true): Promise<DrillTaskRow | undefined> {
  const [rows] = await db.query<[DrillTaskRow[]]>(
    `SELECT id, title, state, incident_source, incident_key, incident_occurrence FROM task
      WHERE type = 'incident' AND incident_source = $source AND incident_key = $key
      ${preferOpen ? "AND state NOT IN ['done', 'void']" : ''} ORDER BY created_at DESC LIMIT 1;`,
    { source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY });
  return rows?.[0];
}

export interface DrillOpened { taskId: string; source: string; key: string; title: string; occurrence: string }

export async function openIncidentDrill(db: Surreal, options: { now?: number } = {}): Promise<DrillOpened> {
  const now = options.now ?? Date.now();
  const existing = await drillTask(db);
  const at = new Date(now).toISOString();
  await db.query(`CREATE ops_alert CONTENT {
    source: $source, key: $key, severity: 'critical', title: $title, detail: {},
    occurred_at: <datetime>$at, received_at: time::now(), count: 1
  };`, { source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY, title: INCIDENT_ESCALATION_DRILL_ALERT_TITLE, at });
  await reconcileOpsAlerts(db);
  const task = existing ?? await drillTask(db);
  if (!task) throw new Error('incident-drill: task not created');
  return {
    taskId: taskIdOf(task), source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY,
    title: String(task.title ?? INCIDENT_ESCALATION_DRILL_TITLE),
    occurrence: task.incident_occurrence === undefined || task.incident_occurrence === null
      ? at : (task.incident_occurrence instanceof Date ? task.incident_occurrence.toISOString()
        : typeof task.incident_occurrence === 'object' && 'toDate' in task.incident_occurrence
          ? (task.incident_occurrence as { toDate(): Date }).toDate().toISOString()
          : String(task.incident_occurrence)),
  };
}

export async function escalateIncidentDrill(db: Surreal, options: { now: number; tick?: TickStallSignal }): Promise<EscalationOutcome & { taskId?: string }> {
  const task = await drillTask(db);
  const outcome = await evaluateIncidentEscalations(db, { now: options.now, tick: options.tick ?? {} });
  return { ...outcome, ...(task ? { taskId: taskIdOf(task) } : {}) };
}

export async function recoverIncidentDrill(db: Surreal, options: { now?: number } = {}): Promise<RecoveryOutcome> {
  const task = await drillTask(db, false);
  if (!task) return { status: 'pending' };
  return recordIncidentRecovery(db, {
    source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY,
    occurrence: task.incident_occurrence as string | number | Date, at: options.now ?? Date.now(),
  });
}

export async function closeIncidentDrill(db: Surreal, options: { now?: number; taskId?: string } = {}): Promise<{ taskId: string; closed: boolean }> {
  const task = await drillTask(db);
  if (!task) throw new Error('incident-drill: no open drill task');
  const taskId = taskIdOf(task);
  if (options.taskId !== undefined && options.taskId !== taskId) {
    throw new Error('incident-drill: only the drill ticket may be closed');
  }
  const at = new Date(options.now ?? Date.now()).toISOString();
  const [rows] = await db.query<[Array<{ id: unknown }>]>(
    `UPDATE $task SET state = 'void', closed_by = 'system:incident-drill'
      WHERE id = $task AND type = 'incident' AND incident_source = $source AND incident_key = $key
        AND title = $title AND state NOT IN ['done', 'void'] RETURN AFTER;`,
    { task: task.id, source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY, title: INCIDENT_ESCALATION_DRILL_TITLE });
  if (rows?.length) {
    await db.query(`CREATE audit CONTENT { task: $task, actor: 'system:incident-drill', action: 'incident_drill_closed',
      evidence: '演练结束：只关闭演练单', at: <datetime>$at };`, { task: task.id, at });
  }
  return { taskId, closed: Boolean(rows?.length) };
}

export async function incidentDrillStatus(db: Surreal) {
  const [tasks] = await db.query<[Array<Record<string, unknown>>]>(
    `SELECT id, title, state, incident_escalation_level, incident_red, incident_priority_boost, incident_substitute,
            incident_escalation_level1_at, incident_escalation_level2_at, incident_recovered_at
       FROM task WHERE type = 'incident' AND incident_source = $source AND incident_key = $key
       ORDER BY created_at DESC LIMIT 5;`,
    { source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY });
  const [audits] = await db.query<[Array<Record<string, unknown>>]>(
    `SELECT task, action, level, evidence, at FROM audit WHERE action IN ['incident_escalated', 'incident_recovered', 'incident_drill_closed']
       AND (alert_source = $source AND alert_key = $key OR task IN $tasks) ORDER BY at;`,
    { source: INCIDENT_DRILL_SOURCE, key: INCIDENT_ESCALATION_DRILL_KEY,
      tasks: (tasks ?? []).map(task => task.id) });
  return { tasks: tasks ?? [], audits: audits ?? [] };
}

export async function runIncidentDrillCli(args: string[], company: { db: Surreal; close(): Promise<void> }, now = Date.now()) {
  const [action, stamp] = args;
  const clock = stamp ? Date.parse(stamp) : now;
  if (!Number.isFinite(clock)) throw new Error('incident-drill: invalid --at timestamp');
  let result: unknown;
  if (action === 'open') result = await openIncidentDrill(company.db, { now: clock });
  else if (action === 'level1' || action === 'level2') result = await escalateIncidentDrill(company.db, { now: clock });
  else if (action === 'recover') result = await recoverIncidentDrill(company.db, { now: clock });
  else if (action === 'close') result = await closeIncidentDrill(company.db, { now: clock });
  else if (action === 'status') result = await incidentDrillStatus(company.db);
  else throw new Error('usage: incident-drill <open|level1|level2|recover|close|status> [ISO time]');
  return result;
}

if (import.meta.main) {
  const { loadDatabaseConfig } = await import('../config.ts');
  const { CompanyDatabase } = await import('../database.ts');
  const config = loadDatabaseConfig();
  const company = new CompanyDatabase(config, { role: 'runner' });
  try {
    await company.connect();
    const result = await runIncidentDrillCli(process.argv.slice(2), company);
    console.log(JSON.stringify(result));
  } finally {
    await company.close();
  }
}
