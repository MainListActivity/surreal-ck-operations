import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { reconcileOpsAlerts } from '../src/ops-alert.ts';
import {
  evaluateIncidentEscalations, readDispatchStall, recordIncidentRecovery,
} from '../src/incident-escalation.ts';
import { replayPendingIncidentRecoveries } from '../src/incident-recovery.ts';
import {
  INCIDENT_ESCALATION_DRILL_KEY, INCIDENT_ESCALATION_DRILL_TITLE,
  INCIDENT_ESCALATION_LEVEL1_MS, INCIDENT_ESCALATION_LEVEL2_MS,
  dispatchStallReasonText, formatWaitDuration, incidentEscalationBadge, isIncidentRed,
} from '../src/incident-escalation-shared.ts';
import { closeIncidentDrill, escalateIncidentDrill, openIncidentDrill, recoverIncidentDrill } from '../src/runner/incident-drill.ts';

setDefaultTimeout(120_000);
const run = process.env.RUN_SCK_WORKTREE_FORK_TESTS === '1' || process.env.RUN_SCK_INCIDENT_ESCALATION_TESTS === '1' ? test : test.skip;
const PASSWORD = 'incident-escalation-fixture-only';
const NS = 'incident_escalation_fixture';
const DATABASE = 'control_plane';

let server: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;
let company: CompanyDatabase;

const ms = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  if (value && typeof value === 'object' && 'toDate' in value) return (value as { toDate(): Date }).toDate().getTime();
  return NaN;
};

beforeAll(async () => {
  if (!(process.env.RUN_SCK_WORKTREE_FORK_TESTS === '1' || process.env.RUN_SCK_INCIDENT_ESCALATION_TESTS === '1')) return;
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  port = listener.port!;
  listener.stop(true);
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', PASSWORD,
    '--log', 'error', 'memory'], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 200; n++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* starting */ }
    await Bun.sleep(25);
  }
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: PASSWORD, namespace: NS, database: DATABASE });
  await company.connect();
  await company.bootstrap();
});

afterAll(async () => {
  if (company) await company.close();
  server?.kill();
  await server?.exited;
});

let seq = 0;
const uniqueKey = (label: string) => `fixture:${label}:${++seq}`;

async function reportAlert(input: { source?: string; key: string; severity?: string; title?: string; at: string }) {
  await company.db.query(`CREATE ops_alert CONTENT { source: $source, key: $key, severity: $severity, title: $title,
    detail: {}, occurred_at: <datetime>$at, received_at: time::now(), count: 1 };`, {
    source: input.source ?? 'surreal-ck-server', key: input.key, severity: input.severity ?? 'critical',
    title: input.title ?? '服务连续失败', at: input.at,
  });
  await reconcileOpsAlerts(company.db);
}

async function incidentTask(key: string, source = 'surreal-ck-server') {
  const [rows] = await company.db.query<[Array<Record<string, any>>]>(
    "SELECT * FROM task WHERE type = 'incident' AND incident_source = $source AND incident_key = $key ORDER BY created_at DESC LIMIT 1;",
    { source, key });
  return rows?.[0];
}

async function escalationsOf(taskId: string) {
  const [rows] = await company.db.query<[Array<Record<string, any>>]>(
    "SELECT * FROM audit WHERE task = $task AND action IN ['incident_escalated', 'incident_recovered'] ORDER BY at, id;",
    { task: new RecordId('task', taskId) });
  return rows ?? [];
}

async function taskRow(taskId: string) {
  const [raw] = await company.db.query<[Record<string, any> | Array<Record<string, any>>]>('SELECT * FROM ONLY $task;', { task: new RecordId('task', taskId) });
  return (Array.isArray(raw) ? raw[0] : raw) as Record<string, any>;
}

async function seedSubstitute(id: string, role = 'engineering', extra: Record<string, unknown> = {}) {
  const defId = new RecordId('employee_def', id);
  const empId = new RecordId('employee', id);
  await company.db.query(`UPSERT $defId CONTENT { role: $role, provider: 'codex', model: 'fixture', enabled: true,
    max_instances: 2, priority: 10, weight: 10, error_streak: 0 };`, { defId, role });
  await company.db.query(`UPSERT $empId CONTENT { role: $role, def: $defId, provider: 'codex', model: 'fixture',
    paseo_agent_id: $agent, runtime_state: 'idle', runtime_at: $at, retired: false, revoked: false, active_task: NONE };`, {
    empId, defId, role, agent: `agent-${id}`, at: Date.now(), ...extra,
  });
}

