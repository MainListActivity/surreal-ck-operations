import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import { OutboundMessageStore } from '../src/outbound-messages.ts';
import { OpsJobRunner, type OpsJobDeps } from '../src/cloud/ops-jobs.ts';
import { saveRoute } from '../src/routes.ts';

setDefaultTimeout(60000);

// 认领原子性的真实 fork 测试（门控 RUN_SCK_CLOUD_RUNNER_TESTS=1）。
// 只用 ~/.surrealdb/surreal，在临时 rocksdb 目录起停；两个独立连接模拟两台执行端并发认领同一对象。
const run = process.env.RUN_SCK_CLOUD_RUNNER_TESTS === '1' ? test : test.skip;
const ROOT_PASSWORD = 'fixture-only';
const NAMESPACE = 'cloud_claim_fixture';

let dir: string, server: ReturnType<typeof Bun.spawn>, url: string;
let dbA: CompanyDatabase, dbB: CompanyDatabase;
let coreA: SurrealCompanyCore, coreB: SurrealCompanyCore;
let gm: string, engA: string, engB: string, count = 0;

const config = () => ({ url, rootUser: 'root', rootPassword: ROOT_PASSWORD, namespace: NAMESPACE, database: 'control_plane' });
const key = () => `claim-${++count}-${crypto.randomUUID()}`;

beforeAll(async () => {
  if (process.env.RUN_SCK_CLOUD_RUNNER_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-cloud-claim-')));
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  const port = listener.port!; listener.stop(true);
  url = `ws://127.0.0.1:${port}/rpc`;
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', ROOT_PASSWORD, '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await new Promise(done => setTimeout(done, 25)); }
  // 两个执行端各自一个连接；bootstrap 只做一次。
  dbA = new CompanyDatabase(config());
  await dbA.connect(); await dbA.bootstrap();
  dbB = new CompanyDatabase(config());
  await dbB.connect();
  // connect 只登录不选库，第二个连接需要显式 use。
  await dbB.db.use({ namespace: NAMESPACE, database: 'control_plane' });
  coreA = new SurrealCompanyCore(dbA); coreB = new SurrealCompanyCore(dbB);
  const admin = new LocalEnrollmentAdmin(dbA);
  gm = await admin.enroll('claim-gm', 'owner', ['execute', 'review', 'manage']);
  engA = await admin.enroll('claim-eng-a', 'engineering', ['execute', 'review']);
  engB = await admin.enroll('claim-eng-b', 'engineering', ['execute', 'review']);
});

afterAll(async () => {
  if (!dir) return;
  await dbA.close(); await dbB.close();
  server.kill(); await server.exited;
  rmSync(dir, { recursive: true, force: true });
});

run('任务认领：两台执行端并发认领同一 ready 任务，只有一个成功，另一个 already_claimed', async () => {
  await saveRoute(dbA.db, { type: 'claim-race', label: 'claim-race', executor_role: 'engineering', reviewer_role: 'qa', code: false, hold: false, enabled: true }, 'test');
  const task = await coreA.createTask(gm, { type: 'claim-race', title: '认领竞争任务', context: 'fixture', idempotencyKey: key() } as never);
  const results = await Promise.allSettled([coreA.claim(engA, task.id), coreB.claim(engB, task.id)]);
  const won = results.filter(r => r.status === 'fulfilled');
  const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect((lost[0]!.reason as { code?: string }).code).toBe('already_claimed');
  // 库中只有一条 claim 审计，任务的 fence 只前进一次。
  const [audits] = await dbA.db.query<[Array<{ actor: unknown }>]>(
    "SELECT actor FROM audit WHERE task = $t AND action = 'claim';", { t: new RecordId('task', task.id) });
  expect(audits).toHaveLength(1);
  const [rows] = await dbA.db.query<[Array<{ current_employee: string; fence: number }>]>(
    'SELECT current_employee, fence FROM task WHERE id = $t;', { t: new RecordId('task', task.id) });
  const winner = (won[0] as PromiseFulfilledResult<{ fence: number }>).value;
  expect(rows[0]!.fence).toBe(winner.fence);
});

