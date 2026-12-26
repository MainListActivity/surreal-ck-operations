// 精简验收矩阵（0.13.142）：真实公司 fork 上的阶段交接——工程派工 → 同轮交卷 → 独立 QA 复核。
// 工程与 QA 拿到的是同一条冻结验收矩阵（逐字节相同）；越权与自审由真实核心拒绝。
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadDatabaseConfig } from '../src/config.ts';
import { CompanyDatabase } from '../src/database.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import { workContext } from '../src/work-context.ts';
import type { AcceptanceSourceAdapter } from '../src/acceptance.ts';

setDefaultTimeout(180_000);
const fork = process.env.RUN_SCK_WORKTREE_FORK_TESTS === '1' ? test : test.skip;
const NS = 'sck_acceptance_matrix_test';
const database = new CompanyDatabase({ ...loadDatabaseConfig(), namespace: NS, database: 'control_plane' });
const credDir = join(tmpdir(), 'sck-acceptance-matrix-');
const enrollment = new LocalEnrollmentAdmin(database);
// 隔离库上的确定性 CI 来源替身：只验证“按声明 sha 记录了机器证据”，不访问网络、不碰生产。
const adapter: AcceptanceSourceAdapter = {
  async verify(input) {
    return { ok: true, sha: input.sha, at: new Date().toISOString(), source: { provider: 'github-actions', runUrl: input.runUrl } };
  },
};
const core = new SurrealCompanyCore(database, { acceptance: { adapter } });
const tokens: Record<string, string> = {};
const key = () => crypto.randomUUID();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/** 派工文件 task.md 里的验收矩阵段（真实入口：work-context 写的 task.md 就是 brief.ts 的 taskBrief）。 */
const matrixOf = (md: string): string => {
  const start = md.indexOf('## 验收矩阵');
  if (start < 0) return '';
  const end = md.indexOf('\n## ', start + 1);
  return end < 0 ? md.slice(start) : md.slice(start, end);
};
const FROZEN = '【同一冻结矩阵，工程自测与独立 QA 都必做】M1 真实入口两侧一致；M2 覆盖多条/长文本/缺失/旧版/返工；M3 真实 fork 阶段交接与独立复核；M4 同一 PR 与精确 head';

beforeAll(async () => {
  await database.connect();
  await database.db.query(`DEFINE NAMESPACE IF NOT EXISTS ${NS};`);
  await database.db.use({ namespace: NS });
  await database.db.query('REMOVE DATABASE IF EXISTS control_plane;');
  await database.bootstrap();
  for (const [name, role, caps] of [
    ['owner', 'owner', ['execute', 'review', 'manage']],
    ['eng', 'engineering', ['execute', 'review']],
    // 独立 QA 只有复核能力：没有执行能力，越权执行由真实核心拒绝。
    ['qa', 'qa', ['review']],
  ] as const) tokens[name] = await enrollment.enroll(`m-${name}`, role, caps as never);
  const gate = await core.acceptanceGate(tokens.owner);
  if (gate.enabled !== true) {
    await core.setAcceptanceGate(tokens.owner, { enabled: true, reason: '矩阵端到端样本需要服务端基线验收条目', expectedVersion: gate.version, idempotencyKey: key() });
  }
}, 30_000);
afterAll(async () => { await database.close(); rmSync(credDir, { recursive: true, force: true }); });
beforeEach(async () => { await database.db.query('UPDATE employee SET active_task = NONE;'); });

