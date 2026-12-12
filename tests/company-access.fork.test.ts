import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { CompanyDatabase, renderCompanyAccess } from '../src/database.ts';
import { reconcileOpsAlerts } from '../src/ops-alert.ts';
import { taskBrief } from '../src/dispatcher/brief.ts';
import type { ClaimResult } from '../src/contracts.ts';
import { audit, decide, digestOf } from '../src/command-guard.ts';

setDefaultTimeout(60000);
// 隔离的公司 fork（内存库，自己起停）。令牌用 HS512 共享密钥代替 JWKS：签名与校验走同一条 JWT 访问路径，
// 测试只把 055 里的 JWKS 地址换成共享密钥，其余语句与生产一致。
const run = process.env.RUN_SCK_COMPANY_ACCESS_TESTS === '1' ? test : test.skip;
const PASSWORD = 'company-access-fixture-only';
const SECRET = 'company-access-fixture-secret-0123456789-abcdef';
const ISS = 'https://ma.example.test';
const NS = 'company_access';
const DATABASE = 'control_plane';
const PROTECTED_GUARD = '只有老板可以修改保护命令';
const POLICY_GUARD = '只有老板可以修改员工策略';
const AUDIT_GUARD = '审计账本只追加';

let server: ReturnType<typeof Bun.spawn> | undefined;
let port = 0;
let company: CompanyDatabase;
const sessions: Surreal[] = [];

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function sign(claims: Record<string, unknown>, secret = SECRET): string {
  const head = b64({ alg: 'HS512', typ: 'JWT' });
  const body = b64(claims);
  return `${head}.${body}.${createHmac('sha512', secret).update(`${head}.${body}`).digest('base64url')}`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
/** 令牌：ac 选访问方式；身份走 sub（fork 不接受 id / ID 声明）。 */
function tokenFor(ac: string, sub: string, extra: Record<string, unknown> = {}): string {
  const now = nowSec();
  return sign({ iss: ISS, ns: NS, db: DATABASE, ac, rl: ['Editor'], sub, iat: now, nbf: now, exp: now + 600, ...extra });
}

async function session(token: string): Promise<Surreal> {
  const conn = new Surreal();
  await conn.connect(`ws://127.0.0.1:${port}/rpc`);
  await conn.use({ namespace: NS, database: DATABASE });
  try {
    await conn.authenticate(token);
  } catch (error) {
    await conn.close();
    throw error;
  }
  sessions.push(conn);
  return conn;
}

/** 语句必须被拒绝，且错误信息含指定文字。 */
async function rejects(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(String(error)).toContain(reason);
}

async function seedTask(id: string): Promise<void> {
  await company.db.query(`CREATE task:${id} CONTENT { title: '种子任务', context: '老板原话', requirement: '需求原文',
    acceptance_text: '验收原文', state: 'ready', kind: 'task', version: 1, fence: 0, created_at: time::now() };`);
}

async function seedMessage(id: string, taskId: string): Promise<void> {
  await company.db.query(`CREATE outbound_message:${id} CONTENT { task: task:${taskId}, step: 'execute', role: 'engineering',
    body: '正文原文', state: 'draft', hold: false, created_at: time::now() };`);
}

beforeAll(async () => {
  if (process.env.RUN_SCK_COMPANY_ACCESS_TESTS !== '1') return;
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  port = listener.port!;
  listener.stop(true);
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', PASSWORD,
    '--log', 'error', 'memory'], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* not up yet */ }
    await Bun.sleep(25);
  }
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: PASSWORD, namespace: NS, database: DATABASE });
  await company.connect();
  await company.bootstrap();
  // 测试替身：与生产同一份 055，只把 JWKS 地址换成共享密钥（生产里由 bootstrap 用 COMPANY_JWKS_URL 渲染）。
  const access = readFileSync(join(import.meta.dir, '..', 'schema', '055-access.surql'), 'utf8')
    .replaceAll("URL '{{COMPANY_JWKS_URL}}'", `ALGORITHM HS512 KEY '${SECRET}'`)
    .replaceAll('{{COMPANY_ISSUER}}', ISS)
    .replaceAll('{{OWNER_SUBJECTS}}', "['owner-1']");
  await company.db.query(access);
});

afterAll(async () => {
  for (const conn of sessions) await conn.close();
  if (company) await company.close();
  server?.kill();
  await server?.exited;
});

