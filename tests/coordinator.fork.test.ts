import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { authenticateCoord, issueCoordPrincipal, parseCoordIssue, revokeCoordPrincipal, type CoordPrincipal } from '../src/coordinator.ts';
import { coordinatorApi } from '../src/coordinator-api.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { CompanyDatabase } from '../src/database.ts';
import { CompanyError } from '../src/core-errors.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';

setDefaultTimeout(60000);
// 协调身份对公司 fork 库的读取与判定（#2357）。与 owner-commands.fork.test.ts 同一个门控：私有 RocksDB 库，不碰生产数据。
const run = process.env.RUN_SCK_OWNER_COMMANDS_TESTS === '1' ? test : test.skip;
let dir: string, server: ReturnType<typeof Bun.spawn>, db: CompanyDatabase, core: SurrealCompanyCore, gm: string, count = 0;

beforeAll(async () => {
  if (process.env.RUN_SCK_OWNER_COMMANDS_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-coordinator-')));
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  const port = listener.port!; listener.stop(true);
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', 'fixture-only', '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await Bun.sleep(25); }
  db = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: 'fixture-only', namespace: 'coordinator_fixture', database: 'control_plane' });
  await db.connect(); await db.bootstrap();
  core = new SurrealCompanyCore(db);
  gm = await new LocalEnrollmentAdmin(db).enroll('coordinator-gm', 'owner', ['execute', 'review', 'manage']);
});
afterAll(async () => { if (!dir) return; await db.close(); server.kill(); await server.exited; rmSync(dir, { recursive: true, force: true }); });

