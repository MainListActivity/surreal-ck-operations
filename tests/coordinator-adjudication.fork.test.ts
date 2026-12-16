// #2356 coordinator adjudication on the isolated company fork. A verdict is recorded once per submission: forward leaves the
// task to the independent reviewer; supplement and rework return it with the reasons in the audit; the seat cannot accept
// work, and nobody judges their own submission. Runs with RUN_SCK_WORKTREE_FORK_TESTS=1 (scripts/test-worktrees.ts).
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { loadDatabaseConfig } from '../src/config.ts';
import { CompanyDatabase } from '../src/database.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import type { ClaimResult, TaskView } from '../src/contracts.ts';
import { SELF_TEST_REPORT_FILE, type SelfTestReport } from '../src/self-test.ts';
import { selfTestReaderFor } from '../src/self-test-files.ts';

setDefaultTimeout(180_000);
const fork = process.env.RUN_SCK_WORKTREE_FORK_TESTS === '1' ? test : test.skip;
const NS = 'sck_coordinator_adjudication_test';
const database = new CompanyDatabase({ ...loadDatabaseConfig(), namespace: NS, database: 'control_plane' });
const enrollment = new LocalEnrollmentAdmin(database);
const evidenceRoot = mkdtempSync(join(tmpdir(), 'sck-coordinator-evidence-'));
const core = new SurrealCompanyCore(database, { selfTestReader: selfTestReaderFor(evidenceRoot) });
const tokens: Record<string, string> = {};
const key = () => crypto.randomUUID();
const HEAD = '1'.repeat(40);
const SHOT = 'shots/step-1.png';
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const proofOf = (c: ClaimResult | { task: TaskView; deliveryId: string; fence: number }, version = c.task.version) =>
  ({ taskId: c.task.id, deliveryId: c.deliveryId, fence: c.fence, expectedVersion: version });

interface AuditRecord {
  action: string;
  adjudication?: { key: string; verdict: string; reasons: Array<{ code: string; acIds: string[] }> };
}

beforeAll(async () => {
  await database.connect();
  await database.db.query(`DEFINE NAMESPACE IF NOT EXISTS ${NS};`);
  await database.db.use({ namespace: NS });
  await database.db.query('REMOVE DATABASE IF EXISTS control_plane;');
  await database.bootstrap();
  for (const [name, role, caps] of [
    ['owner', 'owner', ['execute', 'review', 'manage']],
    ['eng-a', 'engineering', ['execute', 'review']],
    ['eng-b', 'engineering', ['execute', 'review']],
    ['eng-self', 'engineering', ['execute', 'coordinate']],
    ['coord', 'product', ['coordinate']],
    ['coord-2', 'product', ['coordinate']],
  ] as const) tokens[name] = await enrollment.enroll(`t-${name}`, role, caps);
}, 30_000);
afterAll(async () => { await database.close(); rmSync(evidenceRoot, { recursive: true, force: true }); });
// The tests share one fork; clear the employee-side lease marker so a refused claim in one test cannot mask another.
beforeEach(async () => { await database.db.query('UPDATE employee SET active_task = NONE;'); });

const taskDir = (taskId: string) => join(evidenceRoot, taskId);
/** Writes one submission's self-test report and the screenshot it indexes; by default one passed step with its evidence. */
function stage(taskId: string, over: Partial<SelfTestReport> = {}): void {
  mkdirSync(join(taskDir(taskId), 'shots'), { recursive: true });
  writeFileSync(join(taskDir(taskId), SHOT), 'png-step-1');
  const body: SelfTestReport = {
    schema: 'self-test-report/v1', taskId, targetSha: HEAD, targetVersion: '0.13.112',
    environment: { name: '真实浏览器 Chrome', client: 'browser', entry: 'https://ops.example.invalid/coordinator' },
    startedAt: '2026-12-16T07:00:00.000Z', finishedAt: '2026-12-16T07:10:00.000Z',
    steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开协调面板', expected: '显示待裁决送审', actual: '显示待裁决送审', result: 'pass', evidence: [SHOT] }],
    unfinished: [],
    evidence: [{ path: SHOT, sha256: digest('png-step-1'), capturedAt: '2026-12-16T07:05:00.000Z' }],
    summary: { total: 1, passed: 1, failed: 0, notRun: 0 },
    rollback: '回退到 0.13.111 发行包即可',
    ...over,
  };
  writeFileSync(join(taskDir(taskId), SELF_TEST_REPORT_FILE), JSON.stringify(body));
}
/** A code task the executor has submitted for independent review at HEAD. */
async function submitted(executor = 'eng-a'): Promise<string> {
  const task = await core.createTask(tokens.owner, {
    title: '协调席裁决夹具', context: '协调席自测裁决的夹具任务，验证裁决、退回与去重边界。',
    executorRole: 'engineering', reviewerRole: 'engineering', workIntent: { kind: 'code' }, idempotencyKey: key(),
  });
  const claim = await core.claim(tokens[executor], task.id);
  await core.submit(tokens[executor], proofOf(claim), { text: '自测完成并提交独立复核，报告与证据已归档到任务证据目录。', idempotencyKey: key(), acceptance: { sha: HEAD } });
  return task.id;
}
async function auditsOf(taskId: string, action: string): Promise<AuditRecord[]> {
  const [rows] = await database.db.query<[AuditRecord[]]>(
    'SELECT action, adjudication FROM audit WHERE task = $task AND action = $action;',
    { task: new RecordId('task', taskId), action },
  );
  return rows ?? [];
}