run('075 只写告警 RPC：脱敏、不可读写既有记录，合并并在关闭后重新派工', async () => {
  const key = 'ops-alert-rpc-fixture-key';
  await company.db.query('UPSERT ops_alert_writer_credential:origin SET secret_hash = crypto::argon2::generate($key);', { key });
  async function rpc(method: string, params: unknown[], token?: string) {
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json',
        'surreal-ns': NS, 'surreal-db': DATABASE, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ id: 1, method, params }),
    });
    return await response.json() as { result?: unknown; error?: unknown };
  }
  expect((await rpc('signin', [{ NS, DB: DATABASE, AC: 'ops_alert_writer', key: 'wrong' }])).error).toBeDefined();
  const signIn = await rpc('signin', [{ NS, DB: DATABASE, AC: 'ops_alert_writer', key }]);
  expect(signIn.error).toBeUndefined();
  const signed = signIn.result as string | { access?: string; token?: string };
  const token = typeof signed === 'string' ? signed : signed?.access ?? signed?.token;
  expect(token).toBeTruthy();
  async function query(sql: string, vars?: Record<string, unknown>) {
    const reply = await rpc('query', vars ? [sql, vars] : [sql], token);
    expect(reply.error).toBeUndefined();
    return reply.result as Array<{ status: string; result: unknown }>;
  }
  const vars = { source: 'surreal-ck-server', key: 'paddle-webhook:consecutive-failures:signature',
    severity: 'critical', title: 'Paddle 签名连续失败', detail: { failures: 3, token: 'fixture-only-secret' } };
  const statement = 'fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)';
  const time = (hour: number) => `2026-12-01T0${hour}:00:00Z`;
  await seedTask('fx_incident_other');
  const oversized = await query(statement, { ...vars, detail: { text: 'abc'.repeat(1500) }, occurred_at: time(1) });
  expect(oversized[0]?.status).toBe('ERR');
  expect((await query(statement, { ...vars, occurred_at: time(1) }))[0]).toMatchObject({ status: 'OK', result: null });
  expect((await query(statement, { ...vars, title: 'token=private-fixture', detail: { failures: 4, status: { secret: 'private-fixture' } }, occurred_at: time(2) }))[0]?.status).toBe('OK');
  const route = await company.db.query('SELECT label, executor_role, reviewer_role FROM route:incident;');
  expect(route[0]).toEqual([{ label: '线上告警', executor_role: 'engineering', reviewer_role: 'qa' }]);

  const runner = await session(tokenFor('runner', 'incident-runner'));
  const peer = await session(tokenFor('runner', 'incident-peer'));
  await Promise.all([reconcileOpsAlerts(runner), reconcileOpsAlerts(peer)]);
  const alerts = 'SELECT *, type::string(first_at) AS first, type::string(last_at) AS last FROM ops_alert;';
  const [[aggregate]] = await company.db.query<[Array<Record<string, unknown>>]>(alerts);
  expect(aggregate).toMatchObject({ count: 2, detail: { failures: 4 }, first: time(1), last: time(2), title: '线上告警（标题已脱敏）' });
  expect(JSON.stringify(aggregate)).not.toContain('private-fixture');
  const tasks = "SELECT * FROM task WHERE type = 'incident' ORDER BY created_at;";
  const [initial] = await company.db.query<[Array<ClaimResult['task'] & { id: unknown; executor_role: string; reviewer_role: string }>]>(tasks);
  expect(initial).toHaveLength(1);
  expect(initial[0]).toMatchObject({ title: '[P0] Paddle 签名连续失败', executor_role: 'engineering', reviewer_role: 'qa', state: 'ready' });
  const brief = taskBrief({ task: initial[0]! });
  for (const fact of ['累计次数：2', time(1), time(2), 'paddle-hosted-workspace-quota.md']) expect(brief).toContain(fact);

  for (const read of await query('SELECT * FROM ops_alert; SELECT * FROM task; SELECT * FROM ops_alert_writer_credential;')) {
    expect(read).toMatchObject({ status: 'OK', result: [] });
  }
  for (const denial of await query("CREATE task:fx_writer_forbidden SET state = 'ready'; UPDATE ops_alert SET count = 999 RETURN BEFORE; DELETE ops_alert RETURN BEFORE;")) {
    if (denial.status === 'OK') expect(denial.result).toEqual([]);
    else expect(typeof denial.result).toBe('string');
  }
  const [forbidden, [intact]] = await company.db.query<[unknown[], Array<{ count: number }>]>(
    'SELECT * FROM task:fx_writer_forbidden; SELECT count FROM ops_alert;');
  expect(forbidden).toEqual([]);
  expect(intact?.count).toBe(2);

  expect((await query(statement, { ...vars, occurred_at: time(3) }))[0]?.status).toBe('OK');
  await runner.query("UPDATE $id SET state = 'done';", { id: initial[0]!.id });
  await reconcileOpsAlerts(runner);
  const [stillOne, [merged]] = await company.db.query<[unknown[], Array<Record<string, unknown>>]>(`${tasks}\n${alerts}`);
  expect(stillOne).toHaveLength(1);
  expect(merged).toMatchObject({ count: 3, first: time(1), last: time(3) });
  expect((await query(statement, { ...vars, occurred_at: time(4) }))[0]?.status).toBe('OK');
  await reconcileOpsAlerts(runner);
  const [reopened, [latest]] = await company.db.query<[unknown[], Array<Record<string, unknown>>]>(`${tasks}\n${alerts}`);
  expect(reopened).toHaveLength(2);
  expect(latest).toMatchObject({ count: 1, first: time(4), last: time(4) });
  expect(latest?.task).not.toEqual(initial[0]!.id);

  expect((await query(statement, { ...vars, source: 'surreal-ck-host', key: 'host:fixture:systemd-failure:surrealdb-offsite-backup.service',
    title: '主机任务失败：离站备份',
    detail: { Result: 'exit-code', ExecMainStatus: '2', InvocationID: 'private-fixture' },
    occurred_at: time(4) }))[0]?.status).toBe('OK');
  await reconcileOpsAlerts(runner);
  const [[backup]] = await company.db.query<[Array<{ detail: unknown; resources: string }>]>(
    "SELECT detail, task.resources AS resources FROM ops_alert WHERE source = 'surreal-ck-host';");
  expect(backup?.detail).toEqual({ Result: 'exit-code', ExecMainStatus: '2' });
  expect(backup?.resources).toContain('surrealdb-offsite-backup.md');
});

