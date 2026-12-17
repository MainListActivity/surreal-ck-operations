import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RecordId } from 'surrealdb';
import { authenticateCoord, issueCoordPrincipal, parseCoordIssue, revokeCoordPrincipal, type CoordPrincipal } from '../src/coordinator.ts';
import { coordinatorApi, type CoordActionDeps } from '../src/coordinator-api.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { CompanyDatabase } from '../src/database.ts';
import { CompanyError } from '../src/core-errors.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import { selfTestReaderFor } from '../src/self-test-files.ts';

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

// ---- #2365 联合补口：真实 SDK 日期形态下的时间、活跃租约、席位与裁决 ----

/** 毫秒 ISO：库里是数据库 datetime，SDK 给的是 DateTime 对象；读出来必须是毫秒 ISO，而不是 null。 */
const isoMs = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const readWith = (input: Record<string, unknown>, p: CoordPrincipal, deps: CoordActionDeps, now = new Date()) =>
  coordinatorApi(db.db, input, p, now, deps);
const evidenceRoot = () => join(dir, 'evidence');
const reader = () => selfTestReaderFor(evidenceRoot());
const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex');
const versionOf = async (taskId: string) => (await db.db.query<[Array<{ version: number }>]>('SELECT version FROM $t;', { t: new RecordId('task', taskId) }))[0]?.[0]?.version;

/** 一个送审中的合成工单：带送审版本、验收条目与送审审计。 */
const reviewTask = async (proj: string, head: string, criteria = ['AC1']) => {
  const t = await task({ project: proj });
  await db.db.query("UPDATE $t SET state = 'review', submitted_by = 'fixture-worker', acceptance_head = $head, acceptance_criteria = $criteria WHERE id = $t;",
    { t: new RecordId('task', t.id), head, criteria: criteria.map((id) => ({ id, text: `验收条目 ${id}` })) });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'submit', evidence: '自测报告已提交', version: 1, at: time::now() };",
    { t: new RecordId('task', t.id) });
  return t;
};
const reportOf = (taskId: string, head: string, steps: Array<Record<string, unknown>>,
  evidence: Array<{ path: string; sha256: string }>, extra: Record<string, unknown> = {}) => ({
  schema: 'self-test-report/v1',
  taskId,
  targetSha: head,
  targetVersion: '0.13.118',
  environment: { name: '隔离 fork 库', client: 'cli', entry: 'bun test（隔离库，不碰生产）' },
  startedAt: '2026-12-16T10:00:00.000Z',
  finishedAt: '2026-12-16T10:05:00.000Z',
  steps,
  unfinished: [],
  evidence,
  summary: {
    total: steps.length,
    passed: steps.filter((step) => step.result === 'pass').length,
    failed: steps.filter((step) => step.result === 'fail').length,
    notRun: steps.filter((step) => step.result === 'not_run').length,
  },
  rollback: '删除隔离库目录即可回滚，任务回到 ready 重新派工。',
  ...extra,
});
/** 把自测报告与它引用的证据写进该任务自己的证据目录（读取器只读这里）。 */
const writeSelfTest = (taskId: string, report: Record<string, unknown>, files: Record<string, string>) => {
  const taskDir = join(evidenceRoot(), taskId);
  mkdirSync(taskDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = join(taskDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  writeFileSync(join(taskDir, 'self-test-report.json'), JSON.stringify(report));
};

run('AC1: the reports and the acceptance evidence carry real times, newest first', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'submit', evidence: '早一次送审', at: d'2026-12-16T10:00:00Z' };", { t: new RecordId('task', t.id) });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'checkpoint', evidence: '晚一次送审', at: d'2026-12-16T11:00:00Z' };", { t: new RecordId('task', t.id) });
  await db.db.query("CREATE acceptance_evidence CONTENT { task: $t, ac_id: 'ac-1', kind: 'machine', sha: 'abc123', evidence_type: 'ci-run', source: { url: 'https://example.invalid/run/1' }, verified: true, verifier: 'ci', actor: 'system', at: d'2026-12-16T09:00:00Z', criteria_version: 1, task_version: 1, digest: $digest };",
    { t: new RecordId('task', t.id), digest: crypto.randomUUID() });
  const { p } = await issueFor('coord-times', ['read'], { projects: [proj] });
  const detail = await read({ command: 'coord.task', taskId: t.id }, p) as { reports: Array<{ at: string | null; action: string }>; evidence: Array<{ at: string | null; acId: string }> };
  expect(detail.reports).toHaveLength(2);
  expect(detail.reports[0].at).toMatch(isoMs);
  expect(detail.reports[1].at).toMatch(isoMs);
  expect(detail.reports[0].at! > detail.reports[1].at!).toBe(true);
  expect(detail.reports[0].action).toBe('checkpoint');
  expect(detail.evidence[0].at).toMatch(isoMs);
  expect(detail.evidence[0].acId).toBe('ac-1');
});