async function clearPool() {
  await company.db.query('DELETE employee; DELETE employee_def;');
}

async function resetState() {
  await company.db.query(`UPDATE task SET state = 'void' WHERE type = 'incident' AND dispatch_attempt = NONE AND state != 'void';
    DELETE employee; DELETE employee_def; DELETE ops_alert;
    UPSERT company_meta:dispatch_stall CONTENT { stalled: false, at: time::now() };
    UPSERT $drain CONTENT { kind: 'runner_drain', node: 'fixture', runner: 'native:fixture', drain: false, reason: 'none', at: time::now() };`,
    { drain: new RecordId('company_meta', 'drain:fixture') });
}

async function seedRawTask(id: string, extra: Record<string, unknown>) {
  const at = new Date(Date.now() - 5 * 3_600_000).toISOString();
  const content: Record<string, unknown> = { type: 'incident', kind: 'task', title: '[P0] 原始故障', context: 'x', requirement: 'x',
    acceptance_text: 'x', state: 'ready', version: 1, fence: 0, executor_role: 'engineering', reviewer_role: 'qa',
    incident_escalation_policy: 1, incident_severity: 'critical', incident_source: 'fixture', incident_key: id,
    incident_occurrence: at, created_at: at, ...extra };
  for (const key of Object.keys(content)) if (content[key] === undefined) delete content[key];
  await company.db.query('CREATE $id CONTENT $content;', { id: new RecordId('task', id), content });
  return id;
}

run('30 分钟与 4 小时边界：同一单号两级各升一次，重复告警不重置计时', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('boundary');
  const t0 = new Date(Date.now() - 60_000).toISOString();
  await reportAlert({ key, at: t0 });
  const task = await incidentTask(key);
  expect(task).toMatchObject({ title: '[P0] 服务连续失败', state: 'ready', incident_escalation_policy: 1 });
  const createdAt = ms(task.created_at);

  // 29:59 不升级
  let result = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS - 1, tick: {} });
  expect(result.level1).toEqual([]);
  expect((await taskRow(task.id.id)).incident_escalation_level).toBeUndefined();

  // 30:00 升级第一级；重复告警不重置计时
  await reportAlert({ key, at: new Date(Date.now() + 1000).toISOString() });
  const merged = await taskRow(task.id.id);
  expect(ms(merged.created_at)).toBe(createdAt);
  result = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS, tick: {} });
  expect(result.level1).toContain(task.id.id);
  let row = await taskRow(task.id.id);
  expect(row.incident_escalation_level).toBe(1);
  expect(row.incident_priority_boost).toBe(true);
  expect(isIncidentRed(row)).toBe(false);
  expect(incidentEscalationBadge(row)).toMatchObject({ tone: 'warn' });

  // 重复评估不重复写入
  const again = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS + 60_000, tick: {} });
  expect(again.level1).toEqual([]);
  expect((await escalationsOf(task.id.id)).filter(e => e.action === 'incident_escalated' && e.level === 1)).toHaveLength(1);

  // 3:59:59 不升第二级
  result = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS - 1, tick: {} });
  expect(result.level2).toEqual([]);
  expect(isIncidentRed(await taskRow(task.id.id))).toBe(false);

  // 4:00:00 升第二级并标红
  result = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS, tick: {} });
  expect(result.level2).toContain(task.id.id);
  row = await taskRow(task.id.id);
  expect(row.incident_escalation_level).toBe(2);
  expect(row.incident_red).toBe(true);
  expect(isIncidentRed(row)).toBe(true);
  expect(incidentEscalationBadge(row)).toEqual({ text: 'P0 标红 · 已升级至第二级', tone: 'red' });
  await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 60_000, tick: {} });
  const audit = await escalationsOf(task.id.id);
  expect(audit.filter(e => e.action === 'incident_escalated' && e.level === 2)).toHaveLength(1);
  expect(audit.filter(e => e.action === 'incident_escalated')).toHaveLength(2);
});

