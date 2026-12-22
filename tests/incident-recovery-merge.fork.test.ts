import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { reconcileOpsAlerts } from '../src/ops-alert.ts';
import { publishRunnerAlert, runnerAlertKey } from '../src/runner/health-alert.ts';

// Same key, second fault, ticket still open: the recovery must land on the very same
// incident ticket (two recovery records, one ticket, ticket not closed).
//
// This file only uses modules that exist before the incident-escalation feature, so the
// same case can be run against the pre-feature baseline and against the current tree:
// both must pass. A regression that drops the second recovery fails on both.
setDefaultTimeout(120_000);
const run = process.env.RUN_SCK_WORKTREE_FORK_TESTS === '1' || process.env.RUN_SCK_INCIDENT_ESCALATION_TESTS === '1' ? test : test.skip;
const PASSWORD = 'incident-recovery-merge-fixture-only';
const NS = 'incident_recovery_merge_fixture';
const DATABASE = 'control_plane';

let server: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;
let company: CompanyDatabase;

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

const NODE_ID = 'fixture:runner-alert-recovery-merge';

async function incidentTickets(): Promise<Array<{ id: string; state?: string; title?: string }>> {
  const [rows] = await company.db.query<[Array<{ id: RecordId; state?: string; title?: string }>]>(
    "SELECT id, state, title FROM task WHERE type = 'incident' ORDER BY created_at;");
  return (rows ?? []).map(row => ({ id: String((row.id as RecordId).id), state: row.state, title: row.title }));
}

async function recoveryAudits(taskId: string): Promise<Array<{ at?: unknown }>> {
  const [rows] = await company.db.query<[Array<{ at?: unknown }>]>(
    "SELECT at FROM audit WHERE task = $task AND action = 'incident_recovered' ORDER BY at;",
    { task: new RecordId('task', taskId) });
  return rows ?? [];
}

run('同一告警键第二次故障、故障单仍开着：两次恢复都追加到同一张单', async () => {
  const t1 = Date.parse('2026-12-21T00:00:00Z');
  const t2 = t1 + 60_000;
  const event = { nodeId: NODE_ID, phase: 'tick', category: 'synthetic' } as const;

  await publishRunnerAlert(company.db, { ...event, openedAt: t1 });
  await reconcileOpsAlerts(company.db);
  const tickets = await incidentTickets();
  expect(tickets).toHaveLength(1);
  const ticket = tickets[0];

  await publishRunnerAlert(company.db, { ...event, openedAt: t1, recoveredAt: t1 + 1000 });
  expect(await recoveryAudits(ticket.id)).toHaveLength(1);

  // 第二次故障：同一个告警键，故障单仍然开着 ⇒ 合并进同一张单。
  await publishRunnerAlert(company.db, { ...event, openedAt: t2 });
  await reconcileOpsAlerts(company.db);
  expect(await incidentTickets()).toHaveLength(1);

  // 第二次恢复：必须落到同一张单，既不丢也不另建单。
  await publishRunnerAlert(company.db, { ...event, openedAt: t2, recoveredAt: t2 + 1000 });
  const after = await incidentTickets();
  expect(after).toHaveLength(1);
  expect(after[0].id).toBe(ticket.id);
  expect(after[0].state).not.toBe('done');
  expect(after[0].state).not.toBe('void');
  expect(await recoveryAudits(ticket.id)).toHaveLength(2);
});

run('历史单没有 occurrence 列表时，恢复仍回到该告警键聚合行指向的单', async () => {
  const at1 = Date.parse('2026-12-21T02:00:00Z');
  const key = runnerAlertKey({ nodeId: NODE_ID, phase: 'tick', category: 'synthetic', openedAt: at1 });
  const at2 = at1 + 60_000;
  const at1Iso = new Date(at1).toISOString();
  const at2Iso = new Date(at2).toISOString();
  const taskId = `legacy-${key.replace(/[^a-z0-9]/gi, '').slice(-8)}`;
  // 升级前建出的单：只有 incident_occurrence，没有 occurrence 列表。
  await company.db.query(`CREATE $id CONTENT { type: 'incident', kind: 'task', state: 'ready', title: '[P0] 历史故障单',
    created_at: <datetime>$at, incident_source: 'surreal-ck-host', incident_key: $key, incident_occurrence: <datetime>$at };`,
    { id: new RecordId('task', taskId), key, at: at1Iso });
  await company.db.query(`UPSERT $aggregate CONTENT { source: 'surreal-ck-host', key: $key, severity: 'critical',
    title: '调度异常', detail: {status: false}, occurred_at: <datetime>$at, received_at: time::now(),
    first_at: <datetime>$at, last_at: <datetime>$at, count: 1, task: $task };`,
    { aggregate: new RecordId('ops_alert', ['surreal-ck-host', key]), key, at: at2Iso, task: new RecordId('task', taskId) });
  await company.db.query('UPSERT $cursor CONTENT { opened_ms: $opened, recovered: false };',
    { cursor: new RecordId('company_meta', ['runner-alert', key]), opened: at2 });

  // 第二次故障合并进同一张单后的恢复：精确匹配不到 occurrence，必须回到聚合行指向的单。
  await publishRunnerAlert(company.db, { nodeId: NODE_ID, phase: 'tick', category: 'synthetic', openedAt: at2, recoveredAt: at2 + 1000 });
  expect(await recoveryAudits(taskId)).toHaveLength(1);
  const [row] = await company.db.query<[{ state?: string } | null]>('SELECT state FROM ONLY $task;',
    { task: new RecordId('task', taskId) });
  expect(row?.state).toBe('ready');
});