run('runner recovery is a single audit entry without reopening a closed incident', async () => {
  const key = 'runner:dispatch:0123456789abcdef:tick:schema';
  const source = 'surreal-ck-host';
  const runner = await session(tokenFor('runner', 'runner-health-fixture'));
  const delivery = async (id: string, severity: string, status: boolean, stamp: string) =>
    runner.query(`CREATE ONLY type::record('ops_alert', $id) SET key=$key, source=$source, severity=$severity,
      title='运行故障夹具', detail={status: $status}, occurred_at=<datetime>$stamp, received_at=time::now();`,
    { id, key, source, severity, status, stamp });
  const show = async () => (await runner.query<[Array<Record<string,unknown>>]>(
    "SELECT task, task.state AS state, severity, detail, count FROM ops_alert WHERE key=$key AND task != NONE;", {key}))[0];
  await delivery('fx_runner_fault', 'warning', false, '2026-12-03T01:00:00Z');
  await reconcileOpsAlerts(runner);
  const [before] = await show();
  expect(before).toMatchObject({state:'ready', severity:'warning', count:1, detail:{status:false}});
  await runner.query("UPDATE $task SET state='done';", {task:before!.task});
  for (let i=0;i<2;i++) {
    await delivery('fx_runner_recovery', 'info', true, '2026-12-03T02:00:00Z');
    await reconcileOpsAlerts(runner);
    expect(await show()).toEqual([{task:before!.task,state:'done',severity:'info',count:1,detail:{status:true}}]);
  }
  const [audit] = await runner.query<[Array<Record<string,unknown>>]>(
    "SELECT task, action, evidence FROM audit WHERE action='incident_recovered' AND alert_key=$key;",{key});
  expect(audit).toEqual([{task:before!.task,action:'incident_recovered',evidence:'执行端恢复'}]);
});

run('fixed synthetic smoke uses the real runner writer and incident recovery path exactly once', async () => {
  const { publishRunnerAlert, runnerAlertKey } = await import('../src/runner/health-alert.ts');
  const { runnerAlertSmokeReceipt } = await import('../src/runner/alert-smoke.ts');
  const runner = await session(tokenFor('runner', 'runner-smoke-fixture'));
  const event = {nodeId:'fixture:runner-smoke-path', phase:'tick', category:'synthetic', openedAt:1720000000000} as const;
  const key = runnerAlertKey(event);
  const read = () => runnerAlertSmokeReceipt(runner, key, event.openedAt);
  expect(await read()).toMatchObject({routeEnabled:true, emitted:false, incident:false, recoveryRecords:0});
  await publishRunnerAlert(runner,event);
  await runner.query("UPDATE route:incident SET reviewer_role='owner';");
  try {
    await reconcileOpsAlerts(runner);
    expect(await read()).toMatchObject({routeEnabled:false, emitted:true, incident:false, recoveryRecords:0});
  } finally {
    await runner.query("UPDATE route:incident SET reviewer_role='qa';");
  }
  await reconcileOpsAlerts(runner);
  expect(await read()).toMatchObject({emitted:true, recovered:false, incident:true, severity:'warning', recoveryRecords:0});
  await publishRunnerAlert(runner,event); // retry after original delivery was already consumed
  await reconcileOpsAlerts(runner);
  const recovered = {...event, recoveredAt:event.openedAt+10000};
  await publishRunnerAlert(runner,recovered);
  await reconcileOpsAlerts(runner);
  await publishRunnerAlert(runner,recovered);
  await reconcileOpsAlerts(runner);
  expect(await read()).toMatchObject({emitted:true, recovered:true, incident:true, severity:'info', recoveryRecords:1});
  const [[kept]] = await runner.query<[Array<{count:number; type:string; context:string}>]>(
    'SELECT count, task.type AS type, task.context AS context FROM ops_alert WHERE key=$key AND task != NONE;', {key});
  expect(kept).toMatchObject({count:1,type:'incident'});
  expect(kept?.context).toContain('仅核对演练告警投递及恢复记录');
});

run('055 令牌：ac 与签发方校验通过；无 ac、签发方不符、签名错、带 id 声明都被拒', async () => {
  const runner = await session(tokenFor('runner', 'runner-1'));
  const [access] = await runner.query<[string]>('RETURN $access;');
  expect(access).toBe('runner');
  const now = nowSec();
  const base = { iss: ISS, ns: NS, db: DATABASE, rl: ['Editor'], sub: 'x', iat: now, nbf: now, exp: now + 600 };
  await expect(session(sign(base))).rejects.toThrow();
  await expect(session(tokenFor('runner', 'x', { iss: 'https://evil.test' }))).rejects.toThrow();
  await expect(session(sign({ ...base, ac: 'runner' }, 'another-secret-another-secret-0000000000'))).rejects.toThrow();
  await expect(session(tokenFor('runner', 'x', { id: 'runner:1' }))).rejects.toThrow();
});