fork('forward: a complete report is recorded once, and the independent reviewer still accepts the task', async () => {
  const taskId = await submitted();
  stage(taskId);
  const verdict = await core.adjudicateSelfTest(tokens.coord, { taskId });
  expect(verdict).toMatchObject({ verdict: 'forward', reasons: [], replayed: false, state: 'review', head: HEAD });
  expect(await auditsOf(taskId, 'coordinator_adjudication')).toHaveLength(1);
  expect(await auditsOf(taskId, 'return')).toHaveLength(0);
  // Independent review is unchanged: the seat cannot accept what it judged; the reviewer still accepts.
  const review = await core.claim(tokens['eng-b'], taskId);
  const refused = await core.accept(tokens.coord, proofOf(review), { text: '协调席不得接收送审，只能放行或退回。', idempotencyKey: key() }).then(() => false, () => true);
  expect(refused).toBe(true);
  expect((await core.getTask(tokens.owner, taskId)).state).toBe('review');
  const accepted = await core.accept(tokens['eng-b'], proofOf(review), { text: '独立复核通过：协调席只放行，接收由复核人签署。', idempotencyKey: key() });
  expect(accepted.state).toBe('done');
});

fork('a repeated question, or another coordinator session, reads the first answer back with no second record', async () => {
  const taskId = await submitted();
  stage(taskId);
  const first = await core.adjudicateSelfTest(tokens.coord, { taskId });
  const retry = await core.adjudicateSelfTest(tokens.coord, { taskId });
  const otherSession = await core.adjudicateSelfTest(tokens['coord-2'], { taskId });
  expect(retry).toMatchObject({ replayed: true, verdict: 'forward', key: first.key });
  expect(otherSession).toMatchObject({ replayed: true, verdict: 'forward', key: first.key });
  expect(await auditsOf(taskId, 'coordinator_adjudication')).toHaveLength(1);
});

fork('two sessions asking at the same moment record one answer between them', async () => {
  const taskId = await submitted();
  stage(taskId);
  const [a, b] = await Promise.all([
    core.adjudicateSelfTest(tokens.coord, { taskId }),
    core.adjudicateSelfTest(tokens['coord-2'], { taskId }),
  ]);
  expect(a.key).toBe(b.key);
  expect([a.replayed, b.replayed].filter(Boolean)).toHaveLength(1);
  expect(await auditsOf(taskId, 'coordinator_adjudication')).toHaveLength(1);
});

fork('supplement: missing evidence returns the task to ready, and the reasons sit in the audit the executor reads', async () => {
  const taskId = await submitted();
  const verdict = await core.adjudicateSelfTest(tokens.coord, { taskId });
  expect(verdict).toMatchObject({ verdict: 'supplement', replayed: false, state: 'ready' });
  expect(verdict.reasons.map(reason => reason.code)).toEqual(['report_missing']);
  const [returned] = await auditsOf(taskId, 'return');
  expect(returned?.adjudication?.verdict).toBe('supplement');
  expect(returned?.adjudication?.reasons.map(reason => reason.code)).toEqual(['report_missing']);
  expect((await core.getTask(tokens.owner, taskId)).state).toBe('ready');
  // The executor takes the task back; a retry of the same question still reads the first answer.
  const again = await core.claim(tokens['eng-a'], taskId);
  expect(again.task.state).toBe('doing');
  expect((await core.adjudicateSelfTest(tokens.coord, { taskId })).replayed).toBe(true);
});

fork('rework: a failed step with its evidence goes back for rework and names the acceptance item', async () => {
  const taskId = await submitted();
  stage(taskId, {
    steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '提交表单', expected: '保存成功', actual: '服务端返回 500', result: 'fail', evidence: [SHOT] }],
    summary: { total: 1, passed: 0, failed: 1, notRun: 0 },
  });
  const verdict = await core.adjudicateSelfTest(tokens.coord, { taskId });
  expect(verdict.verdict).toBe('rework');
  expect(verdict.state).toBe('ready');
  expect(verdict.reasons.find(reason => reason.code === 'goal_not_met')?.acIds).toEqual(['AC-BASE-IMPL-1']);
});