fork('工程派工与独立 QA 复核拿到同一段冻结验收矩阵', async () => {
  const task = await core.createTask(tokens.owner, { title: '矩阵端到端样本', context: '隔离 fork 上的合成样本，不接触生产。',
    executorRole: 'engineering', reviewerRole: 'qa', requirement: '按需求正文实现并自测。', acceptanceText: FROZEN,
    workIntent: { kind: 'code' }, idempotencyKey: key() });
  // 服务端基线验收条目（code=true 的冻结验收事实）确实落在任务上。
  expect(task.acceptanceCriteria?.map(criterion => criterion.id)).toEqual(['AC-BASE-IMPL-1', 'AC-BASE-IMPL-2']);

  const engineering = await core.claim(tokens.eng, task.id);
  const engineeringMd = workContext(engineering, 'dispatched').files.find(file => file.name === 'task.md')!.text;
  const engineeringMatrix = matrixOf(engineeringMd);
  expect(engineeringMatrix).not.toBe('');
  expect(engineeringMatrix).toContain('AC-BASE-IMPL-1');
  expect(engineeringMatrix).toContain('AC-T1');

  await core.recordAcceptanceEvidence(tokens.eng, { taskId: task.id, acId: 'AC-BASE-IMPL-1', sha: 'matrix-head-1',
    source: { provider: 'github-actions', runUrl: 'https://github.com/o/r/actions/runs/1' }, idempotencyKey: key() });
  await core.submit(tokens.eng, { taskId: engineering.task.id, deliveryId: engineering.deliveryId, fence: engineering.fence, expectedVersion: engineering.task.version },
    { text: '工程自测通过，提交成果与证据路径见报告。', acceptance: { sha: 'matrix-head-1' }, idempotencyKey: key() });

  const review = await core.claim(tokens.qa, task.id);
  expect(review.task.state).toBe('review');
  const reviewMd = workContext(review, 'dispatched').files.find(file => file.name === 'task.md')!.text;
  const reviewMatrix = matrixOf(reviewMd);
  // 两侧同一段：逐字节相同，条目数与哈希一致；差异只在阶段内容（待复核成果）。
  expect(reviewMatrix).toBe(engineeringMatrix);
  expect(sha(reviewMatrix)).toBe(sha(engineeringMatrix));
  expect(reviewMatrix.match(/^AC-/gm)!.length).toBe(engineeringMatrix.match(/^AC-/gm)!.length);
  expect(reviewMd).toContain('## 待复核成果');
  expect(reviewMd).not.toBe(engineeringMd);

  console.log(JSON.stringify({
    matrixBytes: Buffer.byteLength(reviewMatrix),
    entries: reviewMatrix.match(/^AC-/gm)!.length,
    matrixSha256: sha(reviewMatrix),
    engineeringTaskMdBytes: Buffer.byteLength(engineeringMd),
    reviewTaskMdBytes: Buffer.byteLength(reviewMd),
  }));
});

fork('越权与自审由真实核心拒绝：QA 不能执行，提交者不能自审', async () => {
  const task = await core.createTask(tokens.owner, { title: '矩阵负例样本', context: '隔离 fork 上的合成样本，不接触生产。',
    executorRole: 'engineering', reviewerRole: 'qa', requirement: '按需求正文实现并自测。', acceptanceText: FROZEN,
    workIntent: { kind: 'code' }, idempotencyKey: key() });
  const engineering = await core.claim(tokens.eng, task.id);
  // 只有复核能力的 QA 抢执行阶段的任务：真实核心拒绝（execute denied）。
  await expect(core.claim(tokens.qa, task.id)).rejects.toMatchObject({ code: 'forbidden' });
  await core.recordAcceptanceEvidence(tokens.eng, { taskId: task.id, acId: 'AC-BASE-IMPL-1', sha: 'matrix-head-1',
    source: { provider: 'github-actions', runUrl: 'https://github.com/o/r/actions/runs/1' }, idempotencyKey: key() });
  await core.submit(tokens.eng, { taskId: engineering.task.id, deliveryId: engineering.deliveryId, fence: engineering.fence, expectedVersion: engineering.task.version },
    { text: '工程自测通过，提交成果与证据路径见报告。', acceptance: { sha: 'matrix-head-1' }, idempotencyKey: key() });
  // 提交者自己去复核：真实核心拒绝（self review denied）。
  await expect(core.claim(tokens.eng, task.id)).rejects.toMatchObject({ code: 'self_review' });
});