run('059 运行器与自动化：需求、验收、正文与保留都可改（字段守卫已移除）', async () => {
  for (const [ac, id] of [['runner', 'fx_runner'], ['automation', 'fx_auto_edit']] as const) {
    await seedTask(id);
    await seedMessage(id, id);
    const actor = await session(tokenFor(ac, `${ac}-1`));
    await actor.query(`UPDATE task:${id} SET requirement = '改后的需求', acceptance_text = '改后的验收', context = '改后的原话';`);
    await actor.query(`UPDATE outbound_message:${id} SET body = '改后的正文', hold = true;`);
    const [[task]] = await company.db.query<[Array<Record<string, unknown>>]>(`SELECT requirement, acceptance_text, context FROM task:${id};`);
    expect(task).toMatchObject({ requirement: '改后的需求', acceptance_text: '改后的验收', context: '改后的原话' });
    const [[message]] = await company.db.query<[Array<Record<string, unknown>>]>(`SELECT body, hold FROM outbound_message:${id};`);
    expect(message).toMatchObject({ body: '改后的正文', hold: true });
  }
});

run('055 老板：可以改需求、验收与消息正文、保留；建带需求的任务不受限制', async () => {
  await seedTask('fx_owner');
  await seedMessage('fx_owner', 'fx_owner');
  const owner = await session(tokenFor('owner', 'owner-1'));
  await owner.query("UPDATE task:fx_owner SET requirement = '老板改的需求', acceptance_text = '老板改的验收';");
  await owner.query("UPDATE outbound_message:fx_owner SET body = '老板改的正文', hold = true;");
  const [[seenByOwner]] = await owner.query<[Array<{ requirement: string }>]>('SELECT requirement FROM task:fx_owner;');
  expect(seenByOwner).toMatchObject({ requirement: '老板改的需求' });
  await owner.query("CREATE task:fx_owner_new CONTENT { title: '老板建单', context: '老板原话', requirement: '需求', state: 'ready', kind: 'task' };");
  const [[task]] = await company.db.query<[Array<Record<string, unknown>>]>('SELECT requirement, acceptance_text FROM task:fx_owner;');
  expect(task).toMatchObject({ requirement: '老板改的需求', acceptance_text: '老板改的验收' });
  const [[message]] = await company.db.query<[Array<Record<string, unknown>>]>('SELECT body, hold FROM outbound_message:fx_owner;');
  expect(message).toMatchObject({ body: '老板改的正文', hold: true });
});

run('059 员工建单：直接建带需求的任务放行；提议建单与员工草稿照常', async () => {
  const runner = await session(tokenFor('runner', 'runner-1'));
  const automation = await session(tokenFor('automation', 'automation-1'));
  await runner.query("CREATE task:fx_direct CONTENT { title: '直建', context: '需求', requirement: '需求', state: 'ready', kind: 'task' };");
  await automation.query("CREATE task:fx_auto CONTENT { title: '自动化直建', context: '需求', state: 'ready', kind: 'task' };");
  await runner.query("CREATE task:fx_proposal CONTENT { title: '提议', context: '需求', requirement: '需求', proposed_in: 'audit:fx', state: 'planned', kind: 'task' };");
  await runner.query("CREATE outbound_message:fx_draft CONTENT { task: task:fx_proposal, step: 'execute', role: 'engineering', body: '路线正文', state: 'draft', hold: false, created_at: time::now() };");
  const [[draft]] = await company.db.query<[Array<Record<string, unknown>>]>('SELECT body FROM outbound_message:fx_draft;');
  expect(draft).toMatchObject({ body: '路线正文' });
});

run('056 保护清单与员工策略：只有老板与 root 能写，运行器与自动化写入被拒', async () => {
  const owner = await session(tokenFor('owner', 'owner-1'));
  const runner = await session(tokenFor('runner', 'runner-1'));
  const automation = await session(tokenFor('automation', 'automation-1'));
  await owner.query("CREATE protected_command CONTENT { command: 'task.void', owner_only: true, updated_by: 'owner-1', updated_at: time::now() };");
  await owner.query("CREATE agent_policy CONTENT { agent: 'emp-a', disabled: false, deny: ['task.pause'], updated_by: 'owner-1', updated_at: time::now() };");
  await owner.query("UPDATE protected_command SET owner_only = true WHERE command = 'task.void';");
  await rejects(runner.query("CREATE protected_command CONTENT { command: 'task.retire', owner_only: true, updated_by: 'runner-1', updated_at: time::now() };"), PROTECTED_GUARD);
  await rejects(runner.query("UPDATE protected_command SET owner_only = false WHERE command = 'task.void';"), PROTECTED_GUARD);
  await rejects(automation.query("DELETE protected_command WHERE command = 'task.void';"), PROTECTED_GUARD);
  await rejects(runner.query("CREATE agent_policy CONTENT { agent: 'emp-b', disabled: true, deny: [], updated_by: 'runner-1', updated_at: time::now() };"), POLICY_GUARD);
  await rejects(automation.query("UPDATE agent_policy SET disabled = true WHERE agent = 'emp-a';"), POLICY_GUARD);
  const [[policy]] = await company.db.query<[Array<Record<string, unknown>>]>("SELECT disabled, deny FROM agent_policy WHERE agent = 'emp-a';");
  expect(policy).toMatchObject({ disabled: false, deny: ['task.pause'] });
  // root（启动与运维）不受守卫限制。
  await company.db.query("UPDATE agent_policy SET disabled = false WHERE agent = 'emp-a';");
});