const key = () => `coord-${++count}-${crypto.randomUUID()}`;
/** 每个用例一个独立项目名，避免用例之间的任务互相计数。 */
const projectName = () => `p${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
const makeProject = (name: string) => db.db.query('CREATE $p CONTENT { name: $name, repo_path: $repo };', { p: new RecordId('project', name), name, repo: '/tmp/coord-fixture/' + name });
const newProject = async () => { const name = projectName(); await makeProject(name); return name; };
const task = (extra: Record<string, unknown> = {}) => core.createTask(gm, { title: `Coord task ${++count}`, context: 'fixture', executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: key(), ...extra } as never);
const issueFor = async (sub: string, capabilities: string[], scope: { projects?: string[]; tasks?: string[]; roles?: string[] }) => {
  const issued = await issueCoordPrincipal(db.db, parseCoordIssue({ sub: `${sub}-${++count}`, capabilities, ...scope }), { now: new Date(), issuedBy: 'owner:test' });
  return { p: await principalOf(issued.token), token: issued.token };
};
/** 取带登记摘要的 principal：写动作事务内以摘要核对凭证仍有效（与真实鉴权结果一致），列表视图不带摘要。 */
const principalOf = async (token: string): Promise<CoordPrincipal> => {
  const auth = await authenticateCoord(db.db, token, new Date());
  if (!auth.ok) throw new Error('test principal auth failed: ' + auth.reason);
  return auth.principal;
};
const read = (input: Record<string, unknown>, p: CoordPrincipal) => coordinatorApi(db.db, input, p, new Date());
const rowOf = async (id: string) => (await db.db.query<[Array<{ state: string; current_employee?: string }>]>('SELECT state, current_employee FROM $t;', { t: new RecordId('task', id) }))[0]?.[0];

run('progress lists only the authorized project, counts the whole scope, and marks truncation', async () => {
  const proj = projectName();
  await makeProject(proj);
  const mine = await task({ project: proj });
  const mineToo = await task({ project: proj });
  const theirs = await task({ project: await newProject() });
  const orphan = await task({});
  const { p } = await issueFor('coord-proj', ['read'], { projects: [proj] });
  const all = await read({ command: 'coord.progress', limit: 100 }, p) as { tasks: Array<{ taskId: string }>; total: number; truncated: boolean };
  const ids = all.tasks.map((item) => item.taskId);
  expect(ids).toEqual(expect.arrayContaining([mine.id, mineToo.id]));
  expect(ids).not.toContain(theirs.id);
  expect(ids).not.toContain(orphan.id);
  expect(all.total).toBe(2);
  expect(all.truncated).toBe(false);
  const one = await read({ command: 'coord.progress', limit: 1 }, p) as { tasks: unknown[]; total: number; truncated: boolean };
  expect(one.tasks).toHaveLength(1);
  expect(one.total).toBe(2);
  expect(one.truncated).toBe(true);
  await expect(read({ command: 'coord.progress', limit: 0 }, p)).rejects.toMatchObject({ code: 'invalid' });
});

run('a role scope reads the tasks whose executor or reviewer role is authorized, in any project', async () => {
  const { p } = await issueFor('coord-role', ['read'], { roles: ['engineering'] });
  const inRole = await task({ project: await newProject(), executorRole: 'engineering', reviewerRole: 'qa' });
  const listed = await read({ command: 'coord.progress', limit: 100 }, p) as { tasks: Array<{ taskId: string }> };
  expect(listed.tasks.map((item) => item.taskId)).toContain(inRole.id);
});

run('the holder is shown only while the lease is live', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  await db.db.query("UPDATE $t SET state = 'doing', current_employee = 'fixture-holder', lease_expires_at = time::unix(time::now()) + 3600;", { t: new RecordId('task', t.id) });
  const { p } = await issueFor('coord-lease', ['read'], { projects: [proj] });
  const holderOf = async () => (await read({ command: 'coord.progress' }, p) as { tasks: Array<{ taskId: string; holder: string | null }> }).tasks.find((item) => item.taskId === t.id)?.holder;
  expect(await holderOf()).toBe('fixture-holder');
  await db.db.query('UPDATE $t SET lease_expires_at = time::unix(time::now()) - 10;', { t: new RecordId('task', t.id) });
  expect(await holderOf()).toBeNull();
});

run('coord.task reads the submit report and acceptance evidence of an in-scope task; out-of-scope and missing are the same refusal', async () => {
  const proj = projectName();
  await makeProject(proj);
  const mine = await task({ project: proj });
  const theirs = await task({ project: await newProject() });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'submit', evidence: $text, at: time::now() };",
    { t: new RecordId('task', mine.id), text: '自测通过：单测 12 条全绿，产物见 evidence/report.md' });
  await db.db.query("CREATE acceptance_evidence CONTENT { task: $t, ac_id: 'ac-1', kind: 'machine', sha: 'abc123', evidence_type: 'ci-run', source: { url: 'https://example.invalid/run/1' }, verified: true, verifier: 'ci', actor: 'system', at: time::now(), criteria_version: 1, task_version: 1, digest: $digest };",
    { t: new RecordId('task', mine.id), digest: crypto.randomUUID() });
  const { p } = await issueFor('coord-detail', ['read'], { projects: [proj] });
  const detail = await read({ command: 'coord.task', taskId: mine.id }, p) as { reports: Array<{ action: string; text: string }>; evidence: Array<Record<string, unknown>>; verifiedCount: number };
  expect(detail.reports[0]).toMatchObject({ action: 'submit', text: expect.stringContaining('自测通过') });
  expect(detail.evidence[0]).toMatchObject({ acId: 'ac-1', kind: 'machine', evidenceType: 'ci-run', verified: true, verifier: 'ci', sha: 'abc123', source: expect.stringContaining('example.invalid') });
  expect(detail.verifiedCount).toBe(1);
  const outside = await read({ command: 'coord.task', taskId: theirs.id }, p).catch((error: unknown) => error);
  const missing = await read({ command: 'coord.task', taskId: `missing-${crypto.randomUUID()}` }, p).catch((error: unknown) => error);
  expect(outside).toBeInstanceOf(CompanyError);
  expect((outside as CompanyError).code).toBe('forbidden');
  expect((outside as CompanyError).message).toBe((missing as CompanyError).message);
});

run('write actions need their own capability; without it a write, an owner command and an out-of-scope write are refused and change nothing', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const before = await rowOf(t.id);
  const { p: reader } = await issueFor('coord-reader', ['read'], { projects: [proj] });
  await expect(read({ command: 'coord.unblock', taskId: t.id }, reader)).rejects.toMatchObject({ code: 'forbidden' });
  const { p: writer } = await issueFor('coord-writer', ['read', 'unblock'], { projects: [proj] });
  // 有 unblock 能力：任务在 ready（未阻塞）时事务内版本/状态不符冲突，不改任务；
  // 越范围任务与老板专属命令都是 forbidden，不改任务。
  await expect(read({ command: 'coord.unblock', taskId: t.id, expectedVersion: 1, reason: 'unknown', explanation: 'x', supplement: 'y', requestKey: key() }, writer))
    .rejects.toMatchObject({ code: 'conflict' });
  await expect(read({ command: 'decide', taskId: t.id, decision: 'approve' }, writer)).rejects.toMatchObject({ code: 'forbidden' });
  const { p: other } = await issueFor('coord-other', ['read', 'unblock', 'return', 'dispatch', 'takeover'], { projects: [await newProject()] });
  await expect(read({ command: 'coord.unblock', taskId: t.id, expectedVersion: 1, reason: 'unknown', explanation: 'x', supplement: 'y', requestKey: key() }, other))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect(await rowOf(t.id)).toEqual(before);
  const [audits] = await db.db.query<[Array<{ outcome: string; actor: string; actor_kind: string; command: string }>]>(
    'SELECT outcome, actor, actor_kind, command FROM ops_audit WHERE actor = $writer OR actor = $reader OR actor = $other;',
    { writer: `coordinator:${writer.sub}`, reader: `coordinator:${reader.sub}`, other: `coordinator:${other.sub}` });
  expect(audits).toEqual(expect.arrayContaining([
    expect.objectContaining({ outcome: 'error', actor_kind: 'automation', command: 'coord.unblock' }),
    expect.objectContaining({ outcome: 'denied', actor_kind: 'automation', command: 'coord.unblock' }),
  ]));
});

run('a revoked credential no longer authenticates, and its record stays for audit', async () => {
  const { token, p } = await issueFor('coord-gone', ['read'], { projects: [projectName()] });
  expect((await authenticateCoord(db.db, token, new Date())).ok).toBe(true);
  await revokeCoordPrincipal(db.db, p.sub, new Date());
  expect(await authenticateCoord(db.db, token, new Date())).toMatchObject({ ok: false, sub: p.sub });
});

// ---- #2357 验收 1：协调身份独立完成读进度、读报告、派工、返工、解阻、接管与查回审计 ----

/** 插一个真实阻塞（版本随之 +1）并返回阻塞后的版本。 */
const block = async (taskId: string, version: number, text = '缺少调用参数说明') => {
  await db.db.query("UPDATE $t SET state = 'blocked', blocked_to = 'owner', resume_state = 'doing', current_employee = NONE, lease_expires_at = NONE, version = $v, progress_at = time::unix(time::now());",
    { t: new RecordId('task', taskId), v: version + 1 });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'block', evidence: $text, version: $v, at: time::now() };",
    { t: new RecordId('task', taskId), text, v: version + 1 });
  return version + 1;
};

run('AC1: takeover, unblock, dispatch and return each work end to end, are audited as coordinator:<sub>, and a live employee lease is left untouched', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const { p } = await issueFor('coord-act', ['read', 'dispatch', 'return', 'unblock', 'takeover'], { projects: [proj] });
  const actor = `coordinator:${p.sub}`;
  // 1. 接管：修订 0 → 1，重放同 requestKey 读回首次结果；并发/旧修订冲突；员工租约不受影响。
  const takeover = { command: 'coord.takeover', seat: 's1', session: 'sess-a', expectedRevision: 0, handoff: '继续处理该任务，先读审计。', requestKey: key() };
  const first = await read(takeover, p) as { revision: number; session: string };
  expect(first).toMatchObject({ revision: 1, session: 'sess-a' });
  expect(await read(takeover, p)).toEqual(first);
  await expect(read({ ...takeover, requestKey: key() }, p)).rejects.toMatchObject({ code: 'conflict' });
  const seatView = await read({ command: 'coord.seat', seat: 's1' }, p) as { current: { revision: number; handoff: string } | null };
  expect(seatView.current).toMatchObject({ revision: 1, handoff: '继续处理该任务，先读审计。' });
  const second = await read({ ...takeover, expectedRevision: 1, session: 'sess-b', handoff: '换会话接手。', requestKey: key() }, p) as { revision: number; session: string };
  expect(second).toMatchObject({ revision: 2, session: 'sess-b' });
  // 在途员工：给任务挂一个有效租约（另一任务，doing），后续接管与解阻都不碰它。
  const inFlight = await task({ project: proj });
  const leaseEnd = Math.floor(Date.now() / 1000) + 3600;
  await db.db.query("UPDATE $t SET state = 'doing', current_employee = 'fixture-worker', delivery_id = 'delivery-1', lease_expires_at = $end, version = 2;", { t: new RecordId('task', inFlight.id), end: leaseEnd });
  const beforeLease = await db.db.query<[Array<Record<string, unknown>>]>('SELECT state, current_employee, delivery_id, lease_expires_at, version FROM $t;', { t: new RecordId('task', inFlight.id) });
  // 2. 解阻：真实阻塞、版本匹配才恢复原阶段；重放同键读回，同键改正文冲突。
  const blockedVersion = await block(t.id, 1);
  const unblock = (more: Record<string, unknown> = {}) => ({ command: 'coord.unblock', taskId: t.id, seat: 's1', session: 'sess-b', expectedVersion: blockedVersion,
    reason: 'unclear_context', explanation: '缺少调用参数说明', supplement: '使用公司工具并保留原需求。', references: ['evidence/report.md'], requestKey: key(), ...more });
  const unblocked = await read(unblock(), p) as Record<string, unknown>;
  expect(unblocked).toMatchObject({ reason: 'unclear_context', beforeVersion: blockedVersion, afterVersion: blockedVersion + 1, beforeState: 'blocked', afterState: 'doing' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'doing' });
  // 3. 退回补证：送审到 review 后，协调席退回 ready 并留下理由与引用证据（不改提交证据）。
  await db.db.query("UPDATE $t SET state = 'review', submitted_by = 'fixture-worker', version = $v WHERE id = $t AND version = $v;", { t: new RecordId('task', t.id), v: blockedVersion + 1 });
  const ret = await read({ command: 'coord.return', taskId: t.id, expectedVersion: blockedVersion + 1, mode: 'supplement', reason: '自测报告缺少步骤证据', references: ['evidence/report.md'], acIds: ['AC1'], requestKey: key() }, p) as Record<string, unknown>;
  expect(ret).toMatchObject({ mode: 'supplement', beforeState: 'review', afterState: 'ready' });
  // 4. 派工：退回后 ready 状态可再派工（版本推进），重放同键读回。
  const dispatchKey = key();
  const dispatched = await read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: blockedVersion + 2, reason: '补齐证据后重新派工', requestKey: dispatchKey }, p) as Record<string, unknown>;
  expect(dispatched).toMatchObject({ beforeState: 'ready', afterState: 'ready', afterVersion: blockedVersion + 3 });
  expect(await read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: blockedVersion + 2, reason: '补齐证据后重新派工', requestKey: dispatchKey }, p)).toEqual(dispatched);
  // 5. 审计可查回：任务 audit 的 actor 是协调身份，ops_audit 也有每条调用。
  const [taskAudits] = await db.db.query<[Array<{ action: string; actor: string }>]>(
    "SELECT action, actor, at FROM audit WHERE task = $t AND actor = $actor ORDER BY at;", { t: new RecordId('task', t.id), actor });
  expect(taskAudits.map((row) => row.action)).toEqual(expect.arrayContaining(['coordination_unblock', 'return', 'coordination_dispatch']));
  // 任务详情的协调动作一栏回看：解阻的答复带协调席标记，不冒充老板。
  const detail = await read({ command: 'coord.task', taskId: t.id }, p) as { coordination: Array<{ action: string; text: string | null }> };
  expect(detail.coordination.map((item) => item.action)).toEqual(expect.arrayContaining(['coordination_unblock', 'return', 'coordination_dispatch']));
  expect(detail.coordination.find((item) => item.action === 'coordination_unblock')?.text).toContain('协调席答复');
  const [opsAudits] = await db.db.query<[Array<{ command: string; outcome: string }>]>(
    'SELECT command, outcome FROM ops_audit WHERE actor = $actor;', { actor });
  for (const command of ['coord.takeover', 'coord.unblock', 'coord.return', 'coord.dispatch']) {
    expect(opsAudits.some((row) => row.command === command && row.outcome === 'ok'), command).toBe(true);
  }
  // 6. 在途员工的租约、状态、版本一字未改（协调动作不触碰员工）。
  const afterLease = await db.db.query<[Array<Record<string, unknown>>]>('SELECT state, current_employee, delivery_id, lease_expires_at, version FROM $t;', { t: new RecordId('task', inFlight.id) });
  expect(afterLease).toEqual(beforeLease);
});

run('AC2: out-of-scope, version conflict, revoked/expired credentials and owner-only boundaries are refused without changing the task', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const blockedVersion = await block(t.id, 1);
  const { p } = await issueFor('coord-guard', ['read', 'dispatch', 'return', 'unblock', 'takeover'], { projects: [proj] });
  const unblock = (more: Record<string, unknown> = {}) => ({ command: 'coord.unblock', taskId: t.id, expectedVersion: blockedVersion, reason: 'unknown', explanation: '说明', supplement: '补充', requestKey: key(), ...more });
  // 版本冲突：不改任务。
  await expect(read(unblock({ expectedVersion: blockedVersion - 1 }), p)).rejects.toMatchObject({ code: 'conflict' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked' });
  // 模型能力不足分类必须有同任务同版本已核验机器证据；无证据拒绝，不自动归罪模型。
  await expect(read(unblock({ reason: 'verified_model_limit' }), p)).rejects.toMatchObject({ code: 'forbidden' });
  // 保留边界：老板复核的任务、门禁/发布/部署类任务拒绝。
  await db.db.query("UPDATE $t SET reviewer_role = 'owner' WHERE id = $t;", { t: new RecordId('task', t.id) });
  await expect(read(unblock(), p)).rejects.toMatchObject({ code: 'forbidden' });
  await db.db.query("UPDATE $t SET reviewer_role = 'qa', kind = 'gate' WHERE id = $t;", { t: new RecordId('task', t.id) });
  await expect(read(unblock(), p)).rejects.toMatchObject({ code: 'forbidden' });
  await db.db.query("UPDATE $t SET kind = 'task' WHERE id = $t;", { t: new RecordId('task', t.id) });
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked' });
  // 撤销后同一凭证（已鉴权的 principal 对象）动作被拒：事务内复核登记摘要与 enabled。
  const { p: revoked } = await issueFor('coord-revoked', ['read', 'unblock'], { projects: [proj] });
  await revokeCoordPrincipal(db.db, revoked.sub, new Date());
  await expect(read(unblock(), revoked)).rejects.toMatchObject({ code: 'unauthorized' });
  // 过期凭证同样被拒绝。
  const { p: expired } = await issueFor('coord-expired', ['read', 'unblock'], { projects: [proj] });
  const later = new Date(Date.parse(expired.expires_at) + 60_000);
  await expect(coordinatorApi(db.db, unblock(), expired, later)).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked' });
  // 无效的接管（修订号不符）不改席位。
  await read({ command: 'coord.takeover', seat: 'g1', session: 'a', expectedRevision: 0, handoff: '首次交接', requestKey: key() }, p);
  await expect(read({ command: 'coord.takeover', seat: 'g1', session: 'b', expectedRevision: 0, handoff: '旧修订', requestKey: key() }, p)).rejects.toMatchObject({ code: 'conflict' });
  const seat = await read({ command: 'coord.seat', seat: 'g1' }, p) as { current: { revision: number; session: string } };
  expect(seat.current).toMatchObject({ revision: 1, session: 'a' });
  // 拒绝不写任务状态：版本仍是阻塞时。
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked' });
});

run('dispatch works only on a ready task with no live lease; a blocked or leased task is a conflict and nothing changes', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const { p } = await issueFor('coord-dispatch', ['read', 'dispatch'], { projects: [proj] });
  expect(await rowOf(t.id)).toMatchObject({ state: 'ready' });
  const dispatched = await read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: 1, reason: '先派工再观察', requestKey: key() }, p) as Record<string, unknown>;
  expect(dispatched).toMatchObject({ beforeState: 'ready', afterState: 'ready', beforeVersion: 1, afterVersion: 2 });
  // 有效员工租约：不派工，不打断在途员工。
  await db.db.query("UPDATE $t SET current_employee = 'fixture-worker', lease_expires_at = time::unix(time::now()) + 3600;", { t: new RecordId('task', t.id) });
  await expect(read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: 2, reason: '不应派工', requestKey: key() }, p)).rejects.toMatchObject({ code: 'conflict' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'ready', current_employee: 'fixture-worker' });
  // 阻塞中的任务先经解阻；派工不替老板放行。
  await db.db.query('UPDATE $t SET current_employee = NONE, lease_expires_at = NONE;', { t: new RecordId('task', t.id) });
  const blockedVersion = await block(t.id, 2);
  await expect(read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: blockedVersion, reason: '不应派工', requestKey: key() }, p)).rejects.toMatchObject({ code: 'conflict' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked' });
});

run('unblock leaves a live employee lease alone: a leased blocked task is a conflict and keeps its holder', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const blockedVersion = await block(t.id, 1);
  await db.db.query("UPDATE $t SET current_employee = 'fixture-worker', lease_expires_at = time::unix(time::now()) + 3600;", { t: new RecordId('task', t.id) });
  const { p } = await issueFor('coord-lease-unblock', ['read', 'unblock'], { projects: [proj] });
  await expect(read({ command: 'coord.unblock', taskId: t.id, expectedVersion: blockedVersion, reason: 'unclear_context', explanation: '说明', supplement: '补充', requestKey: key() }, p))
    .rejects.toMatchObject({ code: 'conflict' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'blocked', current_employee: 'fixture-worker' });
});

run('a command the owner keeps owner-only in the protected list is refused to the coordinator, whatever its capability', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const { p } = await issueFor('coord-guarded', ['read', 'dispatch'], { projects: [proj] });
  await db.db.query("CREATE protected_command CONTENT { command: 'coord.dispatch', owner_only: true, updated_by: 'owner:test' };");
  try {
    await expect(read({ command: 'coord.dispatch', taskId: t.id, expectedVersion: 1, reason: '不应派工', requestKey: key() }, p)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await rowOf(t.id)).toMatchObject({ state: 'ready' });
  } finally {
    await db.db.query("DELETE protected_command WHERE command = 'coord.dispatch';");
  }
});