run('无人可派：只提优先级并留记录；有替补时选空闲且符合岗位的另一位', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('substitute');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  const createdAt = ms(task.created_at);
  const first = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS, tick: {} });
  expect(first.level1).toContain(task.id.id);
  let row = await taskRow(task.id.id);
  expect(row.incident_priority_boost).toBe(true);
  expect(row.incident_substitute).toBeFalsy();
  expect(row.incident_substitute_reason).toBeTruthy();
  expect(incidentEscalationBadge(row)).toEqual({ text: 'P0 已升级（优先，缺替补）', tone: 'warn' });
  const stall = await readDispatchStall(company.db);
  expect(stall).toMatchObject({ stalled: true, reason: 'no_available_employee' });
  expect(dispatchStallReasonText(stall.reason, stall.detail)).toContain('没有可用员工');

  // 有两位空闲候选，其中一位是上一手：另选另一位
  await clearPool();
  await seedSubstitute('esc-old');
  await seedSubstitute('esc-new');
  const key2 = uniqueKey('substitute-ok');
  await reportAlert({ key: key2, at: new Date(Date.now() - 60_000).toISOString() });
  const task2 = await incidentTask(key2);
  const second = await evaluateIncidentEscalations(company.db, { now: ms(task2.created_at) + INCIDENT_ESCALATION_LEVEL1_MS, tick: {} });
  expect(second.level1).toContain(task2.id.id);
  row = await taskRow(task2.id.id);
  expect(row.incident_substitute).toBe('esc-new');
  expect(incidentEscalationBadge(row)).toEqual({ text: 'P0 已升级（替补 esc-new）', tone: 'warn' });
  const { Workforce } = await import('../src/workforce.ts');
  const wf = new Workforce(company);
  const supervised = (await wf.tasks()).find(t => t.id === task2.id.id);
  expect(supervised?.incidentSubstitute).toBe('esc-new');
  expect(supervised?.incidentEscalationLevel).toBe(1);
  const facts = await wf.schedulingFacts([task2.id.id]);
  expect(facts.get(task2.id.id)?.escalated).toBe(true);
});

run('接单与升级并发：写入前重查状态、版本、租约与在途派工，处理中的单不动', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('race-claim');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  const createdAt = ms(task.created_at);
  const result = await evaluateIncidentEscalations(company.db, {
    now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS, tick: {},
    hook: { beforeWrite: async () => {
      await company.db.query("UPDATE $task SET state = 'doing', current_employee = 'worker-1', delivery_id = 'delivery-1', version += 1, lease_expires_at = time::unix(time::now()) + 600;", { task: task.id });
    } },
  });
  expect(result.level1).toEqual([]);
  expect(result.skipped.some(s => s.taskId === task.id.id)).toBe(true);
  const row = await taskRow(task.id.id);
  expect(row).toMatchObject({ state: 'doing', current_employee: 'worker-1' });
  expect(row.incident_escalation_level).toBeUndefined();
  expect(row.incident_priority_boost).toBeUndefined();
  expect(row.incident_red).toBeUndefined();
  expect(await escalationsOf(task.id.id)).toEqual([]);

  // 在途派工（dispatch_attempt 未结）与待复核/已关闭/处理中均不动
  const states = [
    { state: 'doing', current_employee: 'worker-2', lease_expires_at: Math.floor(Date.now() / 1000) + 600 },
    { state: 'review', current_employee: 'reviewer-1' },
    { state: 'done' }, { state: 'void' },
    { state: 'ready', runtime_execution: { state: 'running' } },
    { state: 'ready', delivery_id: 'uncertain-delivery' },
  ];
  const ids: string[] = [];
  for (const [i, extra] of states.entries()) {
    const id = await seedRawTask(`untouched-${i}-${seq}`, extra);
    ids.push(id);
  }
  const pendingId = `pending-${seq}`;
  const pendingTask = await seedRawTask(pendingId, {});
  await company.db.query(`CREATE $attempt CONTENT { task: $taskId, employee: 'worker-x', kind: 'send', state: 'pending', created_at: time::now() };`, {
    attempt: new RecordId('dispatch_attempt', pendingId), taskId: pendingId });
  await company.db.query('UPDATE $task SET dispatch_attempt = $attempt;', { task: new RecordId('task', pendingTask), attempt: new RecordId('dispatch_attempt', pendingId) });
  ids.push(pendingTask);
  const outcome = await evaluateIncidentEscalations(company.db, { now: Date.now() + 1000, tick: {} });
  for (const id of ids) {
    expect(outcome.level1).not.toContain(id);
    expect(outcome.level2).not.toContain(id);
    expect(await escalationsOf(id)).toEqual([]);
    const row = await taskRow(id);
    expect(row.incident_escalation_level).toBeUndefined();
  }
  expect((await taskRow(pendingTask)).state).toBe('ready');
});