run('AC1: the progress row shows the holder only while the lease is live', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const { p } = await issueFor('coord-holder', ['read'], { projects: [proj] });
  const holderOf = async () => (await read({ command: 'coord.progress' }, p) as { tasks: Array<{ taskId: string; holder: string | null }> }).tasks.find((item) => item.taskId === t.id)?.holder;
  // 没有租约时没有负责人（任务刚建好，谁也没在跑）。
  expect(await holderOf()).toBeNull();
  await db.db.query("UPDATE $t SET state = 'doing', current_employee = 'fixture-holder', lease_expires_at = time::unix(time::now()) + 3600;", { t: new RecordId('task', t.id) });
  expect(await holderOf()).toBe('fixture-holder');
  await db.db.query('UPDATE $t SET lease_expires_at = time::unix(time::now()) - 10;', { t: new RecordId('task', t.id) });
  expect(await holderOf()).toBeNull();
});

run('AC1: the seat and its handoff history carry real times', async () => {
  const { p } = await issueFor('coord-seat-time', ['read', 'takeover'], { projects: [projectName()] });
  const taken = await read({ command: 'coord.takeover', seat: 's1', session: 'sess-a', expectedRevision: 0, handoff: '第一次交接。', requestKey: key() }, p) as { at: string | null; revision: number };
  expect(taken.at).toMatch(isoMs);
  const seat = await read({ command: 'coord.seat', seat: 's1' }, p) as { current: { at: string | null; revision: number } | null; history: Array<{ at: string | null; revision: number; session: string }> };
  expect(seat.current?.at).toMatch(isoMs);
  expect(seat.history[0]?.at).toMatch(isoMs);
  expect(seat.history[0]?.session).toBe('sess-a');
});