run('056 审计账本只能新增：任何身份修改或删除都被拒', async () => {
  const owner = await session(tokenFor('owner', 'owner-1'));
  const runner = await session(tokenFor('runner', 'runner-1'));
  await runner.query("CREATE ops_audit CONTENT { actor_kind: 'runner', actor: 'runner-1', command: 'task.note', args_digest: 'digest-a', outcome: 'ok' };");
  const [[row]] = await company.db.query<[Array<{ id: RecordId }>]>("SELECT id FROM ops_audit WHERE actor = 'runner-1' LIMIT 1;");
  for (const who of [company.db, owner, runner]) {
    await rejects(who.query("UPDATE $row SET reason = '篡改';", { row: row.id }), AUDIT_GUARD);
    await rejects(who.query('DELETE $row;', { row: row.id }), AUDIT_GUARD);
  }
  const [[kept]] = await company.db.query<[Array<{ reason?: string }>]>('SELECT reason FROM $row;', { row: row.id });
  expect(kept.reason).toBeUndefined();
});

run('bootstrap 本机模式：不应用 055 JWT，仅定义 075 RECORD access，056 的表照常存在', async () => {
  const local = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: PASSWORD, namespace: 'company_access_local', database: DATABASE });
  await local.connect();
  try {
    await local.bootstrap();
    const [info] = await local.db.query<[{ accesses?: Record<string, string>; tables: Record<string, string> }]>('INFO FOR DB;');
    expect(Object.keys(info.accesses ?? {})).toEqual(['ops_alert_writer']);
    expect(Object.keys(info.tables)).toEqual(expect.arrayContaining(['protected_command', 'agent_policy', 'ops_audit']));
    const marker = await local.db.select<{ schema_version: number }>(new RecordId('company_meta', 'installation'));
    expect(marker?.schema_version).toBeGreaterThanOrEqual(56);
  } finally {
    await local.close();
  }
});

/** 渲染 055 并取 owner 单行（可换名单/签发方做负例）。 */
function ownerLine(jwks: string, issuer: string, subjects: string[]): string {
  const rendered = renderCompanyAccess(readFileSync(join(import.meta.dir, '..', 'schema', '055-access.surql'), 'utf8'), jwks, issuer, subjects);
  return rendered.split('\n').find((line) => line.includes('DEFINE ACCESS OVERWRITE owner'))!;
}

run('bootstrap 公司模式应用 055；已装机路径只读核验 owner 收紧：一致放行、轮换与宽松残留都拒绝启动', async () => {
  const jwks = 'http://127.0.0.1:9/.well-known/jwks.json';
  const cfg = (issuer: string) => ({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: PASSWORD, namespace: 'company_access_jwks', database: DATABASE,
    companyJwksUrl: jwks, companyIssuer: issuer, ownerSubjects: ['owner-1'] });
  const first = new CompanyDatabase(cfg(ISS));
  await first.connect();
  try {
    await first.bootstrap();
    const [info] = await first.db.query<[{ accesses: Record<string, string> }]>('INFO FOR DB;');
    for (const name of ['owner', 'runner', 'automation']) expect(info.accesses[name]).toContain(`URL '${jwks}'`);
    expect(info.accesses.owner).toContain(`$token.iss != '${ISS}'`);
    expect(info.accesses.owner).toContain('NOTINSIDE');
  } finally {
    await first.close();
  }
  // 同配置再次 bootstrap（077→077 已装机）：owner ACCESS 与渲染一致，只读核验放行、零写
  const same = new CompanyDatabase(cfg(ISS));
  await same.connect();
  try { await same.bootstrap(); } finally { await same.close(); }
  // 签发方轮换：存量定义与配置不符即拒绝启动（不自动改写存量——轮换走单独授权）
  const rotated = new CompanyDatabase({ ...cfg('https://ma-next.example.test') });
  await rotated.connect();
  try {
    await expect(rotated.bootstrap()).rejects.toThrow('owner_access_not_tightened');
  } finally {
    await rotated.close();
  }
  // 宽松残留（未收紧的旧 owner 定义）同样拒绝启动——P0 核心回归
  // 用独立 root 连接操作库内定义（CompanyDatabase 的 db 在 bootstrap 前未选定命名空间）
  const admin = new Surreal();
  await admin.connect(`ws://127.0.0.1:${port}/rpc`);
  await admin.signin({ username: 'root', password: PASSWORD });
  await admin.use({ namespace: 'company_access_jwks', database: DATABASE });
  sessions.push(admin);
  await admin.query(`DEFINE ACCESS OVERWRITE owner ON DATABASE TYPE JWT URL '${jwks}'
    AUTHENTICATE { IF $token.iss != '${ISS}' { THROW '令牌签发方不属于公司库' } }
    DURATION FOR SESSION 15m;`);
  const lax = new CompanyDatabase(cfg(ISS));
  await lax.connect();
  try {
    await expect(lax.bootstrap()).rejects.toThrow('owner_access_not_tightened');
  } finally {
    await lax.close();
  }
  // 负例：名单多一个主体——即使其余逐项一致也拒绝（子串比对会漏的那种）
  const fattened = ownerLine(jwks, ISS, ['owner-1', 'intruder']);
  await admin.query(fattened);
  const extra = new CompanyDatabase(cfg(ISS));
  await extra.connect();
  try {
    await expect(extra.bootstrap()).rejects.toThrow('owner_access_not_tightened');
  } finally {
    await extra.close();
  }
  // 负例：签发方字面量被改——名单完全一致也拒绝
  const tamperedIss = ownerLine(jwks, 'https://ma-evil.example.test', ['owner-1']);
  await admin.query(tamperedIss);
  const evil = new CompanyDatabase(cfg(ISS));
  await evil.connect();
  try {
    await expect(evil.bootstrap()).rejects.toThrow('owner_access_not_tightened');
  } finally {
    await evil.close();
  }
  // 单独授权路径只重放 owner 一条（与 055 渲染一致）后恢复放行
  await admin.query(ownerLine(jwks, ISS, ['owner-1']));
  const healed = new CompanyDatabase(cfg(ISS));
  await healed.connect();
  try { await healed.bootstrap(); } finally { await healed.close(); }
});