run('两个执行端同时运行只升级一次', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('concurrent');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  const createdAt = ms(task.created_at);
  const [a, b] = await Promise.all([
    evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS + 1, tick: {} }),
    evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS + 1, tick: {} }),
  ]);
  expect([...a.level1, ...b.level1]).toEqual([task.id.id]);
  const audits = await escalationsOf(task.id.id);
  expect(audits.filter(e => e.action === 'incident_escalated' && e.level === 1)).toHaveLength(1);
  expect((await taskRow(task.id.id)).incident_escalation_level).toBe(1);

  const [c, d] = await Promise.all([
    evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 1, tick: {} }),
    evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 1, tick: {} }),
  ]);
  expect([...c.level2, ...d.level2]).toEqual([task.id.id]);
  expect((await escalationsOf(task.id.id)).filter(e => e.action === 'incident_escalated' && e.level === 2)).toHaveLength(1);
});

run('有进展后又回到等待：直接升级到第二级并标红', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('regressed');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  const createdAt = ms(task.created_at);
  await company.db.query("UPDATE $task SET state = 'doing', current_employee = 'worker-a', version += 1;", { task: task.id });
  await company.db.query("CREATE audit CONTENT { task: $task, actor: 'employee:worker-a', action: 'claim', version: 2, at: time::now() };", { task: task.id });
  await company.db.query("UPDATE $task SET state = 'ready', current_employee = NONE, delivery_id = NONE, version += 1;", { task: task.id });
  const result = await evaluateIncidentEscalations(company.db, { now: createdAt + 2 * 60_000, tick: {} });
  expect(result.level2).toContain(task.id.id);
  const row = await taskRow(task.id.id);
  expect(row.incident_escalation_level).toBe(2);
  expect(row.incident_red).toBe(true);
  expect((await escalationsOf(task.id.id)).filter(e => e.action === 'incident_escalated' && e.level === 2)).toHaveLength(1);
});

run('只处理上线后新建的严重故障单：旧行与非严重告警不动', async () => {
  await resetState();
  await clearPool();
  const legacy = await seedRawTask(`legacy-${seq}`, { incident_escalation_policy: undefined, created_at: new Date(Date.now() - 6 * 3_600_000).toISOString(), incident_occurrence: new Date(Date.now() - 6 * 3_600_000).toISOString() });
  const key = uniqueKey('warning');
  await reportAlert({ key, severity: 'warning', title: '一般告警', at: new Date(Date.now() - 6 * 3_600_000).toISOString() });
  const warning = await incidentTask(key);
  const result = await evaluateIncidentEscalations(company.db, { now: Date.now() + 1000, tick: {} });
  expect(result.level1).toEqual([]);
  expect(result.level2).toEqual([]);
  expect((await taskRow(legacy)).incident_escalation_level).toBeUndefined();
  expect((await taskRow(warning.id.id)).incident_escalation_level).toBeUndefined();
  expect(await escalationsOf(warning.id.id)).toEqual([]);
});

