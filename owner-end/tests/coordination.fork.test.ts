import { afterAll, beforeAll, expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { CompanyDatabase } from '../../src/database.ts';
import { COORDINATION_LIVE_FIELDS, COORDINATION_TASK_FIELDS, CoordinationDesk, summarizeCoordinationCosts, buildCoordinationSnapshot, coordinationFactOf, coordinationLiveOf, coordinationTaskOf, readCoordinationSeats, readCoordinationSnapshot } from '../../src/coordination.ts';
import { OutboundMessageStore } from '../../src/outbound-messages.ts';
import { isoDateTimeOf } from '../../src/iso-time.ts';
import { mcpPrincipalUpsert } from '../../src/mcp-principals.ts';
import { SurrealCompanyCore } from '../../src/core.ts';
import { LocalEnrollmentAdmin } from '../../src/enrollment.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { latestAnswer } from '../../src/dispatcher/brief.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { keyFixture, signToken, testConfig, type KeyFixture } from './_support.ts';

const run = test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS !== '1');
let server: ReturnType<typeof Bun.spawn>, company: CompanyDatabase, desk: CoordinationDesk;
let dir: string, port: number;
let keys: KeyFixture;
function fixtureDeps(): McpDeps {
  return { cfg: testConfig(), keys: keys.keys, sessions: {
    gateway: async () => {
      const db = new Surreal({ streaming: false });
      await db.connect(`ws://127.0.0.1:${port}/rpc`, { namespace: 'coordination_fixture', database: 'main',
        authentication: { username: 'root', password: 'coordination-fixture-only' } });
      return db;
    },
    owner: async () => { throw new Error('协调动作不许依赖老板登录'); },
  } as never };
}
async function mcp(name: string, input: Record<string, unknown>, sub = subject, expired = false) {
  keys ??= await keyFixture('coordination-fixture');
  const resource = 'https://company.fixture.invalid/api/mcp';
  const token = await signToken(keys, { sub, ac: 'agent', rl: [], scope: 'company.work' },
    { audience: resource, ...(expired ? { expiresIn: Math.floor(Date.now() / 1000) - 60 } : {}) });
  const response = await handleCompanyMcp(new Request(resource, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
  }), fixtureDeps());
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
/** 毫秒 ISO：数据库 datetime 取回后的时间必须非空且可按时间排序；空串即回归。 */
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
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
  // 与根目录 bunfig 的 tests/host-preload.ts 相同：从 owner-end 目录单独运行时也要有执行端（enroll 计算口令哈希）。
  installNodeHost();
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  port = socket.port!;
  socket.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'coordination-fork-'));
  await start();
  await company.bootstrap();
  await company.db.query("UPSERT ONLY $p CONTENT { name: 'coordination_test', repo_path: 'fixture' };",
    { p: new RecordId('project', 'coordination_test') });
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
  // 同一主体逐棒复用：第二棒记录带上第一棒的交接原文，不只剩会话编号。
  expect(next.history.find(h => h.revision === 2)).toMatchObject({ session: 'session-next', previousSession: 'session-a',
    previousHandoff: '任务仍在执行，先读审计；不要中断员工。' });
  await expect(desk.takeover(input)).rejects.toMatchObject({ code: 'conflict' });
  await expect(desk.takeover(args({ expectedRevision: 1 }))).rejects.toMatchObject({ code: 'conflict' });
  expect(await company.db.select(new RecordId('task', before))).toMatchObject({ state: 'doing', current_employee: 'synthetic-worker', delivery_id: 'delivery' });
  await desk.takeover(args({ expectedRevision: 2 }));
});