run('outbound 消息认领：两个执行端并发 markSent 同一条消息，只有一个成功', async () => {
  await saveRoute(dbA.db, { type: 'claim-msg', label: 'claim-msg', executor_role: 'engineering', reviewer_role: 'qa', code: false, hold: false, enabled: true }, 'test');
  const task = await coreA.createTask(gm, { type: 'claim-msg', title: '消息认领任务', context: 'fixture', idempotencyKey: key() } as never);
  const [msgs] = await dbA.db.query<[Array<{ id: RecordId }>]>(
    "SELECT id FROM outbound_message WHERE task = $t AND step = 'execute';", { t: new RecordId('task', task.id) });
  const messageId = String(msgs[0]!.id.id);
  const storeA = new OutboundMessageStore(dbA.db), storeB = new OutboundMessageStore(dbB.db);
  const results = await Promise.allSettled([
    storeA.markSent(messageId, engA, 'body-a'),
    storeB.markSent(messageId, engB, 'body-b'),
  ]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect((lost?.reason as { code?: string }).code).toBe('conflict');
  const [rows] = await dbA.db.query<[Array<{ state: string; sent_to: string }>]>(
    'SELECT state, sent_to FROM $m;', { m: msgs[0]!.id });
  expect(rows[0]!.state).toBe('sent');
  expect([engA, engB]).toContain(rows[0]!.sent_to);
});

run('运维作业认领：两个执行端并发 drain 同一 queued 作业，opsCall 只执行一次', async () => {
  // 作业字段按 058：input 为 JSON 文本，task 为 task 记录（bootstrap 已应用 058，对象形状会被类型拒绝）。
  await dbA.db.query("CREATE ops_job:claim_race CONTENT { command: 'ops_info', input: '{}', actor_kind: 'agent', actor: 'agent-1', task: task:⟨task-claim⟩, state: 'queued', created_at: time::now() };");
  const calls: string[] = [];
  const deps = (name: string, db: CompanyDatabase): OpsJobDeps => ({
    db: db.db, runner: name, runnerOnlyCommands: new Set<string>(),
    opsCall: async () => { calls.push(name); return { ok: true, by: name }; },
    runnerOnly: async () => ({}), hostExec: async () => ({ exitCode: 0 }),
  });
  const a = new OpsJobRunner(deps('runner-a', dbA));
  const b = new OpsJobRunner(deps('runner-b', dbB));
  await Promise.all([a.drain(), b.drain()]);
  expect(calls).toHaveLength(1);
  const [rows] = await dbA.db.query<[Array<{ state: string; runner?: string }>]>('SELECT state, runner FROM ops_job:claim_race;');
  expect(rows[0]!.state).toBe('done');
  expect(rows[0]!.runner).toBe(calls[0]);
});

// D64: two independent DB connections, a dedicated synthetic definition, no remote identity.
run('D64: disabled existing task cannot claim; one seat, stable offer, current acceptance, deadline and closeout fencing', async()=>{
  const {ProjectStore}= await import('../src/projects.ts');
  const {DOT_DEF,DOT_PROVIDER,DOT_TYPE}=await import('../src/dot-lane.ts');
  await new ProjectStore(dbA.db).upsert({id:'surreal_ck',name:'fixture',repoPath:dir,release:'fixture',envs:[]});
  await saveRoute(dbA.db,{type:DOT_TYPE,label:'fixture',executor_role:'engineering',reviewer_role:'owner',code:false,hold:false,enabled:true},'fixture');
  const admin=new LocalEnrollmentAdmin(dbA);
  const employee='dot-fixture-a',employee2='dot-fixture-b', dot=await admin.enroll(employee,'engineering',['execute']),dot2=await admin.enroll(employee2,'engineering',['execute']);
  const def=new RecordId('employee_def',DOT_DEF);
  await dbA.db.query("CREATE $def SET role='engineering',provider=$p,model='default',enabled=false,max_instances=1; UPDATE $employees SET def=$def,provider=$p;",{def,p:DOT_PROVIDER,employees:[employee,employee2].map(id=>new RecordId('employee',id))});
  const make=()=>coreA.createTask(gm,{title:'fixture backup summary',context:'isolated',executorRole:'engineering',reviewerRole:'owner',type:DOT_TYPE,project:'surreal_ck',idempotencyKey:key()});
  const [a,b]=await Promise.all([make(),make()]);
  await expect(coreA.claim(dot,a.id)).rejects.toMatchObject({code:'forbidden'});
  await expect(coreA.claim(engA,a.id)).rejects.toMatchObject({code:'forbidden'});
  await dbA.db.query('UPDATE $def SET enabled=true',{def});
  // Neither role nor a healthy provider lets another engineering worker claim a D64 task.
  const taskRef = new RecordId('task', a.id);
  // The fixture is deliberately not a git repository: no D64 claim may allocate a tree.
  const withTrees = new SurrealCompanyCore(dbB, {worktrees:{opsRepo:dir}});
  const route = new RecordId('route', DOT_TYPE);
  const {Workforce} = await import('../src/workforce.ts');
  const wf = new Workforce(dbA);
  const gate = async () => (await wf.tasks()).find(task => task.id === a.id)?.dotRouteOpen;
  expect(await gate()).toBe(true);
  for (const provider of ['factory-droid', 'warp', 'devin-cloud']) {
    const name = 'fixture-' + provider;
    const other = await admin.enroll(name, 'engineering', ['execute']);
    await dbA.db.query('UPDATE $e SET provider=$provider;', {e: new RecordId('employee', name), provider});
    await expect(coreB.claim(other,a.id)).rejects.toMatchObject({code:'forbidden'});
    await expect(withTrees.claim(other,a.id)).rejects.toMatchObject({code:'forbidden'});
  }
  // Even with a stale open scheduler snapshot, claim must reread the live route.
  for (const patch of [{enabled:false}, {hold:true}, {code:true}, {reviewer_role:'qa'}, {executor_role:'qa'}, {next:'other'}]) {
    await dbA.db.query('UPDATE $route MERGE $patch;', {route,patch});
    expect(await gate()).toBe(false);
    await expect(coreB.claim(dot,a.id)).rejects.toMatchObject({code:'forbidden'});
    await saveRoute(dbA.db,{type:DOT_TYPE,label:'fixture',executor_role:'engineering',reviewer_role:'owner',code:false,hold:false,enabled:true},'fixture');
  }
  await dbA.db.query('DELETE $route;', {route});
  expect(await gate()).toBe(false);
  await expect(coreB.claim(dot,a.id)).rejects.toMatchObject({code:'forbidden'});
  expect((await dbA.db.query("SELECT state,fence,current_employee,delivery_id FROM ONLY $task;",{task:taskRef}))[0]).toEqual({state:'ready',fence:0});
  expect((await dbA.db.query("SELECT id FROM audit WHERE task=$task AND action='claim';",{task:taskRef}))[0]).toEqual([]);
  await saveRoute(dbA.db,{type:DOT_TYPE,label:'fixture',executor_role:'engineering',reviewer_role:'owner',code:false,hold:false,enabled:true},'fixture');
  const claim=await withTrees.claim(dot,a.id);
  expect(claim.worktree).toBeUndefined();
  await expect(coreB.claim(dot2,b.id)).rejects.toMatchObject({code:'already_claimed'});
  const proof={taskId:a.id,deliveryId:claim.deliveryId,fence:claim.fence,expectedVersion:claim.task.version};
  expect(await coreA.dotRound(dot,proof,'open')).toEqual({accepted:false,outcome:null});
  const task=new RecordId('task',a.id);
  const [before]=await dbA.db.query<[{nonce:string;deadline:number}]>('RETURN {nonce:$t.dot_offer.nonce,deadline:$t.dot_deadline}',{t:task});
  const bound={employee,delivery:claim.deliveryId,fence:claim.fence,sub:'machine-fixture'};
  await dbA.db.query('UPDATE $t SET mcp_outcome=$outcome;', {t:task,outcome:{...bound,kind:'submit',text:'isolated-receipt'}});
  expect(await coreA.dotRound(dot,proof,'read')).toEqual({accepted:false,outcome:null});
  await dbA.db.query('UPDATE $t SET dot_accept=$accept', {t:task,accept:{...bound,handle:'fixture'}});
  expect((await coreA.dotRound(dot,proof,'open')).outcome?.text).toBe('isolated-receipt');
  expect((await dbA.db.query('RETURN $t.dot_offer.nonce',{t:task}))[0]).toBe(before.nonce);
  await dbB.db.query('UPDATE $route SET enabled=false;', {route});
  await expect(coreA.dotRound(dot,proof,'read')).rejects.toThrow();
  await expect(coreA.mcpOutcome(dot,proof,'open')).rejects.toMatchObject({code:'forbidden'});
  const [message] = await dbA.db.query<[RecordId[]]>("SELECT VALUE id FROM outbound_message WHERE task=$task AND step='execute';",{task});
  const request = crypto.randomUUID();
  const input = {request,employee,task:a.id,kind:'spawn' as const,delivery:claim.deliveryId,
    fence:claim.fence,message:String(message[0]!.id),body:'fixture',bodyHash:'synthetic'};
  await expect(wf.beginDispatchAttempt(input)).rejects.toThrow();
  expect((await dbA.db.query('SELECT id FROM $attempt;', {attempt:new RecordId('dispatch_attempt',request)}))[0]).toEqual([]);
  await expect(coreA.heartbeat(dot,proof)).rejects.toMatchObject({code:'lease_expired'});
  await dbB.db.query('UPDATE $route SET enabled=true;', {route});
  expect(await wf.beginDispatchAttempt(input)).toBe(request);
  await wf.rejectDispatchAttempt(request,'synthetic no delivery');
  const heartbeat=await coreA.heartbeat(dot,proof);
  expect(Date.parse(heartbeat.leaseExpiresAt)).toBeLessThanOrEqual(before.deadline*1000);
  await expect(coreA.dotRound(dot,{...proof,fence:proof.fence+1},'read')).rejects.toThrow();
  await dbA.db.query('UPDATE $t SET dot_deadline=time::unix(time::now())-1', {t:task});
  await expect(coreA.heartbeat(dot,{...proof,expectedVersion:heartbeat.task.version})).rejects.toMatchObject({code:'lease_expired'});
  // Test the real shared business transition twice: idem returns the same version, not a second audit.
  await dbA.db.query('UPDATE $t SET lease_expires_at=time::unix(time::now())-1',{t:task});
  const next=await coreA.claim(dot2,b.id),proof2={taskId:b.id,deliveryId:next.deliveryId,fence:next.fence,expectedVersion:next.task.version};
  const evidence={text:'Synthetic backup receipt accepted in the isolated fixture.',idempotencyKey:'dot-retry-'+next.deliveryId};
  const once=await coreA.submit(dot2,proof2,evidence);
  const twice=await coreA.submit(dot2,proof2,evidence);
  expect(twice.version).toBe(once.version);
  expect((await dbA.db.query<[unknown[]]>("SELECT id FROM audit WHERE task=$t AND action='submit'",{t:new RecordId('task',b.id)}))[0]).toHaveLength(1);

});
