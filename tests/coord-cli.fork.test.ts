import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { issueCoordPrincipal, parseCoordIssue } from '../src/coordinator.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { CompanyDatabase } from '../src/database.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import { createCoordHttp } from '../src/runner/coord-http.ts';
import type { Company } from '../src/runner/company.ts';
import { SELF_TEST_REPORT_FILE } from '../src/self-test.ts';
import { selfTestReaderFor } from '../src/self-test-files.ts';

setDefaultTimeout(60000);
// 协调 CLI 的真实入口（#2365）：scripts/sck.sh coord <sub> <command> '<JSON>' 打到真实的 /api/coord/* 接口，
// 跑在隔离 fork 库上（与 owner-commands.fork.test.ts 同一个门控）：不碰生产数据，也不装发行版。
const run = process.env.RUN_SCK_OWNER_COMMANDS_TESTS === '1' ? test : test.skip;

const REPO_ROOT = join(import.meta.dir, '..');
const isoMs = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let dir: string, serviceHome: string, server: ReturnType<typeof Bun.spawn>, db: CompanyDatabase, core: SurrealCompanyCore;
let http: ReturnType<typeof Bun.serve>, port: number, gm: string, token = '', sub = '';

beforeAll(async () => {
  if (process.env.RUN_SCK_OWNER_COMMANDS_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-coord-cli-')));
  serviceHome = join(dir, 'service');
  mkdirSync(join(serviceHome, 'private', 'coord'), { recursive: true });
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  port = listener.port!; listener.stop(true);
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', 'fixture-only', '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await Bun.sleep(25); }
  db = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, rootUser: 'root', rootPassword: 'fixture-only', namespace: 'coord_cli_fixture', database: 'control_plane' });
  await db.connect(); await db.bootstrap();
  core = new SurrealCompanyCore(db);
  gm = await new LocalEnrollmentAdmin(db).enroll('coord-cli-gm', 'owner', ['execute', 'review', 'manage']);
  // 真实的接口处理器：与线上同一条 /api/coord/* 路径（鉴权、能力、范围、审计都在里面）。
  const handler = createCoordHttp({ company: async () => ({ db, reclaimWorktree: undefined, selfTestReader: selfTestReaderFor(join(dir, 'evidence')) }) as unknown as Company });
  http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  const httpPort = http.port;
  // 签发一个协调身份，令牌按路径写进服务目录（CLI 只按路径读，不打印）。读、席位与裁决同一份身份。
  sub = 'coord-cli';
  const issued = await issueCoordPrincipal(db.db, parseCoordIssue({ sub, label: 'CLI 验证', projects: ['coord-cli-proj'], capabilities: ['read', 'takeover', 'adjudicate'] }), { now: new Date(), issuedBy: 'owner:test' });
  token = issued.token;
  writeFileSync(join(serviceHome, 'private', 'coord', `${sub}.token`), `${token}\n`, { mode: 0o600 });
  writeFileSync(join(serviceHome, 'private', 'service.env'), `SCK_PREVIEW_PORT=${httpPort}\n`);
});

afterAll(async () => {
  if (!dir) return;
  http?.stop(true);
  await db.close();
  server.kill(); await server.exited;
  rmSync(dir, { recursive: true, force: true });
});