run('owner ACCESS 名单（真实 fork 认证路径）：名单内 sub 放行，名单外同签发方同 ac=owner 也拒', async () => {
  // 夹具把 {{OWNER_SUBJECTS}} 渲染为 ['owner-1']。这是本 P0 的核心事实：
  // 误签的 ac=owner 票据（sub 不在名单）即使签发方正确，也不能认证进库当 Owner。
  const inside = await session(tokenFor('owner', 'owner-1'));
  expect(await inside.query('RETURN true;')).toBeDefined();
  await rejects(session(tokenFor('owner', 'service-account')), '老板身份不在部署名单内');
  await rejects(session(tokenFor('owner', '')), '老板身份不在部署名单内');
  // 对照：签发方错误仍旧拒（原有约束不被名单改动破坏）
  const wrongIss = sign({ iss: 'https://evil.example.test', ns: NS, db: DATABASE, ac: 'owner', rl: ['Owner'], sub: 'owner-1',
    iat: nowSec(), nbf: nowSec(), exp: nowSec() + 600 });
  await rejects(session(wrongIss), '令牌签发方不属于公司库');
});

run('owner ACCESS 名单（库内事实）：INFO 回读定义含名单约束且为单行可重放', async () => {
  const [info] = await company.db.query<[{ accesses: Record<string, string> }]>('INFO FOR DB;');
  const owner = info.accesses.owner;
  expect(owner).toContain('NOTINSIDE');
  expect(owner).toContain("'owner-1'");
  expect(owner).toContain('老板身份不在部署名单内');
  // OVERWRITE 重放幂等：同一条语句再次执行不报错（每次 bootstrap 都会重放）
  const access = readFileSync(join(import.meta.dir, '..', 'schema', '055-access.surql'), 'utf8')
    .replaceAll("URL '{{COMPANY_JWKS_URL}}'", `ALGORITHM HS512 KEY '${SECRET}'`)
    .replaceAll('{{COMPANY_ISSUER}}', ISS)
    .replaceAll('{{OWNER_SUBJECTS}}', "['owner-1']");
  await company.db.query(access);
});

run('命令守卫（库内事实）：老板直接放行；员工凭有效租约放行，租约过期或缺失即拒', async () => {
  const now = nowSec();
  await company.db.query(`CREATE task:fx_lease CONTENT { title: '租约', state: 'doing', kind: 'task', current_employee: 'emp-g', lease_expires_at: $live, fence: 1, version: 1 };`, { live: now + 600 });
  await company.db.query(`CREATE task:fx_expired CONTENT { title: '过期', state: 'doing', kind: 'task', current_employee: 'emp-g', lease_expires_at: $past, fence: 1, version: 1 };`, { past: now - 1 });
  await company.db.query("CREATE task:fx_free CONTENT { title: '空闲', state: 'ready', kind: 'task', fence: 0, version: 1 };");
  const base = { actor: 'emp-g', command: 'submit', now };
  expect(await decide(company.db, { ...base, actorKind: 'agent', task: 'fx_lease' })).toMatchObject({ allow: true });
  expect(await decide(company.db, { ...base, actorKind: 'agent', task: 'fx_expired' })).toMatchObject({ allow: false, reason: '没有该任务的有效租约' });
  expect(await decide(company.db, { ...base, actorKind: 'agent', task: 'fx_free' })).toMatchObject({ allow: false });
  expect(await decide(company.db, { ...base, actorKind: 'agent', task: 'fx_missing' })).toMatchObject({ allow: false });
  expect(await decide(company.db, { actorKind: 'owner', actor: 'owner:web', command: 'task.void', now })).toMatchObject({ allow: true });
});

