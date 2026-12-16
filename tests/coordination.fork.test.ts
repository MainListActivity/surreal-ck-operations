import { afterAll, beforeAll, expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { CoordinationDesk, coordinationRecord, readCoordinationSnapshot } from '../src/coordination.ts';
import { OutboundMessageStore } from '../src/outbound-messages.ts';
import { mcpPrincipalUpsert } from '../src/mcp-principals.ts';
import { handleCompanyMcp } from '../owner-end/src/mcp.ts';
import { keyFixture, signToken, testConfig, type KeyFixture } from '../owner-end/tests/_support.ts';

const run = test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS !== '1');
let server: ReturnType<typeof Bun.spawn>, company: CompanyDatabase, desk: CoordinationDesk;
let dir: string, port: number;
let keys: KeyFixture;
async function mcp(name: string, input: Record<string, unknown>, sub = subject, expired = false) {
  keys ??= await keyFixture('coordination-fixture');
  const resource = 'https://company.fixture.invalid/api/mcp';
  const token = await signToken(keys, { sub, ac: 'agent', rl: [], scope: 'company.work' },
    { audience: resource, ...(expired ? { expiresIn: Math.floor(Date.now() / 1000) - 60 } : {}) });
  const response = await handleCompanyMcp(new Request(resource, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
  }), { cfg: testConfig(), keys: keys.keys, sessions: {
    gateway: async () => {
      const db = new Surreal({ streaming: false });
      await db.connect(`ws://127.0.0.1:${port}/rpc`, { namespace: 'coordination_fixture', database: 'main',
        authentication: { username: 'root', password: 'coordination-fixture-only' } });
      return db;
    },
    owner: async () => { throw new Error('协调动作不许依赖老板登录'); },
  } as never });
  return { status: response.status, body: await response.json() as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } } };
}
async function start() {
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`,
    '--user', 'root', '--pass', 'coordination-fixture-only', '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  let ready = false;
  for (let n = 0; n < 160; n++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch { /* 等待本地 fork */ }
    await Bun.sleep(25);
  }
  if (!ready) throw new Error('公司 fork 未就绪');
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root',
    rootPassword: 'coordination-fixture-only', namespace: 'coordination_fixture', database: 'main' });
  await company.connect();
  await company.db.use({ namespace: 'coordination_fixture', database: 'main' });
  desk = new CoordinationDesk(company.db, subject);
}
const subject = 'synthetic-dots', seat = 'coordination';
const args = (more: Record<string, unknown> = {}) => ({ seat, session: 'session-a', expectedRevision: 0,
  handoff: '任务仍在执行，先读审计；不要中断员工。', requestKey: crypto.randomUUID(), ...more });
const unblock = (taskId: string, more: Record<string, unknown> = {}) => ({ taskId, seat, session: 'session-a',
  seatRevision: 1, expectedVersion: 3, reason: 'unclear_context', explanation: '工具调用参数不清',
  supplement: '使用公司工具并保留原需求，先阅读 task.md。', references: ['synthetic:tool-contract'],
  requestKey: crypto.randomUUID(), ...more });

async function seed(more: Record<string, unknown> = {}, block = true): Promise<string> {
  const id = crypto.randomUUID();
  await company.db.query(`CREATE $task CONTENT $content;
    IF $block { CREATE audit CONTENT { task: $task, actor: employee:synthetic, action: 'block',
      evidence: '缺少调用参数说明', version: 3, at: time::now() } };`, {
    task: new RecordId('task', id), block, content: { title: '合成协调夹具', context: '合成需求',
      state: 'blocked', blocked_to: 'owner', resume_state: 'doing', executor_role: 'engineering',
      reviewer_role: 'qa', kind: 'task', version: 3, fence: 1, project: new RecordId('project', 'coordination_test'), ...more },
  });
  return id;
}
beforeAll(async () => {
  if (process.env.RUN_COORDINATION_FORK_TESTS !== '1') return;
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  port = socket.port!;
  socket.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'coordination-fork-'));
  await start();
  await company.bootstrap();
  await mcpPrincipalUpsert(company.db, { sub: subject, providers: ['company-coordinator'], enabled: true, label: '合成协调身份' },
    { subject, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering'] });
}, 60000);
afterAll(async () => { await company?.close(); server?.kill(); await server?.exited; if (dir) rmSync(dir, { recursive: true, force: true }); });

run('AC2：真实 CAS 首次登记、幂等重放、新会话交接、并发接管只有一个胜出', async () => {
  const input = args();
  expect(await desk.takeover(input)).toMatchObject({ revision: 1, session: 'session-a' });
  expect(await desk.takeover(input)).toMatchObject({ revision: 1 });
  const before = await seed({ state: 'doing', current_employee: 'synthetic-worker', delivery_id: 'delivery',
    lease_expires_at: Math.floor(Date.now() / 1000) + 600 });
  const take = (session: string) => desk.takeover(args({ seat: 'racing', session }));
  const outcomes = await Promise.allSettled([take('session-b'), take('session-c')]);
  expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter(o => o.status === 'rejected')).toHaveLength(1);
  const moved = await desk.takeover(args({ expectedRevision: 1, session: 'session-next', handoff: '前任留下的具体待办：继续复验工具回执。' }));
  expect(moved).toMatchObject({ revision: 2, session: 'session-next' });
  const next = await new CoordinationDesk(company.db, subject).seat(seat);
  expect(next.current?.handoff).toContain('具体待办');
  expect(next.history).toHaveLength(2);
  await expect(desk.takeover(input)).rejects.toMatchObject({ code: 'conflict' });
  await expect(desk.takeover(args({ expectedRevision: 1 }))).rejects.toMatchObject({ code: 'conflict' });
  expect(await company.db.select(new RecordId('task', before))).toMatchObject({ state: 'doing', current_employee: 'synthetic-worker', delivery_id: 'delivery' });
  await desk.takeover(args({ expectedRevision: 2 }));
});

run('缺工具与经核验模型限制分类：未经核验不得写入，真实机器证据可引用且可复盘', async () => {
  const special = 'synthetic-reason-check';
  await mcpPrincipalUpsert(company.db, { sub: special, providers: ['company-coordinator'], enabled: true, label: '分类验证' },
    { subject: special, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering'] });
  const reasons = new CoordinationDesk(company.db, special);
  await reasons.takeover(args({ seat: 'reason' }));
  const missing = await seed();
  expect(await reasons.unblock(unblock(missing, { seat: 'reason', reason: 'missing_tool' }))).toMatchObject({ reason: 'missing_tool' });
  const id = await seed(), verification = crypto.randomUUID();
  const input = unblock(id, { seat: 'reason', reason: 'verified_model_limit', verification });
  await company.db.query(`CREATE $record CONTENT { task: $task, ac_id: 'AC-model-probe', kind: 'machine', sha: $sha,
    evidence_type: 'probe', source: { coordination_reason: 'model_capability' }, verified: false, verifier: 'fixture-verifier',
    actor: 'fixture-independent-check', at: time::now(), criteria_version: 1, task_version: 3, digest: $digest };`,
  { record: new RecordId('acceptance_evidence', verification), task: new RecordId('task', id), sha: 'a'.repeat(40), digest: crypto.randomUUID() });
  await expect(reasons.unblock(input)).rejects.toMatchObject({ code: 'forbidden' });
  expect(await reasons.resolutions(id)).toHaveLength(0);
  await company.db.query('UPDATE ONLY $record SET verified = true;', { record: new RecordId('acceptance_evidence', verification) });
  expect(await reasons.unblock(input)).toMatchObject({ reason: 'verified_model_limit', afterVersion: 4 });
  expect(await reasons.resolutions(id)).toHaveLength(1);
});

run('AC3/4：真实阻塞原子恢复且重复不多写，下一棒读具体补充，完成后只读复盘', async () => {
  const id = await seed();
  const input = unblock(id, { seatRevision: 3 });
  const result = await desk.unblock(input);
  expect(result).toMatchObject({ task: new RecordId('task', id), subject, reason: 'unclear_context',
    beforeVersion: 3, afterVersion: 4, beforeState: 'blocked', afterState: 'doing' });
  expect(result.at).toBeDefined();
  expect(await desk.unblock(input)).toEqual(result);
  expect(await desk.resolutions(id)).toHaveLength(1);
  await expect(desk.unblock({ ...input, supplement: '同键篡改正文' })).rejects.toMatchObject({ code: 'conflict' });
  const prompt = await new OutboundMessageStore(company.db).promptTask(id);
  expect(prompt.answer?.reply).toBe(input.supplement);
  expect(prompt.answer?.source).toBe('coordination');
  await company.db.query("UPDATE $task SET state = 'done', version = 5;", { task: new RecordId('task', id) });
  expect(await desk.resolutions(id)).toHaveLength(1);
  await expect(desk.unblock(unblock(id, { seatRevision: 3, expectedVersion: 5 }))).rejects.toMatchObject({ code: 'conflict' });
  const view = await readCoordinationSnapshot(company.db);
  expect(view.tasks.find(t => t.id === id)?.stage).toBe('unknown');
});

run('AC3：审计失败则任务与复盘一起回滚；并发相同提交只落一条真实事实', async () => {
  const id = await seed();
  await company.db.query(`DEFINE EVENT coordination_fixture_rollback ON TABLE audit WHEN $after.action = 'coordination_unblock'
    THEN { THROW 'synthetic audit write failure' };`);
  const input = unblock(id, { seatRevision: 3 });
  await expect(desk.unblock(input)).rejects.toBeDefined();
  expect(await company.db.select(new RecordId('task', id))).toMatchObject({ state: 'blocked', version: 3 });
  expect(await desk.resolutions(id)).toHaveLength(0);
  await company.db.query('REMOVE EVENT coordination_fixture_rollback ON TABLE audit;');
  const results = await Promise.allSettled([desk.unblock(input), desk.unblock(input)]);
  expect(results.some(r => r.status === 'fulfilled')).toBe(true);
  expect(await desk.unblock(input)).toMatchObject({ afterVersion: 4 });
  expect(await desk.resolutions(id)).toHaveLength(1);
});

run('AC1：实际数据库独立验收与活动投影，不将自报或未知当完成', async () => {
  const id = await seed({ state: 'done', submitted_by: 'worker', accepted_by: 'qa-reader' }, false);
  await company.db.query(`CREATE audit CONTENT { task: $task, actor: employee:⟨qa-reader⟩,
    action: 'accept', version: 3, at: time::now() };
    CREATE audit CONTENT { task: $task, actor: employee:worker, action: 'checkpoint', evidence: '自报 100%', version: 2, at: time::now() };`,
  { task: new RecordId('task', id) });
  const view = await desk.snapshot();
  expect(view.tasks.find(t => t.id === id)).toMatchObject({ stage: 'accepted', percent: null, acceptance: { actor: 'qa-reader' },
    selfReport: { text: '自报 100%' } });
  const active = await seed({ state: 'doing', current_employee: 'worker', lease_expires_at: Math.floor(Date.now() / 1000) + 60 }, false);
  await company.db.query(`CREATE agent_activity CONTENT { task: $task, employee: 'worker',
    activity: { state: 'running', lastActivityAt: $now }, expires_at: time::now() + 1m };`,
  { task: new RecordId('task', active), now: Date.now() });
  expect((await desk.snapshot()).tasks.find(t => t.id === active)).toMatchObject({
    holder: 'worker', lease: 'active', activity: { action: 'agent_activity', text: 'running' }, percent: null,
  });
});

run('AC2/4：fork 进程重启后新连接仍能取回席位和不可重复的实际解阻事实', async () => {
  const id = await seed();
  const input = unblock(id, { seatRevision: 3 });
  const prior = await desk.unblock(input);
  const oldSeat = await desk.seat(seat);
  await company.close(); server.kill(); await server.exited;
  await start();
  expect(await desk.seat(seat)).toEqual(oldSeat);
  expect(await desk.resolutions(id)).toEqual([prior]);
  expect(await desk.unblock(input)).toEqual(prior);
  expect(await desk.resolutions(id)).toHaveLength(1);
}, 20000);

run('真实拒绝：无阻塞审计、活租约、越项目、生产关口、旧席位均无虚假解阻记录', async () => {
  const cases = [
    await seed({}, false),
    await seed({ current_employee: 'synthetic-worker', lease_expires_at: Math.floor(Date.now() / 1000) + 600 }),
    await seed({ project: new RecordId('project', 'other') }),
    await seed({ kind: 'release' }),
  ];
  for (const id of cases) {
    await expect(desk.unblock(unblock(id, { seatRevision: 3 }))).rejects.toBeDefined();
    expect(await company.db.select(new RecordId('task', id))).toMatchObject({ state: 'blocked', version: 3 });
  }
  const id = await seed();
  await expect(desk.unblock(unblock(id, { seatRevision: 1 }))).rejects.toMatchObject({ code: 'conflict' });
  await expect(desk.unblock(unblock(id, { seatRevision: 3, reason: 'verified_model_limit' }))).rejects.toMatchObject({ code: 'forbidden' });
  expect(await desk.resolutions(id)).toHaveLength(0);
  await company.db.query("CREATE protected_command:coordination_fixture CONTENT { command: 'reply', owner_only: true, updated_by: 'synthetic-owner' };");
  await expect(desk.unblock(unblock(id, { seatRevision: 3 }))).rejects.toMatchObject({ code: 'forbidden' });
  await company.db.query('DELETE protected_command:coordination_fixture;');
});

run('正式 MCP：老板退出后仍独立读进度、交接、解阻和复盘，调用主体与任务可查回', async () => {
  const takeover = await mcp('coordination_takeover', args({ seat: 'mcp' }));
  expect(takeover.body.result.isError).toBeUndefined();
  expect(takeover.body.result.structuredContent).toMatchObject({ revision: 1 });
  const id = await seed();
  const input = unblock(id, { seat: 'mcp' });
  const result = await mcp('coordination_unblock', input);
  expect(result.body.result.isError).toBeUndefined();
  expect(result.body.result.structuredContent).toMatchObject({ subject, afterVersion: 4 });
  const replay = await mcp('coordination_unblock', input);
  expect(replay.body.result.isError).toBeUndefined();
  expect(await desk.resolutions(id)).toHaveLength(1);
  const progress = await mcp('coordination_progress', {});
  expect(progress.body.result.isError).toBeUndefined();
  expect((progress.body.result.structuredContent?.tasks as Array<{ id: string }>).some(t => t.id === id)).toBe(true);
  const review = await mcp('coordination_resolutions', { taskId: id });
  expect(review.body.result.isError).toBeUndefined();
  const [[audit]] = await company.db.query<[Array<{ actor: string; task: RecordId }>]>(
    "SELECT actor, task FROM ops_audit WHERE command = 'mcp.coordination_unblock' AND outcome = 'ok' ORDER BY at DESC LIMIT 1;");
  expect(audit).toMatchObject({ actor: subject, task: new RecordId('task', id) });
  expect((await mcp('coordination_progress', {}, 'ordinary-worker')).body.result.isError).toBe(true);
  expect((await mcp('coordination_progress', {}, subject, true)).status).toBe(401);
  expect((await mcp('company_landscape', {})).body.result.isError).toBe(true);
  expect((await mcp('task_review', { taskId: id, verdict: 'pass', findings: '协调席不得伪装独立 QA 完成验收签署。' })).body.result.isError).toBe(true);
});

run('未知分类不归罪模型；未授权和已撤销主体不能读取或写入', async () => {
  const id = await seed();
  expect(await desk.unblock(unblock(id, { seatRevision: 3, reason: 'unknown' }))).toMatchObject({ reason: 'unknown' });
  await expect(new CoordinationDesk(company.db, 'ordinary-worker').snapshot()).rejects.toMatchObject({ code: 'forbidden' });
  const scoped = await desk.snapshot();
  expect(scoped.tasks.some(t => t.project === 'other')).toBe(false);
  await mcpPrincipalUpsert(company.db, { sub: subject, providers: ['company-coordinator'], enabled: false, label: '已撤销' });
  await expect(desk.takeover(args({ expectedRevision: 3 }))).rejects.toMatchObject({ code: 'forbidden' });
  await expect(desk.snapshot()).rejects.toMatchObject({ code: 'forbidden' });
  expect((await mcp('coordination_progress', {})).body.result.isError).toBe(true);
});