/** 真实 CLI：scripts/sck.sh coord <sub> <command> '<JSON>'。 */
const cli = async (command: string, payload: Record<string, unknown>) => {
  const proc = Bun.spawn(['sh', join(REPO_ROOT, 'scripts', 'sck.sh'), 'coord', sub, command, JSON.stringify(payload)], {
    env: { ...process.env, SCK_SERVICE_HOME: serviceHome }, stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // 验证运行时可选把每次真实 CLI 的入参与输出落到指定文件，供任务证据附上同 SHA 的实际 CLI 回执。
  const transscript = process.env.SCK_COORD_CLI_TRANSCRIPT;
  if (transscript) appendFileSync(transscript, `${JSON.stringify({ command, payload, exitCode: code, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 500) })}\n`, { encoding: 'utf8' });
  return { stdout: stdout, stderr, code };
};

run('the real CLI reads the progress and the task of an in-scope task, and the times are real', async () => {
  await db.db.query('CREATE $p CONTENT { name: $name, repo_path: $repo };', { p: new RecordId('project', 'coord-cli-proj'), name: 'coord-cli-proj', repo: '/tmp/coord-cli' });
  const t = await core.createTask(gm, { title: 'CLI 验证任务', context: 'fixture', executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: 'coord-cli-1' } as never);
  await db.db.query('UPDATE $t SET project = $project WHERE id = $t;', { t: new RecordId('task', t.id), project: new RecordId('project', 'coord-cli-proj') });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'submit', evidence: '自测通过', at: time::now() };", { t: new RecordId('task', t.id) });
  await db.db.query("CREATE acceptance_evidence CONTENT { task: $t, ac_id: 'ac-1', kind: 'machine', sha: 'abc123', evidence_type: 'ci-run', source: { url: 'https://example.invalid/run/1' }, verified: true, verifier: 'ci', actor: 'system', at: time::now(), criteria_version: 1, task_version: 1, digest: $digest };",
    { t: new RecordId('task', t.id), digest: crypto.randomUUID() });

  const progress = await cli('coord.progress', { limit: 10 });
  expect(progress.code).toBe(0);
  const listed = JSON.parse(progress.stdout) as { tasks: Array<{ taskId: string; holder: string | null }>; total: number };
  expect(listed.tasks.map((item) => item.taskId)).toContain(t.id);
  expect(listed.total).toBe(1);
  // 活跃租约时进度带负责人，租约过期后不再显示。
  await db.db.query("UPDATE $t SET state = 'doing', current_employee = 'cli-holder', lease_expires_at = time::unix(time::now()) + 3600;", { t: new RecordId('task', t.id) });
  const leased = JSON.parse((await cli('coord.progress', { limit: 10 })).stdout) as { tasks: Array<{ taskId: string; holder: string | null }> };
  expect(leased.tasks.find((item) => item.taskId === t.id)?.holder).toBe('cli-holder');
  await db.db.query('UPDATE $t SET lease_expires_at = time::unix(time::now()) - 10;', { t: new RecordId('task', t.id) });
  const expired = JSON.parse((await cli('coord.progress', { limit: 10 })).stdout) as { tasks: Array<{ taskId: string; holder: string | null }> };
  expect(expired.tasks.find((item) => item.taskId === t.id)?.holder).toBeNull();

  const detail = await cli('coord.task', { taskId: t.id });
  expect(detail.code).toBe(0);
  const view = JSON.parse(detail.stdout) as { reports: Array<{ at: string | null; action: string }>; evidence: Array<{ at: string | null; acId: string }> };
  expect(view.reports[0].at).toMatch(isoMs);
  expect(view.reports[0].action).toBe('submit');
  expect(view.evidence[0].at).toMatch(isoMs);
  expect(view.evidence[0].acId).toBe('ac-1');
});

run('the interface refuses an employee credential and an owner token, and an out-of-scope task is the same refusal as a missing one', async () => {
  const post = async (bearer: string, command: string, payload: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${http.port}/api/coord/${command}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` }, body: JSON.stringify({ command, ...payload }),
    });
    return { status: response.status, body: await response.json() as { error?: string; code?: string } };
  };
  // 员工凭证与老板令牌在协调接口上都不被接受，也不泄露任何任务内容。
  for (const bearer of ['sck_employee_credential', 'sck_owner_token']) {
    const denied = await post(bearer, 'coord.progress', { limit: 10 });
    expect(denied.status).toBe(401);
    expect(denied.body.error).toBe('协调凭证无效');
  }
  const t = await core.createTask(gm, { title: '范围外任务', context: 'fixture', executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: 'coord-cli-2' } as never);
  const outside = await post(token, 'coord.task', { taskId: t.id });
  const missing = await post(token, 'coord.task', { taskId: `missing-${crypto.randomUUID()}` });
  expect(outside.status).toBe(403);
  expect(missing.status).toBe(403);
  expect(outside.body.error).toBe(missing.body.error);
});

run('the real CLI keeps one seat across sessions with real times, and a replay reads the first handoff back', async () => {
  const requestKey = `cli-${crypto.randomUUID()}`;
  const taken = await cli('coord.takeover', { seat: 'cli-seat', session: 'cli-sess-a', expectedRevision: 0, handoff: '第一棒交接：先读审计再续接。', requestKey });
  expect(taken.code).toBe(0);
  const first = JSON.parse(taken.stdout) as { revision: number; session: string; at: string | null };
  expect(first).toMatchObject({ revision: 1, session: 'cli-sess-a' });
  expect(first.at).toMatch(isoMs);
  // 同 requestKey 重放读回首次结果，不推进修订。
  const replay = JSON.parse((await cli('coord.takeover', { seat: 'cli-seat', session: 'cli-sess-a', expectedRevision: 0, handoff: '第一棒交接：先读审计再续接。', requestKey })).stdout) as { revision: number };
  expect(replay.revision).toBe(1);
  // 另一会话以当前修订接手同一个席位：席位是同一份身份的，不按会话分裂。
  const next = await cli('coord.takeover', { seat: 'cli-seat', session: 'cli-sess-b', expectedRevision: 1, handoff: '第二棒交接：继续核对。', requestKey: `cli-${crypto.randomUUID()}` });
  expect(next.code).toBe(0);
  const second = JSON.parse(next.stdout) as { revision: number; session: string; at: string | null };
  expect(second).toMatchObject({ revision: 2, session: 'cli-sess-b' });
  expect(second.at).toMatch(isoMs);
  const seat = JSON.parse((await cli('coord.seat', { seat: 'cli-seat' })).stdout) as
    { current: { revision: number; session: string; at: string | null } | null; history: Array<{ session: string; at: string | null }> };
  expect(seat.current).toMatchObject({ revision: 2, session: 'cli-sess-b' });
  expect(seat.current?.at).toMatch(isoMs);
  expect(seat.history.map((item) => item.session)).toContain('cli-sess-a');
  expect(seat.history.every((item) => item.at !== null)).toBe(true);
});

run('the real CLI adjudicates a submitted report, and a replay from another session reads the same answer back without a second record', async () => {
  const head = 'a'.repeat(40);
  const task = await core.createTask(gm, { title: 'CLI 裁决任务', context: 'fixture', executorRole: 'engineering', reviewerRole: 'qa', idempotencyKey: 'coord-cli-3' } as never);
  const taskRecord = new RecordId('task', task.id);
  await db.db.query('UPDATE $t SET project = $project WHERE id = $t;', { t: taskRecord, project: new RecordId('project', 'coord-cli-proj') });
  await db.db.query("UPDATE $t SET state = 'review', submitted_by = 'fixture-worker', acceptance_head = $head, acceptance_criteria = $criteria, version = 1 WHERE id = $t;",
    { t: taskRecord, head, criteria: [{ id: 'AC1', text: '真实 CLI 读到时间与排序' }] });
  await db.db.query("CREATE audit CONTENT { task: $t, actor: 'fixture-worker', action: 'submit', evidence: '自测报告已提交', version: 1, at: time::now() };", { t: taskRecord });
  const file = 'shots/step-1.png';
  const content = 'png-step-1';
  const taskDir = join(dir, 'evidence', task.id);
  mkdirSync(join(taskDir, 'shots'), { recursive: true });
  writeFileSync(join(taskDir, file), content);
  writeFileSync(join(taskDir, SELF_TEST_REPORT_FILE), JSON.stringify({
    schema: 'self-test-report/v1', taskId: task.id, targetSha: head, targetVersion: '0.13.118',
    environment: { name: '真实 CLI + fork 隔离库', client: 'cli', entry: 'sck coord coord-cli coord.task' },
    startedAt: '2026-12-16T10:00:00.000Z', finishedAt: '2026-12-16T10:05:00.000Z',
    steps: [{ id: 'S1', acId: 'AC1', operation: '读 coord.task', expected: '报告与证据时间非空', actual: '时间非空', result: 'pass', evidence: [file] }],
    unfinished: [],
    evidence: [{ path: file, sha256: createHash('sha256').update(content).digest('hex'), capturedAt: '2026-12-16T10:04:00.000Z' }],
    summary: { total: 1, passed: 1, failed: 0, notRun: 0 },
    rollback: '删除隔离库目录即可回滚，任务回到 ready 重新派工。',
  }));
  const first = await cli('coord.adjudicate', { taskId: task.id, seat: 'cli-seat', session: 'cli-sess-a' });
  expect(first.code).toBe(0);
  const verdict = JSON.parse(first.stdout) as { verdict: string; replayed: boolean; state: string; key: string; scopeBasis: string };
  expect(verdict).toMatchObject({ verdict: 'forward', replayed: false, state: 'review' });
  expect(verdict.scopeBasis).toContain('项目');
  const again = await cli('coord.adjudicate', { taskId: task.id, seat: 'cli-seat', session: 'cli-sess-b' });
  expect(again.code).toBe(0);
  expect(JSON.parse(again.stdout)).toMatchObject({ verdict: 'forward', replayed: true, key: verdict.key });
  const [rows] = await db.db.query<[Array<{ n: number }>]>("SELECT count() AS n FROM audit WHERE task = $t AND action = 'coordinator_adjudication';", { t: taskRecord });
  expect(rows[0].n).toBe(1);
  const [stored] = await db.db.query<[Array<{ state: string }>]>('SELECT state FROM $t;', { t: taskRecord });
  expect(stored[0].state).toBe('review');
});