run('命令守卫（库内事实）：员工策略的停用、允许与拒绝清单，保护清单与硬性老板命令逐条生效；运行器只受老板命令约束', async () => {
  const now = nowSec();
  const seedLease = (task: string, employee: string) => company.db.query(
    `CREATE task:${task} CONTENT { title: '策略', state: 'doing', kind: 'task', current_employee: $employee, lease_expires_at: $live, fence: 1, version: 1 };`,
    { employee, live: now + 600 });
  await seedLease('fx_off', 'emp-off');
  await seedLease('fx_deny', 'emp-deny');
  await seedLease('fx_allow', 'emp-allow');
  // 策略按职能保存：员工实例经自己的职能取到策略；同职能的新实例（emp-off-2）沿用同一条策略。
  for (const [employee, role] of [['emp-off', 'cs'], ['emp-off-2', 'cs'], ['emp-deny', 'screenwriter'], ['emp-allow', 'cinematography']]) {
    await company.db.query(`UPSERT employee:⟨${employee}⟩ SET role = $role, paseo_agent_id = $agent;`, { role, agent: `agent-${employee}` });
  }
  await seedLease('fx_off2', 'emp-off-2');
  await company.db.query("CREATE agent_policy CONTENT { agent: 'cs', disabled: true, deny: [], updated_by: 'owner-1', updated_at: time::now() };");
  await company.db.query("CREATE agent_policy CONTENT { agent: 'screenwriter', disabled: false, deny: ['checkpoint'], updated_by: 'owner-1', updated_at: time::now() };");
  await company.db.query("CREATE agent_policy CONTENT { agent: 'cinematography', disabled: false, allow: ['submit'], deny: [], updated_by: 'owner-1', updated_at: time::now() };");
  // 以员工实例 key 写的旧式策略行不再生效。
  await company.db.query("CREATE agent_policy CONTENT { agent: 'emp-allow', disabled: true, deny: [], updated_by: 'owner-1', updated_at: time::now() };");
  await company.db.query("CREATE protected_command CONTENT { command: 'heartbeat', owner_only: true, updated_by: 'owner-1', updated_at: time::now() };");
  const ask = (actorKind: 'agent' | 'runner', actor: string, command: string, task?: string) =>
    decide(company.db, { actorKind, actor, command, task, now });
  expect(await ask('agent', 'emp-off', 'submit', 'fx_off')).toMatchObject({ allow: false, reason: '该员工已停用' });
  expect(await ask('agent', 'emp-off-2', 'submit', 'fx_off2')).toMatchObject({ allow: false, reason: '该员工已停用' });
  expect(await ask('agent', 'emp-deny', 'checkpoint', 'fx_deny')).toMatchObject({ allow: false, reason: '该员工不能调用此命令' });
  expect(await ask('agent', 'emp-deny', 'submit', 'fx_deny')).toMatchObject({ allow: true });
  expect(await ask('agent', 'emp-allow', 'checkpoint', 'fx_allow')).toMatchObject({ allow: false, reason: '命令不在该员工的允许清单内' });
  expect(await ask('agent', 'emp-allow', 'submit', 'fx_allow')).toMatchObject({ allow: true });
  expect(await ask('agent', 'emp-deny', 'heartbeat', 'fx_deny')).toMatchObject({ allow: false, reason: '老板保护的命令，只有老板可以调用' });
  expect(await ask('agent', 'emp-deny', 'agent.policy.set', 'fx_deny')).toMatchObject({ allow: false, reason: '老板专属命令，只有老板可以调用' });
  expect(await ask('runner', 'runner-1', 'task.void')).toMatchObject({ allow: false });
  expect(await ask('runner', 'runner-1', 'heartbeat')).toMatchObject({ allow: false });
  expect(await ask('runner', 'runner-1', 'submit')).toMatchObject({ allow: true });
});

run('审计（库内）：只写参数与结果的摘要，原文不入库；没有任务时照样记录', async () => {
  const args = { text: '客户资料原文 ABC-123', idempotencyKey: 'audit-key-1' };
  await audit(company.db, { actorKind: 'agent', actor: 'emp-audit', task: 'fx_lease', command: 'submit', args, outcome: 'ok', result: { ok: true } });
  await audit(company.db, { actorKind: 'runner', actor: 'runner-audit', command: 'task.void', args: { taskId: 'x' }, outcome: 'denied', reason: '运行器与自动化不能直接调用老板命令' });
  const [rows] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT * FROM ops_audit WHERE actor IN ['emp-audit', 'runner-audit'] ORDER BY actor;");
  expect(rows).toHaveLength(2);
  const [agentRow, runnerRow] = rows;
  expect(agentRow).toMatchObject({ actor_kind: 'agent', actor: 'emp-audit', command: 'submit', outcome: 'ok', args_digest: await digestOf(args), result_digest: await digestOf({ ok: true }) });
  expect(String(agentRow.task)).toBe('task:fx_lease');
  expect(runnerRow).toMatchObject({ actor_kind: 'runner', outcome: 'denied', reason: '运行器与自动化不能直接调用老板命令' });
  expect(runnerRow.task).toBeUndefined();
  expect(runnerRow.result_digest).toBeUndefined();
  const stored = JSON.stringify(rows);
  for (const secret of ['客户资料原文', 'ABC-123', 'audit-key-1']) expect(stored).not.toContain(secret);
});