run('AC3: a complete report is forwarded and still awaits the independent review; another session replays the same answer and writes nothing twice', async () => {
  const proj = projectName();
  await makeProject(proj);
  const head = 'a'.repeat(40);
  const t = await reviewTask(proj, head);
  const file = 'evidence/report.md';
  const content = '# 自测报告\n时间非空且倒序。\n';
  const evidence = [{ path: file, sha256: sha256Of(content), capturedAt: '2026-12-16T10:04:00.000Z' }];
  writeSelfTest(t.id, reportOf(t.id, head, [{ id: 's1', acId: 'AC1', operation: '读 coord.task', expected: '报告与证据时间非空且倒序', actual: '与预期一致', result: 'pass', evidence: [file] }], evidence), { [file]: content });
  const { p } = await issueFor('coord-judge', ['read', 'adjudicate'], { projects: [proj] });
  const first = await readWith({ command: 'coord.adjudicate', taskId: t.id, seat: 's1', session: 'sess-a' }, p, { selfTestReader: reader() }) as { verdict: string; replayed: boolean; state: string; key: string; reasons: unknown[]; subject: string; scopeBasis: string };
  expect(first.verdict).toBe('forward');
  expect(first.replayed).toBe(false);
  expect(first.state).toBe('review');
  expect(first.reasons).toEqual([]);
  expect(first.subject).toBe(p.sub);
  expect(first.scopeBasis).toContain('项目');
  // 放行不是验收：任务仍在 review，仍待独立复核。
  expect(await rowOf(t.id)).toMatchObject({ state: 'review' });
  expect(await versionOf(t.id)).toBe(1);
  // 另一个会话重放同一送审：读回同一个答案，不再写一次。
  const again = await readWith({ command: 'coord.adjudicate', taskId: t.id, seat: 's1', session: 'sess-b' }, p, { selfTestReader: reader() }) as typeof first;
  expect(again.replayed).toBe(true);
  expect(again.key).toBe(first.key);
  expect(again.verdict).toBe('forward');
  const [audits] = await db.db.query<[Array<{ n: number }>]>("SELECT count() AS n FROM audit WHERE task = $t AND action = 'coordinator_adjudication';", { t: new RecordId('task', t.id) });
  expect(audits[0].n).toBe(1);
  // 审计记身份、范围、版本、时间、理由与验收条目。
  const [rows] = await db.db.query<[Array<{ actor: string; action: string; version: number; at: unknown; evidence: string; adjudication: Record<string, unknown> }>]>(
    "SELECT actor, action, version, at, evidence, adjudication FROM audit WHERE task = $t AND action = 'coordinator_adjudication';", { t: new RecordId('task', t.id) });
  const row = rows[0];
  expect(row.actor).toBe(`coordinator:${p.sub}`);
  expect(row.version).toBe(1);
  expect(String(row.at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(row.adjudication.subject).toBe(p.sub);
  expect(String(row.adjudication.scopeBasis)).toContain('项目');
  expect(String(row.adjudication.key)).toBe(first.key);
});

run('AC3: a report without evidence goes back for supplement, and the reasons name the acceptance items', async () => {
  const proj = projectName();
  await makeProject(proj);
  const head = 'a'.repeat(40);
  const t = await reviewTask(proj, head);
  writeSelfTest(t.id, reportOf(t.id, head, [{ id: 's1', acId: 'AC1', operation: '跑一遍', expected: '通过', actual: '通过', result: 'pass', evidence: [] }], []), {});
  const { p } = await issueFor('coord-supplement', ['read', 'adjudicate'], { projects: [proj] });
  const result = await readWith({ command: 'coord.adjudicate', taskId: t.id }, p, { selfTestReader: reader() }) as { verdict: string; state: string; reasons: Array<{ code: string; acIds: string[] }> };
  expect(result.verdict).toBe('supplement');
  expect(result.state).toBe('ready');
  expect(result.reasons.map((reason) => reason.code)).toContain('pass_without_evidence');
  expect(result.reasons[0].acIds).toEqual(['AC1']);
  expect(await rowOf(t.id)).toMatchObject({ state: 'ready' });
  expect(await versionOf(t.id)).toBe(2);
  const [rows] = await db.db.query<[Array<{ action: string; evidence: string; adjudication: Record<string, unknown> }>]>(
    "SELECT action, evidence, adjudication FROM audit WHERE task = $t AND action = 'return' ORDER BY at DESC LIMIT 1;", { t: new RecordId('task', t.id) });
  expect(rows[0].evidence).toContain('但没有任何证据');
  expect((rows[0].adjudication as { reasons?: Array<{ acIds: string[] }> }).reasons?.[0]?.acIds).toEqual(['AC1']);
  // 退回补证后任务已回 ready：同一送审重放仍读回那次结论，不再写第二条退回审计。
  const again = await readWith({ command: 'coord.adjudicate', taskId: t.id }, p, { selfTestReader: reader() }) as { replayed: boolean; verdict: string; state: string };
  expect(again).toMatchObject({ replayed: true, verdict: 'supplement', state: 'ready' });
  const [returns] = await db.db.query<[Array<{ n: number }>]>("SELECT count() AS n FROM audit WHERE task = $t AND action = 'return';", { t: new RecordId('task', t.id) });
  expect(returns[0].n).toBe(1);
});

run('AC3: a report that contradicts its evidence goes back for rework, and the verdict never calls it forgery', async () => {
  const proj = projectName();
  await makeProject(proj);
  const head = 'a'.repeat(40);
  const t = await reviewTask(proj, head);
  const file = 'evidence/report.md';
  const content = '# 自测报告\n真实内容。\n';
  // 报告声明的哈希与文件内容不符：可核验的矛盾，不是“造假”。
  const evidence = [{ path: file, sha256: 'b'.repeat(64), capturedAt: '2026-12-16T10:04:00.000Z' }];
  writeSelfTest(t.id, reportOf(t.id, head, [{ id: 's1', acId: 'AC1', operation: '读 coord.task', expected: '时间非空', actual: '时间非空', result: 'pass', evidence: [file] }], evidence), { [file]: content });
  const { p } = await issueFor('coord-rework', ['read', 'adjudicate'], { projects: [proj] });
  const result = await readWith({ command: 'coord.adjudicate', taskId: t.id }, p, { selfTestReader: reader() }) as { verdict: string; state: string; reasons: Array<{ code: string; detail: string }> };
  expect(result.verdict).toBe('rework');
  expect(result.state).toBe('ready');
  expect(result.reasons.map((reason) => reason.code)).toContain('evidence_conflict');
  const [rows] = await db.db.query<[Array<{ evidence: string }>]>("SELECT evidence FROM audit WHERE task = $t AND action = 'return' ORDER BY at DESC LIMIT 1;", { t: new RecordId('task', t.id) });
  const text = rows[0].evidence;
  expect(text).toContain('两者冲突');
  expect(text).not.toContain('造假');
  expect(text).not.toContain('伪造');
  expect(text).not.toContain('作伪');
});

run('AC3: a goal that was not reached goes back for rework', async () => {
  const proj = projectName();
  await makeProject(proj);
  const head = 'a'.repeat(40);
  const t = await reviewTask(proj, head);
  const file = 'evidence/stop.md';
  const content = '# 停工说明\n浏览器入口拿不到。\n';
  const evidence = [{ path: file, sha256: sha256Of(content), capturedAt: '2026-12-16T10:04:00.000Z' }];
  writeSelfTest(t.id, reportOf(t.id, head, [{ id: 's1', acId: 'AC1', operation: '浏览器里点一遍', expected: '看到结果', actual: '未能进入', result: 'not_run', evidence: [file] }], evidence), { [file]: content });
  const { p } = await issueFor('coord-unmet', ['read', 'adjudicate'], { projects: [proj] });
  const result = await readWith({ command: 'coord.adjudicate', taskId: t.id }, p, { selfTestReader: reader() }) as { verdict: string; reasons: Array<{ code: string }> };
  expect(result.verdict).toBe('rework');
  expect(result.reasons.map((reason) => reason.code)).toContain('goal_not_met');
});

run('AC3: a read-only identity cannot adjudicate, out-of-scope and missing tasks are the same refusal, and the owner-reserved, revoked and expired paths are refused without writing', async () => {
  const proj = projectName();
  await makeProject(proj);
  const head = 'a'.repeat(40);
  const t = await reviewTask(proj, head);
  const { p: readOnly } = await issueFor('coord-read-only', ['read'], { projects: [proj] });
  await expect(readWith({ command: 'coord.adjudicate', taskId: t.id }, readOnly, { selfTestReader: reader() })).rejects.toMatchObject({ code: 'forbidden' });
  // 范围外与不存在是同一条拒绝。
  const { p: outsider } = await issueFor('coord-outsider', ['read', 'adjudicate'], { projects: [await newProject()] });
  const outside = await readWith({ command: 'coord.adjudicate', taskId: t.id }, outsider, { selfTestReader: reader() }).catch((error: unknown) => error);
  const missing = await readWith({ command: 'coord.adjudicate', taskId: `missing-${crypto.randomUUID()}` }, outsider, { selfTestReader: reader() }).catch((error: unknown) => error);
  expect(outside).toBeInstanceOf(CompanyError);
  expect((outside as CompanyError).code).toBe('forbidden');
  expect((outside as CompanyError).message).toBe((missing as CompanyError).message);
  // 老板自己的复核路径：协调身份不处理，也不写。
  const { p: judge } = await issueFor('coord-reserved', ['read', 'adjudicate'], { projects: [proj] });
  await db.db.query("UPDATE $t SET reviewer_role = 'owner' WHERE id = $t;", { t: new RecordId('task', t.id) });
  await expect(readWith({ command: 'coord.adjudicate', taskId: t.id }, judge, { selfTestReader: reader() })).rejects.toMatchObject({ code: 'forbidden' });
  await db.db.query("UPDATE $t SET reviewer_role = 'qa' WHERE id = $t;", { t: new RecordId('task', t.id) });
  // 撤销与过期：事务内复核凭证，两种都拒绝。
  const { p: revoked } = await issueFor('coord-revoked-judge', ['read', 'adjudicate'], { projects: [proj] });
  await revokeCoordPrincipal(db.db, revoked.sub, new Date());
  await expect(readWith({ command: 'coord.adjudicate', taskId: t.id }, revoked, { selfTestReader: reader() })).rejects.toMatchObject({ code: 'unauthorized' });
  const { p: expired } = await issueFor('coord-expired-judge', ['read', 'adjudicate'], { projects: [proj] });
  const later = new Date(Date.parse(expired.expires_at) + 60_000);
  await expect(readWith({ command: 'coord.adjudicate', taskId: t.id }, expired, { selfTestReader: reader() }, later)).rejects.toMatchObject({ code: 'unauthorized' });
  // 未送审的任务：冲突，不写。
  await db.db.query("UPDATE $t SET state = 'ready' WHERE id = $t;", { t: new RecordId('task', t.id) });
  await expect(readWith({ command: 'coord.adjudicate', taskId: t.id }, judge, { selfTestReader: reader() })).rejects.toMatchObject({ code: 'conflict' });
  expect(await rowOf(t.id)).toMatchObject({ state: 'ready' });
  expect(await versionOf(t.id)).toBe(1);
});