run('恢复通知按来源、告警键和本次故障关联并去重：只追加到原单，不关闭、不另建已恢复单', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('recovery');
  const at0 = new Date(Date.now() - 120_000).toISOString();
  const pending = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at0, at: Date.now() });
  expect(pending.status).toBe('pending');
  expect((await company.db.query<[unknown[]]>("SELECT id FROM task WHERE type = 'incident' AND incident_key = $key;", { key }))[0]).toEqual([]);

  await reportAlert({ key, at: at0 });
  const task = await incidentTask(key);
  await company.db.query("UPDATE $task SET state = 'void';", { task: task.id });
  const recovered = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at0, at: Date.now() });
  expect(recovered).toMatchObject({ status: 'recorded', taskId: task.id.id });
  const duplicate = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at0, at: Date.now() + 1000 });
  expect(duplicate.status).toBe('duplicate');
  let audits = await escalationsOf(task.id.id);
  expect(audits.filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  expect((await taskRow(task.id.id)).state).toBe('void');

  // 新一次故障另建新单；旧故障的乱序恢复仍只追加到旧单，不碰新单，也不新建「已恢复」单
  const at2 = new Date(Date.now() + 1000).toISOString();
  await reportAlert({ key, at: at2 });
  const second = await incidentTask(key);
  expect(second.id.id).not.toBe(task.id.id);
  const oldRecovery = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at0, at: Date.now() + 2000 });
  expect(oldRecovery).toMatchObject({ status: 'duplicate', taskId: task.id.id });
  const newRecovery = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at2, at: Date.now() + 3000 });
  expect(newRecovery).toMatchObject({ status: 'recorded', taskId: second.id.id });
  expect((await escalationsOf(task.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  expect((await escalationsOf(second.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  const [incidents] = await company.db.query<[Array<{ title: string; state: string }>]>("SELECT title, state FROM task WHERE type = 'incident' AND incident_key = $key ORDER BY created_at;", { key });
  expect(incidents).toHaveLength(2);
  expect(incidents.every(i => !i.title.includes('恢复'))).toBe(true);
  expect(second.state).toBe('ready');
});

run('同一告警键第二次故障合并进同一张单：恢复通知回到这张单，不丢也不重建', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('merge-recovery');
  const at0 = new Date(Date.now() - 120_000).toISOString();
  await reportAlert({ key, at: at0 });
  const first = await incidentTask(key);
  // 同一告警键的第二次故障：故障单还开着，合并进同一张单，不重置建单时间。
  const at2 = new Date(Date.now() - 60_000).toISOString();
  await reportAlert({ key, at: at2 });
  const merged = await incidentTask(key);
  expect(merged.id.id).toBe(first.id.id);

  const recovered = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at2, at: Date.now() });
  expect(recovered).toMatchObject({ status: 'recorded', taskId: first.id.id });
  expect((await escalationsOf(first.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  expect((await taskRow(first.id.id)).state).toBe('ready');
  const [incidents] = await company.db.query<[Array<{ id: string }>]>(
    "SELECT id FROM task WHERE type = 'incident' AND incident_source = 'surreal-ck-server' AND incident_key = $key;", { key });
  expect(incidents).toHaveLength(1);
});

run('恢复类投递只追加到原单：不再新建「已恢复」故障单', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('recovery-delivery');
  const at0 = new Date(Date.now() - 120_000).toISOString();
  await reportAlert({ key, at: at0 });
  const original = await incidentTask(key);

  // 外部探测的恢复通知：键形如 <原键>:recovery:<标记>。
  await reportAlert({ key: `${key}:recovery:20260101000000`, severity: 'warning', title: '探测已恢复',
    at: new Date(Date.now() - 30_000).toISOString() });

  const [incidents] = await company.db.query<[Array<{ id: string; title: string }>]>(
    "SELECT id, title FROM task WHERE type = 'incident' AND incident_source = 'surreal-ck-server' AND incident_key = $key;", { key });
  expect(incidents).toHaveLength(1);
  expect(incidents[0].title.includes('已恢复')).toBe(false);
  const [allTasks] = await company.db.query<[Array<{ incident_key?: string }>]>(
    "SELECT incident_key FROM task WHERE type = 'incident' AND incident_source = 'surreal-ck-server';");
  expect(allTasks.filter(row => String(row.incident_key ?? '').startsWith(`${key}:recovery:`))).toEqual([]);
  expect((await escalationsOf(original.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  expect((await taskRow(original.id.id)).incident_recovered_at).toBeTruthy();
  // 同一告警键的聚合行标记为已恢复；恢复投递本身不再单独建单。
  const [aggregate] = await company.db.query<[{ severity: string; task?: unknown } | null]>(
    'SELECT severity, task FROM ONLY $aggregate;', { aggregate: new RecordId('ops_alert', ['surreal-ck-server', key]) });
  expect(aggregate?.severity).toBe('info');
  const [alertRows] = await company.db.query<[Array<{ key?: string }>]>(
    "SELECT key FROM ops_alert WHERE source = 'surreal-ck-server';");
  expect(alertRows.filter(row => String(row.key ?? '').startsWith(`${key}:recovery:`))).toEqual([]);
});

run('找不到原单时不丢恢复事实：留下可重放待办，原单建出后补记', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('pending-recovery');
  const at0 = new Date(Date.now() - 120_000).toISOString();
  const pending = await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: at0, at: Date.now() });
  expect(pending.status).toBe('pending');
  const [todos] = await company.db.query<[Array<{ id: string; key: string }>]>(
    "SELECT id, key FROM company_meta WHERE kind = 'incident_recovery_pending' AND key = $key;", { key });
  expect(todos).toHaveLength(1);

  // 原单建出后重放：恢复事实补记到原单，待办清掉。
  await reportAlert({ key, at: at0 });
  const task = await incidentTask(key);
  const replay = await replayPendingIncidentRecoveries(company.db);
  expect(replay.applied).toBeGreaterThan(0);
  expect((await taskRow(task.id.id)).incident_recovered_at).toBeTruthy();
  expect((await escalationsOf(task.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  const [left] = await company.db.query<[Array<{ id: string }>]>(
    "SELECT id FROM company_meta WHERE kind = 'incident_recovery_pending' AND key = $key;", { key });
  expect(left).toEqual([]);
});

run('派工停滞时升级与标红照常生效，老板端可读停滞原因和已停时长', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('stalled');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  const createdAt = ms(task.created_at);
  // 连续 skipped + 更新排空
  await company.db.query("UPSERT $drain CONTENT { kind: 'runner_drain', node: 'fixture', runner: 'native:fixture', drain: true, reason: 'prepared_update', at: time::now() };", { drain: new RecordId('company_meta', 'drain:fixture') });
  const first = await evaluateIncidentEscalations(company.db, {
    now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS, tick: { skipped: 'resources', consecutiveSkipped: 3 },
  });
  expect(first.level1).toContain(task.id.id);
  let stall = await readDispatchStall(company.db);
  expect(stall).toMatchObject({ stalled: true, reason: 'update_drain' });
  expect(stall.detail).toContain('prepared_update');
  expect(dispatchStallReasonText(stall.reason, stall.detail)).toContain('更新排空');
  const since = stall.since!;
  expect(since).toBe(createdAt + INCIDENT_ESCALATION_LEVEL1_MS);

  // 4 小时后在 tick 失败下仍标红，停滞起始时间不重置
  const second = await evaluateIncidentEscalations(company.db, {
    now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS, tick: { failed: true },
  });
  expect(second.level2).toContain(task.id.id);
  expect(isIncidentRed(await taskRow(task.id.id))).toBe(true);
  stall = await readDispatchStall(company.db);
  expect(stall).toMatchObject({ stalled: true, reason: 'tick_failed' });
  expect(stall.since).toBe(since);
  expect(formatWaitDuration(createdAt + INCIDENT_ESCALATION_LEVEL2_MS - since)).toBe('3 小时 30 分钟');

  // tick 恢复正常且不再缺人后清除停滞
  await clearPool();
  await seedSubstitute('esc-recovered');
  await company.db.query("UPDATE $drain SET drain = false;", { drain: new RecordId('company_meta', 'drain:fixture') });
  const healthy = await evaluateIncidentEscalations(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 60_000, tick: {} });
  expect(healthy.stall.stalled).toBe(false);
  expect((await readDispatchStall(company.db)).stalled).toBe(false);
});

run('演练：固定键 + 演练标题走完整两级升级、老板端标红、只记一次恢复，只关闭演练单', async () => {
  await resetState();
  await clearPool();
  const otherKey = uniqueKey('bystander');
  await reportAlert({ key: otherKey, severity: 'warning', title: '旁观告警', at: new Date(Date.now() - 60_000).toISOString() });
  const bystander = await incidentTask(otherKey);

  const opened = await openIncidentDrill(company.db, { now: Date.now() });
  expect(opened.key).toBe(INCIDENT_ESCALATION_DRILL_KEY);
  const drill = await incidentTask(INCIDENT_ESCALATION_DRILL_KEY);
  expect(drill.title).toBe(INCIDENT_ESCALATION_DRILL_TITLE);
  expect(drill.title).toContain('演练');
  expect(opened.taskId).toBe(drill.id.id);
  const createdAt = ms(drill.created_at);

  await escalateIncidentDrill(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS });
  await escalateIncidentDrill(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 60_000 });
  const row = await taskRow(drill.id.id);
  expect(row).toMatchObject({ incident_escalation_level: 2, incident_red: true });
  expect(isIncidentRed(row)).toBe(true);
  expect((await escalationsOf(drill.id.id)).filter(e => e.action === 'incident_escalated')).toHaveLength(2);

  const r1 = await recoverIncidentDrill(company.db, { now: Date.now() });
  const r2 = await recoverIncidentDrill(company.db, { now: Date.now() + 1000 });
  expect(r1.status).toBe('recorded');
  expect(r2.status).toBe('duplicate');
  expect((await escalationsOf(drill.id.id)).filter(e => e.action === 'incident_recovered')).toHaveLength(1);
  expect((await taskRow(drill.id.id)).state).toBe('ready');

  const closed = await closeIncidentDrill(company.db, { now: Date.now() + 2000 });
  expect(closed.taskId).toBe(drill.id.id);
  expect((await taskRow(drill.id.id)).state).toBe('void');
  expect((await taskRow(bystander.id.id)).state).toBe('ready');
  expect((await escalationsOf(bystander.id.id))).toEqual([]);
  await expect(closeIncidentDrill(company.db, { now: Date.now() + 3000, taskId: bystander.id.id } as never)).rejects.toThrow();
});

run('演练只评估演练单：注入时钟不提前升级真实严重单，也不改写派工停滞状态', async () => {
  await resetState();
  await clearPool();
  const realId = await seedRawTask('fixture-real-p0', { incident_key: uniqueKey('real-p0') });
  const stallSince = new Date(Date.now() - 2 * 3_600_000).toISOString();
  await company.db.query(`UPSERT company_meta:dispatch_stall CONTENT { stalled: true, reason: 'update_drain',
    detail: 'fixture', since: <datetime>$since, at: time::now() };`, { since: stallSince });
  const beforeStall = await readDispatchStall(company.db);

  await openIncidentDrill(company.db, { now: Date.now() });
  const drill = await incidentTask(INCIDENT_ESCALATION_DRILL_KEY);
  const createdAt = ms(drill.created_at);
  const outcome = await escalateIncidentDrill(company.db, { now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS + 60_000 });
  expect(outcome.taskId).toBe(drill.id.id);
  expect(outcome.evaluated).toBe(1);
  expect(outcome.level2).toContain(drill.id.id);
  expect(outcome.level1).not.toContain(realId);
  expect(isIncidentRed(await taskRow(drill.id.id))).toBe(true);

  const realRow = await taskRow(realId);
  expect(realRow.incident_escalation_level).toBeUndefined();
  expect(realRow.incident_red).toBeUndefined();
  expect(await escalationsOf(realId)).toEqual([]);
  expect(await readDispatchStall(company.db)).toEqual(beforeStall);
});

run('无任何外发：升级与恢复不调用网络、不写外发消息、不改全局暂停或阈值', async () => {
  await resetState();
  await clearPool();
  const key = uniqueKey('no-outbound');
  await reportAlert({ key, at: new Date(Date.now() - 60_000).toISOString() });
  const task = await incidentTask(key);
  await company.db.query("UPSERT company_meta:config CONTENT { paused: false, quota_floor_pct: 35, quota_weekly_floor_pct: 5 };");
  const beforeConfig = (await company.db.query<[unknown[]]>('SELECT * FROM ONLY company_meta:config;'))[0];
  const beforeMessages = (await company.db.query<[unknown[]]>('SELECT * FROM outbound_message;'))[0];
  const beforeJobs = (await company.db.query<[unknown[]]>('SELECT * FROM ops_job;'))[0];
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('outbound forbidden'); }) as unknown as typeof fetch;
  try {
    await evaluateIncidentEscalations(company.db, { now: ms(task.created_at) + INCIDENT_ESCALATION_LEVEL2_MS, tick: {} });
    await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: ms(task.created_at), at: Date.now() });
    await recordIncidentRecovery(company.db, { source: 'surreal-ck-server', key, occurrence: ms(task.created_at), at: Date.now() + 1000 });
  } finally { globalThis.fetch = originalFetch; }
  expect(calls).toBe(0);
  expect((await company.db.query<[unknown[]]>('SELECT * FROM ONLY company_meta:config;'))[0]).toEqual(beforeConfig);
  expect((await company.db.query<[unknown[]]>('SELECT * FROM outbound_message;'))[0]).toEqual(beforeMessages);
  expect((await company.db.query<[unknown[]]>('SELECT * FROM ops_job;'))[0]).toEqual(beforeJobs);
});