run('协调席按签发主体隔离：另一主体读不到、也接续不了本席位，修订从零开始；历史只含本主体', async () => {
  const other = 'synthetic-dots-second';
  await mcpPrincipalUpsert(company.db, { sub: other, providers: ['company-coordinator'], enabled: true, label: '第二协调身份' },
    { subject: other, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering'] });
  const mine = await desk.seat(seat);
  expect(mine.current).toMatchObject({ revision: 3, session: 'session-a' });
  const second = new CoordinationDesk(company.db, other);
  expect(await second.seat(seat)).toEqual({ current: null, history: [] });
  expect(await second.takeover(args({ session: 'session-second', handoff: '第二身份的独立交接。' })))
    .toMatchObject({ revision: 1, subject: other, session: 'session-second' });
  const theirs = await second.seat(seat);
  expect(theirs.current).toMatchObject({ revision: 1, subject: other });
  expect(theirs.history.every(h => h.subject === other)).toBe(true);
  expect(theirs.history.some(h => h.handoff.includes('具体待办'))).toBe(false);
  expect(await desk.seat(seat)).toEqual(mine);
  const all = await readCoordinationSeats(company.db);
  expect(all.map(s => `${s.subject}:${s.seat}:${s.revision}`)).toEqual(expect.arrayContaining([`${subject}:${seat}:3`, `${other}:${seat}:1`]));
  expect(all.every(s => ISO_MS.test(s.at))).toBe(true);
});

run('缺工具分类可用；模型能力归因没有可信探针时一律拒绝，自报与任意证据行都不能通过', async () => {
  const special = 'synthetic-reason-check';
  await mcpPrincipalUpsert(company.db, { sub: special, providers: ['company-coordinator'], enabled: true, label: '分类验证' },
    { subject: special, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering'] });
  const reasons = new CoordinationDesk(company.db, special);
  await reasons.takeover(args({ seat: 'reason' }));
  const missing = await seed();
  expect(await reasons.unblock(unblock(missing, { seat: 'reason', reason: 'missing_tool' }))).toMatchObject({ reason: 'missing_tool' });
  const bare = await seed();
  await expect(reasons.unblock(unblock(bare, { seat: 'reason', reason: 'verified_model_limit' }))).rejects.toMatchObject({ code: 'forbidden' });
  expect(await company.db.select(new RecordId('task', bare))).toMatchObject({ state: 'blocked', version: 3 });
  const forge = async (source: Record<string, unknown>, verifier = 'github-actions') => {
    const id = await seed(), verification = crypto.randomUUID();
    await company.db.query(`CREATE $record CONTENT { task: $task, ac_id: 'AC-model-probe', kind: 'machine', sha: $sha,
      evidence_type: 'probe', source: $source, verified: true, verifier: $verifier,
      actor: 'fixture-independent-check', at: time::now(), criteria_version: 1, task_version: 3, digest: $digest };`,
    { record: new RecordId('acceptance_evidence', verification), task: new RecordId('task', id), sha: 'a'.repeat(40),
      source, verifier, digest: crypto.randomUUID() });
    return { id, verification };
  };
  // 自称的 coordination_reason，或真实 node-packed 探针附带自称字段：都没有可信模型能力探针种类，必须拒绝。
  for (const source of [{ coordination_reason: 'model_capability' },
    { provider: 'github-actions', probe: { kind: 'node-packed', probeVersion: 'acceptance-probe/2' }, coordination_reason: 'model_capability' }]) {
    const { id, verification } = await forge(source);
    await expect(reasons.unblock(unblock(id, { seat: 'reason', reason: 'verified_model_limit', verification }))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await reasons.resolutions(id)).toHaveLength(0);
  }
  // 测试注入一个可信探针种类：只有探针产出的形状（adapter 来源、核验方为 github-actions）才能通过；自报核验方不行。
  const trusted = new CoordinationDesk(company.db, special, ['fixture-model-probe']);
  const shaped = await forge({ provider: 'github-actions', probe: { kind: 'fixture-model-probe', probeVersion: 'acceptance-probe/2' } });
  expect(await trusted.unblock(unblock(shaped.id, { seat: 'reason', reason: 'verified_model_limit', verification: shaped.verification })))
    .toMatchObject({ reason: 'verified_model_limit', afterVersion: 4 });
  expect(await trusted.resolutions(shaped.id)).toHaveLength(1);
  const selfVerified = await forge({ provider: 'github-actions', probe: { kind: 'fixture-model-probe', probeVersion: 'acceptance-probe/2' } }, 'self-declared');
  await expect(trusted.unblock(unblock(selfVerified.id, { seat: 'reason', reason: 'verified_model_limit', verification: selfVerified.verification })))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect(await trusted.resolutions(selfVerified.id)).toHaveLength(0);
});

run('AC3/4：真实阻塞原子恢复且重复不多写，下一棒读具体补充，完成后只读复盘', async () => {
  const id = await seed();
  const input = unblock(id, { seatRevision: 3 });
  const result = await desk.unblock(input);
  expect(result).toMatchObject({ task: new RecordId('task', id), subject, reason: 'unclear_context',
    beforeVersion: 3, afterVersion: 4, beforeState: 'blocked', afterState: 'doing' });
  expect(result.at).toMatch(ISO_MS);
  expect(await desk.unblock(input)).toEqual(result);
  expect(await desk.resolutions(id)).toHaveLength(1);
  await expect(desk.unblock({ ...input, supplement: '同键篡改正文' })).rejects.toMatchObject({ code: 'conflict' });
  const prompt = await new OutboundMessageStore(company.db).promptTask(id);
  expect(prompt.answer?.reply).toBe(input.supplement);
  expect(prompt.answer?.source).toBe('coordinator');
  await company.db.query("UPDATE $task SET state = 'done', version = 5;", { task: new RecordId('task', id) });
  expect(await desk.resolutions(id)).toHaveLength(1);
  await expect(desk.unblock(unblock(id, { seatRevision: 3, expectedVersion: 5 }))).rejects.toMatchObject({ code: 'conflict' });
  const view = await readCoordinationSnapshot(company.db, { kind: 'owner' });
  expect(view.tasks.find(t => t.id === id)?.stage).toBe('unaccepted');
});

run('解阻后下一棒认领：认领交接窗口带上协调席补充，作为上一轮答复交给新一棒', async () => {
  const next = await new LocalEnrollmentAdmin(company).enroll('coord-next-eng', 'engineering', ['execute', 'review']);
  const id = await seed();
  const input = unblock(id, { seatRevision: 3 });
  await desk.unblock(input);
  const claim = await new SurrealCompanyCore(company).claim(next, id);
  expect(claim.history.map(entry => entry.action)).toEqual(expect.arrayContaining(['block', 'coordination_unblock']));
  expect(latestAnswer(claim.history)).toEqual({ blocker: '缺少调用参数说明', reply: input.supplement, source: 'coordinator' });
});

run('MCP 解阻后重算草稿：未发出的执行草稿正文带上协调席补充，复核草稿不带', async () => {
  const gm = await new LocalEnrollmentAdmin(company).enroll('coord-draft-gm', 'owner', ['execute', 'review', 'manage']);
  const created = await new SurrealCompanyCore(company).createTask(gm, { title: '协调草稿夹具', context: '合成需求',
    executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: crypto.randomUUID() } as never);
  const task = new RecordId('task', created.id);
  // core.createTask 只建任务卡；执行与复核草稿与派工一样由 createTaskDrafts 生成（composed 标记，之后才随任务卡重算）。
  const seeded = await new OutboundMessageStore(company.db).createTaskDrafts(created.id, 'engineering', 'qa', false);
  expect(seeded.map(draft => draft.step).sort()).toEqual(['execute', 'review']);
  const version = (await company.db.select<{ version: number }>(task))!.version;
  await company.db.query(`UPDATE $task SET project = $project, state = 'blocked', blocked_to = 'owner', resume_state = 'doing',
      current_employee = NONE, lease_expires_at = NONE, dispatch_attempt = NONE;
    CREATE audit CONTENT { task: $task, actor: employee:⟨synthetic-draft⟩, action: 'block', evidence: '缺少调用参数说明',
      version: $version, at: time::now() };`, { task, project: new RecordId('project', 'coordination_test'), version });
  await desk.takeover(args({ seat: 'draft' }));
  const input = unblock(created.id, { seat: 'draft', seatRevision: 1, expectedVersion: version });
  const result = await mcp('coordination_unblock', input);
  expect(result.body.result.isError).toBeUndefined();
  const [drafts] = await company.db.query<[Array<{ step: string; state: string; body: string; answer_lead?: string }>]>(
    'SELECT step, state, body, answer_lead FROM outbound_message WHERE task = $task;', { task });
  const execute = drafts.find(draft => draft.step === 'execute');
  expect(execute).toMatchObject({ state: 'draft' });
  expect(execute!.body).toContain(input.supplement);
  expect(execute!.answer_lead).toContain('协调席答复');
  expect(drafts.find(draft => draft.step === 'review')?.body ?? '').not.toContain(input.supplement);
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
  expect(view.tasks.find(t => t.id === id)).toMatchObject({ stage: 'accepted', acceptance: { actor: 'qa-reader' },
    selfReport: { text: '自报 100%' } });
  const clock = Math.floor(Date.now() / 1000) - 300;
  const active = await seed({ state: 'doing', current_employee: 'worker', lease_expires_at: Math.floor(Date.now() / 1000) + 60, progress_at: clock }, false);
  await company.db.query(`CREATE agent_activity CONTENT { task: $task, employee: 'worker',
    activity: { state: 'running', lastActivityAt: $now }, expires_at: time::now() + 1m };`,
  { task: new RecordId('task', active), now: Date.now() });
  // 运行中：最近进展取当前负责人的运行时活动（比领取更新）；调度时钟陈旧不等于没有进展。
  const running = (await desk.snapshot()).tasks.find(t => t.id === active);
  expect(running).toMatchObject({ holder: 'worker', lease: 'active', progressAt: new Date(clock * 1000).toISOString(),
    progress: { action: 'agent_activity', actor: 'worker' }, activity: { action: 'agent_activity', observed: { state: 'running' } } });
  expect(running?.progress?.at).toMatch(ISO_MS);
});

run('老板视图按项目过滤：省略即全部项目；所选项目只含其任务，范围写进快照；空列表拒绝', async () => {
  const mine = await seed({ state: 'doing', current_employee: 'synthetic-scope', lease_expires_at: Math.floor(Date.now() / 1000) + 600 }, false);
  const elsewhere = await seed({ project: new RecordId('project', 'other') }, false);
  const all = await readCoordinationSnapshot(company.db, { kind: 'owner' });
  expect(all.scope).toEqual({ kind: 'owner', projects: 'all' });
  expect(all.tasks.some(t => t.id === mine)).toBe(true);
  expect(all.tasks.some(t => t.id === elsewhere)).toBe(true);
  const only = await readCoordinationSnapshot(company.db, { kind: 'owner', projects: ['coordination_test'] });
  expect(only.scope).toEqual({ kind: 'owner', projects: ['coordination_test'] });
  expect(only.tasks.some(t => t.id === mine)).toBe(true);
  expect(only.tasks.some(t => t.id === elsewhere)).toBe(false);
  expect(only.tasks.every(t => t.project === 'coordination_test')).toBe(true);
  await expect(readCoordinationSnapshot(company.db, { kind: 'owner', projects: [] })).rejects.toMatchObject({ code: 'invalid' });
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
  // MCP 解阻与直接调用共用同一事务；下一次派工读到的答复来源仍是协调席。
  expect((await new OutboundMessageStore(company.db).promptTask(id)).answer).toMatchObject({ reply: input.supplement, source: 'coordinator' });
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

run('SQL 快照与对全部审计和活动事实的完整重放一致；同一时间戳的乱序事实不改变结果；时间先于版本定序', async () => {
  const clock = Math.floor(Date.now() / 1000) - 60;
  const id = await seed({ state: 'doing', current_employee: 'synthetic-replay', delivery_id: 'replay', version: 6,
    lease_expires_at: Math.floor(Date.now() / 1000) + 600, progress_at: clock }, false);
  const at = '2020-01-01T00:00:00.000Z';
  await company.db.query(`CREATE audit CONTENT { task: $task, actor: employee:⟨synthetic-replay⟩, action: 'checkpoint',
      evidence: '同时间戳旧版本自报', version: 4, at: <datetime>$at };
    CREATE audit CONTENT { task: $task, actor: employee:⟨synthetic-replay⟩, action: 'checkpoint',
      evidence: '同时间戳新版本自报', version: 6, at: <datetime>$at };
    CREATE audit CONTENT { task: $task, actor: employee:⟨synthetic-replay⟩, action: 'claim', version: 5, at: <datetime>$at };
    CREATE audit CONTENT { task: $task, actor: employee:⟨synthetic-replay⟩, action: 'checkpoint',
      evidence: '更早时间的更高版本自报', version: 9, at: <datetime>$earlier };
    CREATE agent_activity CONTENT { task: $task, employee: 'synthetic-replay', activity: { state: 'running', lastActivityAt: $now },
      expires_at: time::now() + 1m };`,
  { task: new RecordId('task', id), at, earlier: '2019-06-01T00:00:00.000Z', now: Date.now() });
  const now = Date.now();
  const scope = { kind: 'owner', projects: 'all' } as const;
  const taskKey = (value: unknown) => value instanceof RecordId ? String(value.id) : String(value);
  const fromSql = await readCoordinationSnapshot(company.db, { kind: 'owner' }, now);
  const [taskRows] = await company.db.query<[Array<Record<string, unknown>>]>(`SELECT ${COORDINATION_TASK_FIELDS} FROM task;`);
  const [auditRows] = await company.db.query<[Array<Record<string, unknown>>]>(
    'SELECT id, task, action, actor, version, at, evidence FROM audit;');
  const [liveRows] = await company.db.query<[Array<Record<string, unknown>>]>(
    `SELECT task, ${COORDINATION_LIVE_FIELDS} FROM agent_activity WHERE expires_at > $now;`, { now: new Date(now) });
  const facts = [
    ...(auditRows ?? []).map(row => coordinationFactOf(taskKey(row.task), row)),
    ...(liveRows ?? []).flatMap(row => { const fact = coordinationLiveOf(taskKey(row.task), row); return fact ? [fact] : []; }),
  ];
  const tasks = (taskRows ?? []).map(coordinationTaskOf);
  // SQL 快照还读取成本和处理原因。用独立全表读取补全相同的重放输入。
  const [costs, resolutions] = await company.db.query<[
    Array<{ task: unknown; cost: Record<string, unknown> }>,
    Array<{ task: unknown; reason: string }>,
  ]>("SELECT task, cost FROM task_cost; SELECT task, reason FROM company_meta WHERE kind = 'coordination_resolution';");
  const replayWithCosts = (events: typeof facts) => {
    const snapshot = buildCoordinationSnapshot(tasks, events, now, scope);
    for (const row of snapshot.tasks) {
      const cost = costs.find(item => taskKey(item.task) === row.id)?.cost;
      if (cost) {
        row.task_cost = cost;
        row.elapsed_seconds = typeof cost.elapsedSeconds === 'number' ? cost.elapsedSeconds : null;
      }
      for (const item of resolutions.filter(item => taskKey(item.task) === row.id)) {
        const reason = item.reason ?? 'unknown';
        row.block_reasons[reason] = (row.block_reasons[reason] ?? 0) + 1;
      }
    }
    snapshot.cost_summary = summarizeCoordinationCosts(snapshot.tasks);
    return snapshot;
  };
  const replay = replayWithCosts(facts);
  expect(fromSql).toEqual(replay);
  expect(replayWithCosts([...facts].reverse())).toEqual(replay);
  // 时间先于版本：较早时间的版本 9 不胜出；同一时间的版本 6 胜出；运行时活动更晚，成为最近进展。
  expect(fromSql.tasks.find(t => t.id === id)).toMatchObject({ holder: 'synthetic-replay', lease: 'active',
    progressAt: new Date(clock * 1000).toISOString(), progress: { action: 'agent_activity' }, activity: { action: 'agent_activity' },
    selfReport: { text: '同时间戳新版本自报', current: true, version: 6, at } });
  // 每条投影事实的时间都是毫秒 ISO，不得为空串。
  for (const row of fromSql.tasks) for (const event of [row.progress, row.activity, row.selfReport, row.acceptance]) {
    if (event) expect(event.at).toMatch(ISO_MS);
  }
});


run('协调席可控新建：授权项目与显式岗位内建就绪普通工单；幂等重放、同键异内容冲突、范围与保留边界拒绝', async () => {
  const creator = 'synthetic-create-check';
  await mcpPrincipalUpsert(company.db, { sub: creator, providers: ['company-coordinator'], enabled: true, label: '新建验证' },
    { subject: creator, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering', 'qa'] });
  const make = new CoordinationDesk(company.db, creator);
  const requestKey = crypto.randomUUID();
  const input = { project: 'coordination_test', title: '合成新建工单', context: '在授权范围内新建一张普通工单',
    executorRole: 'engineering', reviewerRole: 'qa', requirement: '只读检查', acceptanceText: '有审计记录', requestKey };
  const created = await make.create(input);
  expect(created).toMatchObject({ project: 'coordination_test', executorRole: 'engineering', reviewerRole: 'qa', state: 'ready', version: 1 });
  expect(created.model).toBeUndefined();
  const taskId = String(created.taskId).replace(/^task:/, '');
  expect(await make.create(input)).toEqual(created);
  const [same] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT id FROM task WHERE title = '合成新建工单';");
  expect(same).toHaveLength(1);
  await expect(make.create({ ...input, title: '同键另一张工单' })).rejects.toMatchObject({ code: 'conflict' });
  const [audits] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT action, version FROM audit WHERE task = $task AND action = 'coordination_create';", { task: new RecordId('task', taskId) });
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ action: 'coordination_create', version: 1 });
  await expect(make.create({ ...input, project: 'another_project', requestKey: crypto.randomUUID() })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(make.create({ ...input, executorRole: 'cs', requestKey: crypto.randomUUID() })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(make.create({ ...input, reviewerRole: 'owner', requestKey: crypto.randomUUID() })).rejects.toMatchObject({ code: 'forbidden' });
  const [still] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT id FROM task WHERE title = '合成新建工单';");
  expect(still).toHaveLength(1);
});

run('coordination_create.model：允许 auto/deepseek-v4.1-flash 落库与回执；非法/未批准 route 拒绝；同键不同 model 冲突；无参数旧行为不变', async () => {
  const creator = 'synthetic-model-pin';
  await mcpPrincipalUpsert(company.db, { sub: creator, providers: ['company-coordinator'], enabled: true, label: '模型 pin 验证' },
    { subject: creator, enabled: true, projects: ['coordination_test'], tasks: [], roles: ['engineering', 'qa'] });
  const make = new CoordinationDesk(company.db, creator);
  const pin = 'auto/deepseek-v4.1-flash';
  const requestKey = crypto.randomUUID();
  const input = { project: 'coordination_test', title: '合成低价路由工单', context: '验证 model 落库与幂等',
    executorRole: 'engineering', reviewerRole: 'qa', requestKey, model: pin };
  const created = await make.create(input);
  expect(created).toMatchObject({ project: 'coordination_test', state: 'ready', version: 1, model: pin });
  const taskId = String(created.taskId).replace(/^task:/, '');
  const row = await company.db.select<Record<string, unknown>>(new RecordId('task', taskId));
  expect(row).toMatchObject({ model: pin });
  expect(await make.create(input)).toEqual(created);
  await expect(make.create({ ...input, model: undefined })).rejects.toMatchObject({ code: 'conflict' });
  await expect(make.create({ ...input, model: 'group/sck-haiku', requestKey: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: 'invalid' });
  await expect(make.create({ ...input, model: '', requestKey: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: 'invalid' });
  await expect(make.create({ ...input, model: 'grok-4.5', requestKey: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: 'invalid' });
  const plain = await make.create({
    project: 'coordination_test', title: '合成无 model 工单', context: '默认不传 model',
    executorRole: 'engineering', reviewerRole: 'qa', requestKey: crypto.randomUUID(),
  });
  expect(plain.model ?? null).toBeNull();
  const plainRow = await company.db.select<Record<string, unknown>>(new RecordId('task', String(plain.taskId).replace(/^task:/, '')));
  expect(plainRow?.model ?? null).toBeNull();
  const mcpOk = await mcp('coordination_create', {
    project: 'coordination_test', title: 'MCP 低价路由工单', context: '正式 MCP 入口',
    executorRole: 'engineering', reviewerRole: 'qa', model: pin, requestKey: crypto.randomUUID(),
  }, creator);
  expect(mcpOk.body.result.isError).toBeUndefined();
  expect(mcpOk.body.result.structuredContent).toMatchObject({ model: pin, state: 'ready' });
  const mcpBad = await mcp('coordination_create', {
    project: 'coordination_test', title: 'MCP 非法路由', context: '应被 schema 拒绝',
    executorRole: 'engineering', reviewerRole: 'qa', model: 'group/sck-haiku', requestKey: crypto.randomUUID(),
  }, creator);
  expect(mcpBad.body.result.isError).toBe(true);
});

run('正式 MCP 的 code=true 仅授权项目可写，固定仓库并保留验收基线；撤权即时生效', async () => {
  const creator = 'synthetic-code-coordinator';
  const project = 'coordination_code_test';
  const repo = '/fixture/coordination-authorized-repo';
  const principal = { sub: creator, providers: ['company-coordinator'], enabled: true, label: '测试代码授权' };
  const grant = { subject: creator, enabled: true, projects: [project, 'coordination_test'], tasks: [], roles: ['engineering', 'qa'] };
  const gate = new RecordId('company_meta', 'acceptance_gate');
  const priorGate = await company.db.select<Record<string, unknown>>(gate);
  await company.db.query("UPSERT ONLY $p CONTENT { name: 'coordination_code_test', repo_path: $repo };",
    { p: new RecordId('project', project), repo });
  const input = { project, title: '合成窄代码工单', context: '仅验证项目绑定与有权代码工单的审计',
    executorRole: 'engineering', reviewerRole: 'qa', requirement: '仅在任务分支修改一条合成文案',
    acceptanceText: '真实自测报告与同 commit CI，交独立 QA', code: true, requestKey: crypto.randomUUID() };
  const desk = new CoordinationDesk(company.db, creator);
  try {
    await mcpPrincipalUpsert(company.db, principal, grant);
    await expect(desk.create(input)).rejects.toMatchObject({ code: 'forbidden' });
    await mcpPrincipalUpsert(company.db, principal, { ...grant, codeProjects: [project] });
    await company.db.query('UPSERT ONLY $gate SET enabled = false;', { gate });
    await expect(desk.create(input)).rejects.toMatchObject({ code: 'not_configured' });
    await company.db.query('UPSERT ONLY $gate SET enabled = true, enabled_at = time::now();', { gate });
    await expect(desk.create({ ...input, requirement: undefined })).rejects.toMatchObject({ code: 'invalid' });
    await expect(desk.create({ ...input, project: 'coordination_test' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(desk.create({ ...input, reviewerRole: 'owner' })).rejects.toMatchObject({ code: 'forbidden' });
    const bad = await mcp('coordination_create', { ...input, codeRepoPath: '/fixture/other-repo', kind: 'deploy' }, creator);
    expect(bad.body.result.isError).toBe(true);
    const result = await mcp('coordination_create', input, creator);
    expect(result.body.result.isError).toBeUndefined();
    expect(result.body.result.structuredContent).toMatchObject({ code: true, project, state: 'ready' });
    const taskId = String(result.body.result.structuredContent?.taskId).replace(/^task:/, '');
    const row = await company.db.select(new RecordId('task', taskId));
    expect(row).toMatchObject({ kind: 'task', work_intent: { kind: 'code' }, code_repo_path: repo,
      acceptance_legacy: false, acceptance_version: 1, acceptance_criteria: [
        { id: 'AC-BASE-IMPL-1', kind: 'machine', required: true },
        { id: 'AC-BASE-IMPL-2', kind: 'human', required: true },
      ] });
    expect((await desk.detail(taskId)).task).toMatchObject({ code: true, reviewerRole: 'qa' });
    expect(await desk.create(input)).toMatchObject({ taskId, code: true });
    await expect(desk.create({ ...input, code: false })).rejects.toMatchObject({ code: 'conflict' });
    await mcpPrincipalUpsert(company.db, principal, grant);
    await expect(desk.create(input)).rejects.toMatchObject({ code: 'forbidden' });
    const readback = await desk.create({ ...input, code: false, requestKey: crypto.randomUUID() });
    const ordinary = await company.db.select(new RecordId('task', String(readback.taskId)));
    expect(readback).toMatchObject({ code: false, state: 'ready' });
    expect(ordinary).toMatchObject({ kind: 'task', acceptance_legacy: true });
  } finally {
    if (priorGate) {
      const { id: _, ...value } = priorGate;
      await company.db.query('UPSERT ONLY $gate CONTENT $value;', { gate, value });
    } else {
      await company.db.query('DELETE ONLY $gate;', { gate });
    }
  }
});

run('协调派工：只对授权内 ready 工单推进版本并留痕，重放读回首次结果；非 ready 与范围外拒绝', async () => {
  const creator = 'synthetic-create-check';
  const make = new CoordinationDesk(company.db, creator);
  const created = await make.create({ project: 'coordination_test', title: '合成派工工单',
    context: '派工与版本推进复验', executorRole: 'engineering', reviewerRole: 'qa', requestKey: crypto.randomUUID() });
  const taskId = String(created.taskId).replace(/^task:/, '');
  const key = crypto.randomUUID();
  const input = { taskId, expectedVersion: 1, reason: '授权内派工复验', requestKey: key };
  const d = await make.dispatch(input);
  expect(d).toMatchObject({ beforeVersion: 1, afterVersion: 2, beforeState: 'ready', afterState: 'ready' });
  expect(await make.dispatch(input)).toEqual(d);
  await expect(make.dispatch({ ...input, requestKey: crypto.randomUUID() })).rejects.toMatchObject({ code: 'conflict' });
  const doing = await seed({ state: 'doing', version: 2 }, false);
  await expect(make.dispatch({ taskId: doing, expectedVersion: 2, reason: '非 ready 拒绝', requestKey: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: 'conflict' });
  const outsider = 'synthetic-scope-check';
  await mcpPrincipalUpsert(company.db, { sub: outsider, providers: ['company-coordinator'], enabled: true, label: '范围外验证' },
    { subject: outsider, enabled: true, projects: ['another_project'], tasks: [], roles: ['engineering'] });
  await expect(new CoordinationDesk(company.db, outsider).dispatch({ taskId, expectedVersion: 2, reason: '范围外派工', requestKey: crypto.randomUUID() }))
    .rejects.toMatchObject({ code: 'forbidden' });
});

run('协调返工/补证裁决：review 退回 ready、留 return 审计、不通过验收', async () => {
  const make = new CoordinationDesk(company.db, 'synthetic-create-check');
  const id = await seed({ state: 'review', version: 5, submitted_by: 'synthetic-worker' }, false);
  const key = crypto.randomUUID();
  const input = { taskId: id, expectedVersion: 5, mode: 'supplement', reason: '提交报告引用不全，需补证',
    references: ['audit:synthetic-submit'], requestKey: key };
  const r = await make.rework(input);
  expect(r).toMatchObject({ mode: 'supplement', beforeVersion: 5, afterVersion: 6, beforeState: 'review', afterState: 'ready' });
  expect(await make.rework(input)).toEqual(r);
  expect(await company.db.select(new RecordId('task', id))).toMatchObject({ state: 'ready', version: 6 });
  const [returns] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT action, version, phase FROM audit WHERE task = $task AND action = 'return';", { task: new RecordId('task', id) });
  expect(returns).toHaveLength(1);
  expect(returns[0]).toMatchObject({ action: 'return', version: 6, phase: 'review' });
  await expect(make.rework({ ...input, requestKey: crypto.randomUUID() })).rejects.toMatchObject({ code: 'conflict' });
});

run('协调只读工单明细与不可变交卷证据；范围外拒绝', async () => {
  const make = new CoordinationDesk(company.db, 'synthetic-create-check');
  const id = await seed({ state: 'review', version: 3 }, false);
  await company.db.query(`CREATE $ev CONTENT { task: $task, ac_id: 'AC-BASE-IMPL-1', kind: 'machine', sha: $sha,
      evidence_type: 'ci-run', source: $source,
      verified: true, verifier: 'github-actions', actor: 'fixture', at: time::now(), criteria_version: 1, task_version: 3, digest: $digest };
    CREATE audit CONTENT { task: $task, actor: 'synthetic-submitter', action: 'submit', evidence: '合成提交报告正文', version: 3, at: time::now() };`,
  { ev: new RecordId('acceptance_evidence', crypto.randomUUID()), task: new RecordId('task', id), sha: 'b'.repeat(40),
    source: { provider: 'github-actions', runUrl: 'https://github.com/x/y/actions/runs/1' }, digest: crypto.randomUUID() });
  const detail = await make.detail(id);
  expect(detail.task).toMatchObject({ state: 'review', version: 3 });
  const reports = detail.reports as Array<Record<string, unknown>>;
  expect(reports.some(row => row.action === 'submit' && String(row.text ?? '').includes('合成提交报告'))).toBe(true);
  const evidence = detail.evidence as Array<Record<string, unknown>>;
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).toMatchObject({ acId: 'AC-BASE-IMPL-1', kind: 'machine', verified: true });
  expect(detail.decisions).toEqual([]);
  await expect(new CoordinationDesk(company.db, 'synthetic-scope-check').detail(id)).rejects.toMatchObject({ code: 'forbidden' });
  // 真实 coordination_return（协调席返工）写入的 actor 是授权主体纯字符串，不得冒充独立 QA。
  const walked = await seed({ state: 'review', version: 6, submitted_by: 'decision-worker' }, false);
  await make.rework({ taskId: walked, expectedVersion: 6, mode: 'rework', reason: '协调席返工：缺少可复核记录', requestKey: crypto.randomUUID() });
  const walkedDetail = await make.detail(walked);
  expect((walkedDetail.decisions as Array<Record<string, unknown>>)[0]).toMatchObject({
    action: 'return', kind: 'coordination', source: 'coordinator', independentQa: false, verdict: 'coordination_return', superseded: true });
});

run('coordination_task decisions：真实 QA 两次退回与最终验收的正文、actor/action/at/version 与来源有界一致；历史与协调退回不冒充当前独立 QA', async () => {
  const admin = new LocalEnrollmentAdmin(company);
  const gm = await admin.enroll('decision-gm', 'owner', ['execute', 'review', 'manage']);
  const eng = await admin.enroll('decision-eng', 'engineering', ['execute', 'review']);
  const qa = await admin.enroll('decision-qa', 'qa', ['execute', 'review']);
  const core = new SurrealCompanyCore(company);
  const created = await core.createTask(gm, { title: '裁决摘要复验工单', context: '固定验收矩阵', project: 'coordination_test', executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: crypto.randomUUID() } as never);
  const task = new RecordId('task', created.id);
  const proof = (claim: { task: { id: string; version: number }; deliveryId: string; fence: number }) =>
    ({ taskId: claim.task.id, deliveryId: claim.deliveryId, fence: claim.fence, expectedVersion: claim.task.version });
  const evidence = (text: string) => ({ text, idempotencyKey: crypto.randomUUID() });
  const longPem = ['-----BEGIN RSA PRIVATE KEY-----', 'A'.repeat(3900), '-----END RSA PRIVATE KEY-----'].join('\n');
  const longPreamble = `说明文字${'文'.repeat(700)}`;
  expect(longPreamble.length + longPem.indexOf('-----END') < 4000).toBe(false);
  expect(longPreamble.length + longPem.indexOf('-----BEGIN') > 4000).toBe(false);
  await core.submit(eng, proof(await core.claim(eng, created.id)), evidence(`提交一：自测通过，附 https://alice:supersecretvalue@example.invalid/run 与 Bearer abc.def-ghi ${longPem}`));
  await core.returnTask(qa, proof(await core.claim(qa, created.id)), evidence(`第一次退回：验收要求未覆盖回归窗口，附 https://alice:supersecretpass@example.invalid/run Bearer abc.def-ghi sk-synthetic1234567890 token=plainsecretvalue 与 ${'长'.repeat(1200)} ${longPreamble}${longPem}`));
  await core.submit(eng, proof(await core.claim(eng, created.id)), evidence('提交二：补齐回归窗口证据与完整运行记录。'));
  await core.returnTask(qa, proof(await core.claim(qa, created.id)), evidence('第二次退回：提交二仍缺少验收环境声明与记录。'));
  await core.submit(eng, proof(await core.claim(eng, created.id)), evidence('提交三：补齐验收环境与机器证据及完整记录。'));
  await core.accept(qa, proof(await core.claim(qa, created.id)), evidence('独立 QA 验收通过：验收矩阵齐备且证据一致。'));
  const [expected] = await company.db.query<[Array<{ id: unknown; action: string; actor: unknown; version: number; at: unknown; evidence: string }>]>(
    "SELECT id, action, actor, version, at, evidence FROM audit WHERE task = $task AND action IN ['return','accept','owner_approve'] ORDER BY at DESC, id DESC LIMIT 20;", { task });
  expect(expected.length).toBe(3);
  const detail = await new CoordinationDesk(company.db, 'synthetic-create-check').detail(created.id);
  expect(detail.task).toMatchObject({ state: 'done' });
  // 旧 reports（submit/checkpoint/block 自报）与 evidence/resolutions 字段保持原语义，不混入裁决行。
  const detailReports = detail.reports as Array<Record<string, unknown>>;
  expect(detailReports.map(row => row.action)).toEqual(['submit', 'submit', 'submit']);
  expect(String(detailReports[0].text)).toContain('提交三');
  expect(String(detailReports[2].text)).toContain('提交一');
  expect(String(detailReports[2].text)).not.toContain('BEGIN RSA PRIVATE KEY');
  expect(String(detailReports[2].text)).not.toContain('A'.repeat(200));
  expect(Array.isArray(detail.evidence)).toBe(true);
  expect(Array.isArray(detail.resolutions)).toBe(true);
  const decisions = detail.decisions as Array<Record<string, unknown>>;
  expect(decisions).toHaveLength(expected.length);
  expect(decisions.map(row => row.action)).toEqual(expected.map(row => row.action));
  expect(decisions.map(row => row.version)).toEqual(expected.map(row => row.version));
  expect(decisions.map(row => row.actor)).toEqual(expected.map(row => 'decision-qa'));
  expect(decisions.map(row => row.at)).toEqual(expected.map(row => isoDateTimeOf(row.at)));
  expect(String(decisions[0].text)).toBe(expected[0].evidence);
  expect(String(decisions[1].text)).toBe(expected[1].evidence);
  expect(decisions[0]).toMatchObject({ kind: 'qa', source: 'independent_qa', independentQa: true, verdict: 'qa_accept', current: true, superseded: false, textStatus: 'available', actorTable: 'employee' });
  expect(decisions.slice(1).every(row => row.kind === 'qa' && row.independentQa === true && row.verdict === 'qa_return' && row.textStatus === 'available')).toBe(true);
  // 恶意正文（URL 账号口令/Bearer/sk- 形状/token=）脱敏并截断到上限；历史退回不标当前。
  const firstReturn = decisions.find(row => String(row.text).includes('第一次退回')) as Record<string, unknown>;
  expect(firstReturn).toMatchObject({ current: false, superseded: true });
  const scrutinized = String(firstReturn.text);
  expect(scrutinized.length).toBeLessThanOrEqual(1000);
  expect(scrutinized).not.toContain('supersecretpass');
  expect(scrutinized).not.toContain('abc.def-ghi');
  expect(scrutinized).not.toContain('sk-synthetic1234567890');
  expect(scrutinized).not.toContain('plainsecretvalue');
  expect(scrutinized).not.toContain('BEGIN RSA PRIVATE KEY');
  expect(scrutinized).not.toContain('PRIVATE KEY');
  expect(scrutinized).not.toContain('A'.repeat(200));
  expect(scrutinized).toContain('https://[redacted]@example.invalid/run');
  // 同一个真实入口（MCP coordination_task）返回同一投影。
  const viaMcp = await mcp('coordination_task', { taskId: created.id }, 'synthetic-create-check');
  expect(viaMcp.body.result.isError).toBeUndefined();
  const value = viaMcp.body.result.structuredContent as { decisions?: Array<Record<string, unknown>> } | undefined;
  expect(value?.decisions).toEqual(decisions);
});

run('coordination_task decisions 负例：协调席返工不记为独立 QA、旧验收不标当前通过、无正文为 unknown、范围外拒绝且不新增写动作', async () => {
  await new LocalEnrollmentAdmin(company).enroll('decision-old-qa', 'qa', ['execute', 'review']);
  const make = new CoordinationDesk(company.db, 'synthetic-create-check');
  const id = await seed({ state: 'review', version: 4, submitted_by: 'decision-worker', accepted_by: 'decision-old-qa', reviewer_role: 'qa' }, false);
  await company.db.query(`CREATE audit CONTENT { task: $task, actor: 'decision-worker', action: 'submit', evidence: '旧提交', version: 3, at: time::now() };
    CREATE audit CONTENT { task: $task, actor: 'decision-old-qa', action: 'accept', evidence: '历史验收正文', version: 3, at: time::now() };
    CREATE audit CONTENT { task: $task, actor: 'coordinator:synthetic-create-check', action: 'return', evidence: '协调席返工：补充证据', version: 4, at: time::now(), phase: 'review' };`,
  { task: new RecordId('task', id) });
  const beforeRows = (await company.db.query<[Array<Record<string, unknown>>]>('SELECT id FROM audit WHERE task = $task;', { task: new RecordId('task', id) }))[0] ?? [];
  const detail = await make.detail(id);
  const decisions = detail.decisions as Array<Record<string, unknown>>;
  expect(decisions).toHaveLength(2);
  const returned = decisions.find(row => row.action === 'return') as Record<string, unknown>;
  expect(returned).toMatchObject({ kind: 'coordination', source: 'coordinator', independentQa: false, verdict: 'coordination_return', superseded: true, text: '协调席返工：补充证据' });
  const oldAccept = decisions.find(row => row.action === 'accept') as Record<string, unknown>;
  expect(oldAccept).toMatchObject({ kind: 'qa', source: 'independent_qa', independentQa: true, verdict: 'qa_accept', current: false, superseded: true, text: '历史验收正文' });
  expect(detail.task).toMatchObject({ state: 'review', version: 4 });
  // 空正文不编造、缺失时间保持未知；范围外与不存在同拒绝；读不写。
  const empty = await seed({ state: 'review', version: 5 }, false);
  await company.db.query("CREATE audit CONTENT { task: $task, actor: 'synthetic-empty', action: 'return', at: time::now() };", { task: new RecordId('task', empty) });
  const emptyDetail = await new CoordinationDesk(company.db, 'synthetic-create-check').detail(empty);
  expect((emptyDetail.decisions as Array<Record<string, unknown>>)[0]).toMatchObject({ action: 'return', textStatus: 'unknown', text: '' });
  const afterRows = (await company.db.query<[Array<Record<string, unknown>>]>('SELECT id FROM audit WHERE task = $task;', { task: new RecordId('task', id) }))[0] ?? [];
  expect(afterRows.length).toBe(beforeRows.length);
  await expect(new CoordinationDesk(company.db, 'synthetic-scope-check').detail(id)).rejects.toMatchObject({ code: 'forbidden' });
  // 真实 coordination_return（协调席返工）写入的 actor 是授权主体纯字符串，不得冒充独立 QA。
  const walked = await seed({ state: 'review', version: 6, submitted_by: 'decision-worker' }, false);
  await make.rework({ taskId: walked, expectedVersion: 6, mode: 'rework', reason: '协调席返工：缺少可复核记录', requestKey: crypto.randomUUID() });
  const walkedDetail = await make.detail(walked);
  expect((walkedDetail.decisions as Array<Record<string, unknown>>)[0]).toMatchObject({
    action: 'return', kind: 'coordination', source: 'coordinator', independentQa: false, verdict: 'coordination_return', superseded: true });
});

/** 本切片以真实 SDK 客户端经云电脑回环 HTTP 调用服务；库只连本测试 fork。 */
async function readWorkforceUsingSdk(sub: string) {
  keys ??= await keyFixture('coordination-fixture');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const local = Bun.serve({ hostname:'127.0.0.1', port:0, fetch:req => handleCompanyMcp(req, fixtureDeps()) });
  const client = new Client({name:'workforce-fixture', version:'1.0'});
  try {
    const url = new URL('/api/mcp', local.url);
    const token = await signToken(keys, {sub, ac:'agent', rl:[], scope:'company.work'}, {audience:url.href});
    await client.connect(new StreamableHTTPClientTransport(url, {requestInit:{headers:{authorization:`Bearer ${token}`}}}));
    return await client.callTool({name:'coordination_progress', arguments:{}});
  } finally {
    try { await client.close(); } finally { await local.stop(true); }
  }
}

run('正式协调客户端回执按人分列在手、未知、待审与已独立验收，零额外操作', async () => {
  const doer = 'workforce-demo-worker', submitter = 'workforce-demo-sender';
  // 专用合成主体和项目：其它用例撤销自己的授权、先后执行或单独运行都不改变本用例。
  const reader = 'workforce-demo-reader', project = new RecordId('project', 'workforce_demo');
  await mcpPrincipalUpsert(company.db, { sub:reader, providers:['company-coordinator'], enabled:true, label:'只读汇总合成主体' },
    { subject:reader, enabled:true, projects:['workforce_demo'], tasks:[], roles:['engineering'] });
  const lease = Math.floor(Date.now() / 1000) + 600;
  const active = await seed({ project, state:'doing', current_employee:doer, lease_expires_at:lease }, false);
  // 同一员工另一项仍有租约，但没有任何活动行，不得写成“停工”或“已完成”。
  await seed({ project, state:'doing', current_employee:doer, lease_expires_at:lease }, false);
  await seed({ project, state:'review', submitted_by:submitter }, false);
  const done = await seed({ project, state:'done', submitted_by:submitter, accepted_by:'workforce-demo-qa' }, false);
  const privateActor = 'outside-visible-demo';
  await seed({ state:'doing', current_employee:privateActor, lease_expires_at:lease,
    project:new RecordId('project','workforce_other_project') }, false);
  await company.db.query(`CREATE agent_activity CONTENT { task:$active, employee:$doer, activity:{state:'running',lastActivityAt:$now},
      expires_at:time::now() + 1m };
    CREATE audit CONTENT { task:$done, actor:employee:⟨workforce-demo-qa⟩, action:'accept', version:3, at:time::now() };`,
  { active:new RecordId('task',active), done:new RecordId('task',done), doer, now:Date.now() });
  const result = await readWorkforceUsingSdk(reader);
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({workforce:{basis:'visible_tasks_only'}});
  const data = result.structuredContent as unknown as Awaited<ReturnType<CoordinationDesk['snapshot']>>;
  const worker = data.workforce.people.find(p => p.employee === doer);
  expect(worker).toMatchObject({ held:2, observed:1, observationUnknown:1, lastActivity:{ taskId:active } });
  expect(data.tasks.find(t => t.id === active)?.activity?.id).toBe(worker!.lastActivity!.eventId);
  expect(data.workforce.people.find(p => p.employee === submitter)).toMatchObject({
    held:0, submittedAwaitingReview:1, independentlyAccepted:1,
  });
  expect(data.workforce.people.some(p => p.employee === privateActor)).toBe(false);
  expect(data.workforce).toMatchObject({basis:'visible_tasks_only', efficiency:'not_assessed', quality:'not_assessed'});
});