fork('a stop without evidence goes back for supplement; the same stop with evidence is a goal not met, rework', async () => {
  const bare = await submitted();
  const evidenced = await submitted();
  const twoSteps = (evidence: string[]): Partial<SelfTestReport> => ({
    steps: [
      { id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开协调面板', expected: '显示送审', actual: '显示送审', result: 'pass', evidence: [SHOT] },
      { id: 'S2', acId: 'AC-BASE-IMPL-2', operation: '提交裁决', expected: '记录结果', actual: '', result: 'not_run', evidence },
    ],
    summary: { total: 2, passed: 1, failed: 0, notRun: 1 },
  });
  stage(bare, twoSteps([]));
  stage(evidenced, twoSteps([SHOT]));
  const stopped = await core.adjudicateSelfTest(tokens.coord, { taskId: bare });
  expect(stopped.verdict).toBe('supplement');
  expect(stopped.reasons.map(reason => reason.code)).toContain('stop_without_evidence');
  const notMet = await core.adjudicateSelfTest(tokens.coord, { taskId: evidenced });
  expect(notMet.verdict).toBe('rework');
  expect(notMet.reasons.map(reason => reason.code)).toContain('goal_not_met');
});

fork('conflicting evidence: a digest that no longer matches its file is rework, and is not called fabrication', async () => {
  const taskId = await submitted();
  stage(taskId);
  writeFileSync(join(taskDir(taskId), SHOT), 'edited after the digest was taken');
  const verdict = await core.adjudicateSelfTest(tokens.coord, { taskId });
  expect(verdict.verdict).toBe('rework');
  expect(verdict.reasons.map(reason => reason.code)).toEqual(['evidence_conflict']);
  expect(JSON.stringify(verdict.reasons)).not.toMatch(/造假|伪造|伪证|篡改|作假/);
});

fork('a pass with no evidence is supplement, never rework or a fabrication finding', async () => {
  const taskId = await submitted();
  stage(taskId, {
    steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开协调面板', expected: '显示送审', actual: '显示送审', result: 'pass', evidence: [] }],
    evidence: [],
  });
  const verdict = await core.adjudicateSelfTest(tokens.coord, { taskId });
  expect(verdict.verdict).toBe('supplement');
  expect(verdict.reasons.map(reason => reason.code)).toEqual(['pass_without_evidence']);
});

fork('the executor cannot judge its own submission, and a seat without coordinate cannot judge at all', async () => {
  const own = await submitted('eng-self');
  stage(own);
  await expect(core.adjudicateSelfTest(tokens['eng-self'], { taskId: own })).rejects.toMatchObject({ code: 'self_review' });
  const other = await submitted('eng-a');
  stage(other);
  await expect(core.adjudicateSelfTest(tokens['eng-b'], { taskId: other })).rejects.toMatchObject({ code: 'forbidden' });
  expect(await auditsOf(own, 'coordinator_adjudication')).toHaveLength(0);
  expect(await auditsOf(other, 'coordinator_adjudication')).toHaveLength(0);
});

fork('a task not awaiting review is refused, and a reviewer holding a submitted task is not returned out from under them', async () => {
  const task = await core.createTask(tokens.owner, {
    title: '协调席非送审态', context: '尚未送审的任务不得被裁决。', executorRole: 'engineering', reviewerRole: 'engineering',
    workIntent: { kind: 'code' }, idempotencyKey: key(),
  });
  await core.claim(tokens['eng-a'], task.id);
  await expect(core.adjudicateSelfTest(tokens.coord, { taskId: task.id })).rejects.toMatchObject({ code: 'conflict' });
  // The seat above still holds its task, so the submission for the reviewer comes from the other executor seat.
  const held = await submitted('eng-self');
  stage(held, { steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开', expected: '显示', actual: '显示', result: 'pass', evidence: [] }], evidence: [] });
  await core.claim(tokens['eng-b'], held);
  await expect(core.adjudicateSelfTest(tokens.coord, { taskId: held })).rejects.toMatchObject({ code: 'already_claimed' });
  expect((await core.getTask(tokens.owner, held)).state).toBe('review');
});

fork('a coordinator seat cannot also hold review: enrollment refuses the pair, and a seat that gains review is refused', async () => {
  await expect(enrollment.enroll('t-coord-review', 'engineering', ['coordinate', 'review'])).rejects.toMatchObject({ code: 'invalid' });
  const seat = await enrollment.enroll('t-coord-widened', 'product', ['coordinate']);
  // A grant made outside enrollment is still refused when the seat judges.
  await database.db.query('UPDATE employee SET capabilities = $caps WHERE id = $id;', {
    caps: ['coordinate', 'review'], id: new RecordId('employee', 't-coord-widened'),
  });
  const taskId = await submitted();
  stage(taskId);
  await expect(core.adjudicateSelfTest(seat, { taskId })).rejects.toMatchObject({ code: 'forbidden' });
  expect(await auditsOf(taskId, 'coordinator_adjudication')).toHaveLength(0);
  expect((await core.getTask(tokens.owner, taskId)).state).toBe('review');
});

fork('without a configured report reader the seat reads no report, and a task id that could leave the root is invalid', async () => {
  const bare = new SurrealCompanyCore(database);
  const taskId = await submitted();
  await expect(bare.adjudicateSelfTest(tokens.coord, { taskId })).rejects.toMatchObject({ code: 'not_configured' });
  await expect(core.adjudicateSelfTest(tokens.coord, { taskId: '../escape' })).rejects.toMatchObject({ code: 'invalid' });
});