run('065 runner JWT：可读派工账本，但不能自造审批、改审批、伪造收尾回执；viewer只读', async () => {
  const runner = await session(tokenFor('runner','dispatch-runner'));
  const viewer = await session(tokenFor('viewer','dispatch-viewer',{rl:['Viewer']}));
  await company.db.query("CREATE dispatch_attempt:jwt_fixture CONTENT {request:'jwt_fixture',state:'pending',employee:'synthetic',bodyHash:'hash'}; CREATE dispatch_recovery_approval:jwt_fixture CONTENT {request:'jwt_fixture',agent:'agent',action:'finalize_result',fingerprint:'hash',operation:'op',operator:'synthetic-owner',confirmation_ref:'synthetic-confirmation',expires_at:time::now()+5m};");
  const [rows] = await runner.query<[unknown[]]>('SELECT id FROM dispatch_attempt WHERE id=dispatch_attempt:jwt_fixture;');
  expect(rows).toHaveLength(1);
  await rejects(runner.query("CREATE dispatch_recovery_approval:forged CONTENT {action:'finalize_result'};"), 'confirmed operator');
  await rejects(runner.query("UPDATE dispatch_recovery_approval:jwt_fixture SET fingerprint='forged';"), 'confirmed operator');
  await rejects(runner.query("UPDATE dispatch_recovery_approval:jwt_fixture SET used_by=dispatch_recovery_receipt:fake;"), 'lacks receipt');
  await rejects(runner.query("CREATE dispatch_recovery_receipt:fake CONTENT {request:'jwt_fixture',approval:dispatch_recovery_approval:jwt_fixture};"), 'identity mismatch');
  const read = await viewer.query('SELECT id FROM dispatch_attempt;'); expect(read).toBeDefined();
  const denied = await viewer.query("UPDATE dispatch_attempt:jwt_fixture SET state='confirmed';").then(()=>false,()=>true);
  const [[after]] = await company.db.query<[Array<{state:string}>]>("SELECT state FROM dispatch_attempt:jwt_fixture;");
  expect(after!.state).toBe('pending'); // fork may silently filter Viewer writes rather than throw
});

run('065 runner JWT：真实core结果与审批CAS收尾、幂等重放成功，审批不可再次篡改', async () => {
  const { LocalEnrollmentAdmin } = await import('../src/enrollment.ts');
  const { SurrealCompanyCore } = await import('../src/core.ts');
  const { Workforce } = await import('../src/workforce.ts');
  const { inspectDispatchRecovery } = await import('../src/dispatch-recovery-inspection.ts');
  const { finalizeApprovedDispatch } = await import('../src/dispatch-recovery-finalize.ts');
  const { createHash, randomUUID } = await import('node:crypto');
  const enrollment = new LocalEnrollmentAdmin(company);
  const owner = await enrollment.enroll('jwt-recovery-owner','owner',['manage','execute','review']);
  const employee = await enrollment.enroll('jwt-recovery-worker','engineering',['execute','review']);
  const runner = await session(tokenFor('runner','recovery-runner'));
  const database = {db:runner} as CompanyDatabase;
  const core = new SurrealCompanyCore(database), wf = new Workforce(database);
  const task = await core.createTask(owner,{title:'JWT recovery fixture',context:'Synthetic read task',executorRole:'engineering',reviewerRole:'qa',workIntent:{kind:'read'},idempotencyKey:randomUUID()});
  const claim = await core.claim(employee,task.id);
  const message = new RecordId('outbound_message','jwt_recovery_message');
  await runner.query("CREATE $message CONTENT {task:$task,step:'execute',role:'engineering',body:'fixture',state:'draft',hold:false};",{message,task:new RecordId('task',task.id)});
  const body='Synthetic JWT recovery body';
  const request=await wf.beginDispatchAttempt({request:randomUUID(),employee:'jwt-recovery-worker',task:task.id,kind:'spawn',delivery:claim.deliveryId,fence:claim.fence,message:'jwt_recovery_message',body,bodyHash:createHash('sha256').update(body).digest('hex'),activationRequired:true});
  await wf.acknowledgeDispatchAttempt(request,'jwt-recovery-agent');
  await core.submit(employee,{taskId:task.id,deliveryId:claim.deliveryId,fence:claim.fence,expectedVersion:claim.task.version},{text:'Synthetic real JWT result completed for manual bookkeeping test.',idempotencyKey:randomUUID()});
  const report=await inspectDispatchRecovery(database,request);
  const input={request,agent:'jwt-recovery-agent',approval:randomUUID(),operation:randomUUID(),fingerprint:report.fingerprint};
  await company.db.query("CREATE $approval CONTENT {action:'finalize_result',request:$request,agent:$agent,fingerprint:$fingerprint,operation:$operation,operator:'synthetic-owner',confirmation_ref:'synthetic-explicit-confirmation',expires_at:time::now()+5m};",{...input,approval:new RecordId('dispatch_recovery_approval',input.approval)});
  expect(await finalizeApprovedDispatch(database,input)).toMatchObject({request,action:'finalize_result'});
  expect(await finalizeApprovedDispatch(database,input)).toMatchObject({request,action:'finalize_result'});
  const [[result]] = await company.db.query<[Array<{state:string;sent_body:string}>]>('SELECT state,sent_body FROM $message;',{message});
  expect(result).toMatchObject({state:'sent',sent_body:body});
  await rejects(runner.query('UPDATE $approval SET used_by=NONE;',{approval:new RecordId('dispatch_recovery_approval',input.approval)}),'confirmed operator');
});
