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
  return { p: issued.principal, token: issued.token };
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

run('write actions need their own capability, are not_configured with it, and never change the task', async () => {
  const proj = projectName();
  await makeProject(proj);
  const t = await task({ project: proj });
  const before = await rowOf(t.id);
  const { p: reader } = await issueFor('coord-reader', ['read'], { projects: [proj] });
  await expect(read({ command: 'coord.unblock', taskId: t.id }, reader)).rejects.toMatchObject({ code: 'forbidden' });
  const { p: writer } = await issueFor('coord-writer', ['read', 'unblock'], { projects: [proj] });
  await expect(read({ command: 'coord.unblock', taskId: t.id }, writer)).rejects.toMatchObject({ code: 'not_configured' });
  await expect(read({ command: 'decide', taskId: t.id, decision: 'approve' }, writer)).rejects.toMatchObject({ code: 'forbidden' });
  expect(await rowOf(t.id)).toEqual(before);
  const audits = await db.db.query<[Array<{ outcome: string; actor: string; actor_kind: string; command: string }>]>(
    'SELECT outcome, actor, actor_kind, command FROM ops_audit WHERE actor = $writer OR actor = $reader;',
    { writer: `coordinator:${writer.sub}`, reader: `coordinator:${reader.sub}` });
  expect(audits[0]).toEqual(expect.arrayContaining([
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
