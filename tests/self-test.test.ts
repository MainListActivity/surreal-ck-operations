// #2356 coordinator adjudication of a self-test report: the verdict boundaries and the reads behind them. Pure: no database.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SELF_TEST_REPORT_FILE, SELF_TEST_REPORT_MAX_BYTES, adjudicationKey, adjudicationText, judgeSelfTest, requiredExecutorSelfTestIds,
  type ReportFacts, type SelfTestReport,
} from '../src/self-test.ts';
import { readSelfTestFacts, selfTestDirFor } from '../src/self-test-files.ts';
import { validateAcceptanceCriteria } from '../src/acceptance.ts';

const HEAD = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
const OTHER = 'c'.repeat(64);
const CRITERIA = ['AC-BASE-IMPL-1', 'AC-BASE-IMPL-2'];
const SHOT = 'shots/step-1.png';
const CAPTURED = '2026-12-16T07:05:00.000Z';

const report = (over: Partial<SelfTestReport> = {}): SelfTestReport => ({
  schema: 'self-test-report/v1',
  taskId: 'task-2356',
  targetSha: HEAD,
  targetVersion: '0.13.112',
  environment: { name: '真实浏览器 Chrome', client: 'browser', entry: 'https://ops.example.invalid/console' },
  startedAt: '2026-12-16T07:00:00.000Z',
  finishedAt: '2026-12-16T07:10:00.000Z',
  steps: [
    { id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开协调面板', expected: '显示待裁决送审', actual: '显示待裁决送审', result: 'pass', evidence: [SHOT] },
  ],
  unfinished: [],
  evidence: [{ path: SHOT, sha256: DIGEST, capturedAt: CAPTURED }],
  summary: { total: 1, passed: 1, failed: 0, notRun: 0 },
  rollback: '回退到 0.13.111 发行包即可',
  ...over,
});

const parsed = (body: SelfTestReport, states: Record<string, 'verified' | 'missing' | 'out_of_scope' | 'hash_mismatch'> = {}): ReportFacts => ({
  status: 'parsed',
  rawSha256: DIGEST,
  report: body,
  evidence: new Map(body.evidence.map(entry => {
    const state = states[entry.path] ?? 'verified';
    return [entry.path, {
      path: entry.path,
      declaredSha256: entry.sha256,
      state,
      actualSha256: state === 'verified' ? entry.sha256 : state === 'hash_mismatch' ? OTHER : null,
    }];
  })),
});

const judgeAt = (facts: ReportFacts, head: string | undefined) =>
  judgeSelfTest({ taskId: 'task-2356', head, criteria: CRITERIA, facts });
const judge = (facts: ReportFacts) => judgeAt(facts, HEAD);
const codesOf = (verdict: ReturnType<typeof judge>) => verdict.reasons.map(reason => reason.code);
const FABRICATION = /造假|伪造|伪证|篡改|作假/;

describe('verdict: complete evidence goes forward, missing or unverifiable evidence goes back', () => {
  test('a complete, consistent report goes forward with no reason (complete evidence is released)', () => {
    const verdict = judge(parsed(report()));
    expect(verdict).toEqual({ verdict: 'forward', reasons: [] });
  });

  test('a missing report goes back for supplement, not rework', () => {
    const verdict = judge({ status: 'missing' });
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toEqual(['report_missing']);
  });

  test('an invalid report goes back for supplement with the reason it failed', () => {
    const verdict = judge({ status: 'invalid', detail: '不是合法 JSON', rawSha256: null });
    expect(verdict.verdict).toBe('supplement');
    expect(verdict.reasons[0]?.detail).toContain('不是合法 JSON');
  });

  test('a report that names another head goes back for supplement against the current submission', () => {
    const verdict = judgeAt(parsed(report()), 'd'.repeat(40));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toContain('target_sha_mismatch');
  });

  test('a submission with no bound head cannot be matched, so the report goes back for supplement', () => {
    const verdict = judgeAt(parsed(report()), undefined);
    expect(verdict.verdict).toBe('supplement');
    expect(verdict.reasons.find(reason => reason.code === 'target_sha_mismatch')?.detail).toContain('未绑定');
  });

  test('a missing rollback plan is supplement', () => {
    const verdict = judge(parsed(report({ rollback: '   ' })));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toEqual(['rollback_missing']);
  });

  test('a failed step is a goal not met, so the task goes back for rework', () => {
    const body = report({
      steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '提交表单', expected: '保存成功', actual: '报错 500', result: 'fail', evidence: [SHOT] }],
      summary: { total: 1, passed: 0, failed: 1, notRun: 0 },
    });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('rework');
    expect(verdict.reasons.find(reason => reason.code === 'goal_not_met')?.acIds).toEqual(['AC-BASE-IMPL-1']);
  });

  test('rework outranks supplement when both kinds of reason are present', () => {
    const verdict = judge(parsed(report({ rollback: '', summary: { total: 1, passed: 0, failed: 0, notRun: 0 } })));
    expect(codesOf(verdict)).toEqual(expect.arrayContaining(['rollback_missing', 'summary_mismatch']));
    expect(verdict.verdict).toBe('rework');
  });
});

describe('coverage of explicitly assigned executor self-tests', () => {
  const ac = { id: 'AC-SEARCH', required: true, kind: 'machine', layer: 'runtime', evidence: 'artifact', verify: 'executor-self-test' };
  const declared = [ac, { ...ac, id: 'AC-EXPORT', legs: ['implement'] }];
  const ids = declared.map(criterion => criterion.id);
  const assess = (steps: SelfTestReport['steps'], unfinished: SelfTestReport['unfinished'] = []) => judgeSelfTest({
    taskId: 'task-2356', head: HEAD, criteria: ids, requiredReportIds: requiredExecutorSelfTestIds(declared, 'task'),
    facts: parsed(report({ steps, unfinished, summary: { total: steps.length, passed: steps.filter(s => s.result === 'pass').length,
      failed: steps.filter(s => s.result === 'fail').length, notRun: steps.filter(s => s.result === 'not_run').length } })),
  });
  const search = { ...report().steps[0]!, id: 'S1', acId: 'AC-SEARCH' };
  const exp = { ...search, id: 'S2', acId: 'AC-EXPORT' };

  test('a passing report missing one explicit item asks for that item only, even when another has multiple steps', () => {
    const out = assess([search, { ...search, id: 'S2' }]);
    expect(out.verdict).toBe('supplement');
    expect(out.reasons.map(r => [r.code, r.acIds])).toEqual([['acceptance_item_unreported', ['AC-EXPORT']]]);
  });
  test('complete coverage forwards only to independent review', () => {
    expect(assess([exp, search])).toEqual({ verdict: 'forward', reasons: [] });
  });
  test('a failed item remains rework even with another item unreported', () => {
    const out = assess([{ ...search, result: 'fail' }]);
    expect(out.verdict).toBe('rework');
    expect(codesOf(out)).toEqual(expect.arrayContaining(['goal_not_met', 'acceptance_item_unreported']));
  });
  test('disclosed but unfinished is not an omission and still cannot pass', () => {
    const unfinished = { stepId: 'S2', acId: 'AC-EXPORT', reason: '客户端导出失败', evidence: [SHOT] };
    expect(codesOf(assess([search], [unfinished]))).toEqual(['goal_not_met']);
    expect(codesOf(assess([search], [{ ...unfinished, evidence: [] }]))).toEqual(['stop_without_evidence']);
  });
  test('only controlled implement-task declarations opt in, not strings, optional AC, CI, sign-off or another leg', () => {
    const other = [null, 'AC-OLD', { id: 'AC-LEGACY' }, { ...ac, id: 'AC-OPT', required: false },
      { ...ac, id: 'AC-CI', layer: 'ci', evidence: 'ci-run' }, { ...ac, id: 'AC-QA', kind: 'human', evidence: 'review-signoff' },
      { ...ac, id: 'AC-DEPLOY', legs: ['deploy'] }, { ...ac, id: 'AC-OTHER', verify: 'probe:other' }];
    expect(requiredExecutorSelfTestIds(other, 'task')).toEqual([]);
    expect(requiredExecutorSelfTestIds([...declared, ...other, ac], 'task')).toEqual(ids);
    expect(requiredExecutorSelfTestIds(declared, 'release')).toEqual([]);
    expect(requiredExecutorSelfTestIds(undefined, 'task')).toEqual([]);
    expect(judgeSelfTest({ taskId: 'task-2356', head: HEAD, criteria: [], facts: parsed(report()) }).verdict).toBe('forward');
  });
});

describe('stopping: a stop without evidence is not accepted, a stop with evidence is a goal not met', () => {
  const stepped = (step: SelfTestReport['steps'][number], unfinished: SelfTestReport['unfinished'] = []) => report({
    steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开协调面板', expected: '显示送审', actual: '显示送审', result: 'pass', evidence: [SHOT] }, step],
    unfinished,
    summary: { total: 2, passed: 1, failed: 0, notRun: step.result === 'not_run' ? 1 : 0 },
  });

  test('a step not run with no evidence is stop_without_evidence, supplement', () => {
    const verdict = judge(parsed(stepped({ id: 'S2', acId: 'AC-BASE-IMPL-2', operation: '提交', expected: '成功', actual: '', result: 'not_run', evidence: [] })));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toContain('stop_without_evidence');
    expect(codesOf(verdict)).not.toContain('goal_not_met');
  });

  test('the same step not run with evidence is a goal not met, rework', () => {
    const verdict = judge(parsed(stepped({ id: 'S2', acId: 'AC-BASE-IMPL-2', operation: '提交', expected: '成功', actual: '', result: 'not_run', evidence: [SHOT] })));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toContain('goal_not_met');
  });

  test('an unfinished item with no evidence is stop_without_evidence, supplement', () => {
    const body = report({
      unfinished: [{ stepId: 'S9', acId: 'AC-BASE-IMPL-2', reason: '环境不可达', evidence: [] }],
      summary: { total: 1, passed: 1, failed: 0, notRun: 0 },
    });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toEqual(['stop_without_evidence']);
  });

  test('an unfinished item with evidence is a goal not met, rework', () => {
    const body = report({
      unfinished: [{ stepId: 'S9', acId: 'AC-BASE-IMPL-2', reason: '环境不可达', evidence: [SHOT] }],
      summary: { total: 1, passed: 1, failed: 0, notRun: 0 },
    });
    expect(judge(parsed(body)).verdict).toBe('rework');
  });
});

describe('conflicting evidence: only verifiable facts are findings, suspicion is not', () => {
  test('a pass with no evidence is supplement and never a fabrication finding', () => {
    const body = report({ steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开', expected: '显示', actual: '显示', result: 'pass', evidence: [] }], evidence: [] });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toEqual(['pass_without_evidence']);
    expect(JSON.stringify(verdict.reasons)).not.toMatch(FABRICATION);
  });

  test('an indexed file whose content no longer matches its digest is a conflict, rework, and is not called fabrication', () => {
    const verdict = judge(parsed(report(), { [SHOT]: 'hash_mismatch' }));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toEqual(['evidence_conflict']);
    expect(verdict.reasons[0]?.acIds).toEqual(['AC-BASE-IMPL-1']);
    expect(JSON.stringify(verdict.reasons)).not.toMatch(FABRICATION);
  });

  test('a step that is both passed and unfinished contradicts itself, rework', () => {
    const body = report({ unfinished: [{ stepId: 'S1', acId: 'AC-BASE-IMPL-1', reason: '又未完成', evidence: [SHOT] }] });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toContain('step_contradiction');
  });

  test('a summary that does not add up to the steps is rework', () => {
    const verdict = judge(parsed(report({ summary: { total: 3, passed: 1, failed: 0, notRun: 0 } })));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toEqual(['summary_mismatch']);
  });

  test('evidence that resolves outside the task directory is rework', () => {
    const verdict = judge(parsed(report(), { [SHOT]: 'out_of_scope' }));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toEqual(['evidence_out_of_scope']);
  });

  test('one path indexed with two digests contradicts its own index, rework', () => {
    const body = report({ evidence: [
      { path: SHOT, sha256: DIGEST, capturedAt: CAPTURED },
      { path: SHOT, sha256: OTHER, capturedAt: CAPTURED },
    ] });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toContain('evidence_index_conflict');
  });

  test('a step id used twice cannot map results one to one, rework', () => {
    const step = { id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开', expected: '显示', actual: '显示', result: 'pass' as const, evidence: [SHOT] };
    const verdict = judge(parsed(report({ steps: [step, step], summary: { total: 2, passed: 2, failed: 0, notRun: 0 } })));
    expect(verdict.verdict).toBe('rework');
    expect(codesOf(verdict)).toContain('step_id_conflict');
  });

  test('a cited file missing from the evidence index is supplement', () => {
    const body = report({ steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开', expected: '显示', actual: '显示', result: 'pass', evidence: [SHOT, 'shots/extra.png'] }], evidence: [{ path: SHOT, sha256: DIGEST, capturedAt: CAPTURED }] });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toContain('evidence_unindexed');
  });

  test('an indexed file absent from disk is supplement', () => {
    const verdict = judge(parsed(report(), { [SHOT]: 'missing' }));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toEqual(['evidence_missing']);
  });

  test('a step citing an acceptance item the task does not declare is supplement', () => {
    const body = report({ steps: [{ id: 'S1', acId: 'AC-UNKNOWN', operation: '打开', expected: '显示', actual: '显示', result: 'pass', evidence: [SHOT] }] });
    const verdict = judge(parsed(body));
    expect(verdict.verdict).toBe('supplement');
    expect(codesOf(verdict)).toContain('acceptance_item_unknown');
  });

  test('a verdict cites the acceptance items it bears on and the reasons carry no fabrication wording', () => {
    const verdict = judge(parsed(report({ rollback: '' })));
    expect(verdict.reasons.every(reason => reason.acIds.length === 0 || reason.acIds.every(id => CRITERIA.includes(id)))).toBe(true);
    expect(JSON.stringify(verdict.reasons)).not.toMatch(FABRICATION);
  });
});

describe('adjudication key and audit text: one question, one answer', () => {
  const base = { taskId: 'task-2356', submitId: 'submit-1', rawSha256: DIGEST, head: HEAD };

  test('the same task, submission, report bytes and head give the same key from any session', () => {
    expect(adjudicationKey(base)).toBe(adjudicationKey({ ...base }));
    expect(adjudicationKey(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a changed report, head, submission or task gives a different key', () => {
    const key = adjudicationKey(base);
    expect(adjudicationKey({ ...base, rawSha256: OTHER })).not.toBe(key);
    expect(adjudicationKey({ ...base, rawSha256: null })).not.toBe(key);
    expect(adjudicationKey({ ...base, head: 'd'.repeat(40) })).not.toBe(key);
    expect(adjudicationKey({ ...base, submitId: 'submit-2' })).not.toBe(key);
    expect(adjudicationKey({ ...base, taskId: 'task-other' })).not.toBe(key);
  });

  test('forward text says the task stays in review; rework text lists each code with its acceptance items', () => {
    expect(adjudicationText('forward', [], HEAD, DIGEST)).toContain('放行至独立复核');
    expect(adjudicationText('forward', [], HEAD, DIGEST)).toContain('任务状态不变');
    const text = adjudicationText('rework', [{ code: 'goal_not_met', verdict: 'rework', acIds: ['AC-BASE-IMPL-1'], detail: '步骤 S1 未通过。' }], HEAD, DIGEST);
    expect(text).toContain('退回执行者返工');
    expect(text).toContain('[goal_not_met] AC-BASE-IMPL-1：步骤 S1 未通过。');
  });
});

describe('file reads: only the task directory, digests checked, nothing followed outside it', () => {
  const roots: string[] = [];
  const freshDir = () => {
    const root = mkdtempSync(join(tmpdir(), 'sck-self-test-'));
    roots.push(root);
    const dir = join(root, 'task-2356');
    mkdirSync(join(dir, 'shots'), { recursive: true });
    return { root, dir };
  };
  const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  const withEvidence = (bytes: string, over: Partial<SelfTestReport> = {}) => report({
    evidence: [{ path: SHOT, sha256: digest(bytes), capturedAt: CAPTURED }], ...over,
  });

  test('no report file is missing, not invalid', async () => {
    const { dir } = freshDir();
    expect((await readSelfTestFacts(dir)).status).toBe('missing');
  });

  test('a report that is not JSON is invalid and still digests the bytes it read', async () => {
    const { dir } = freshDir();
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), '{ not json');
    const facts = await readSelfTestFacts(dir);
    expect(facts.status).toBe('invalid');
    if (facts.status === 'invalid') expect(facts.detail).toBe('不是合法 JSON');
  });

  test('a report over the size cap is refused before it is parsed', async () => {
    const { dir } = freshDir();
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), 'x'.repeat(SELF_TEST_REPORT_MAX_BYTES + 1));
    const facts = await readSelfTestFacts(dir);
    expect(facts.status).toBe('invalid');
    if (facts.status === 'invalid') expect(facts.detail).toContain('超过');
  });

  test('a report that does not match the schema names the failing field', async () => {
    const { dir } = freshDir();
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), JSON.stringify({ ...report(), schema: 'other/v9' }));
    const facts = await readSelfTestFacts(dir);
    expect(facts.status).toBe('invalid');
    if (facts.status === 'invalid') expect(facts.detail).toContain('schema');
  });

  test('an indexed file whose bytes match its digest is verified', async () => {
    const { dir } = freshDir();
    writeFileSync(join(dir, SHOT), 'png-step-1');
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), JSON.stringify(withEvidence('png-step-1')));
    const facts = await readSelfTestFacts(dir);
    expect(facts.status).toBe('parsed');
    if (facts.status === 'parsed') expect(facts.evidence.get(SHOT)?.state).toBe('verified');
    expect(judge(facts).verdict).toBe('forward');
  });

  test('validated task declarations and real report-file bytes yield supplement then forward', async () => {
    const { dir } = freshDir();
    const ids = ['AC-SEARCH', 'AC-EXPORT'];
    const criteria = validateAcceptanceCriteria(ids.map(id =>
      ({ id, required: true, kind: 'machine', layer: 'runtime', evidence: 'artifact', verify: 'executor-self-test', legs: ['implement'] })));
    const requiredReportIds = requiredExecutorSelfTestIds(criteria, 'task');
    expect(requiredReportIds).toEqual(ids);
    const bytes = 'isolated synthetic client output';
    writeFileSync(join(dir, SHOT), bytes);
    const first = { ...report().steps[0]!, acId: ids[0]! };
    const run = async (steps: SelfTestReport['steps']) => {
      const body = withEvidence(bytes, { steps, summary: { total: steps.length, passed: steps.length, failed: 0, notRun: 0 } });
      writeFileSync(join(dir, SELF_TEST_REPORT_FILE), JSON.stringify(body));
      const facts = await readSelfTestFacts(dir);
      expect(facts.status).toBe('parsed');
      if (facts.status === 'parsed') expect(facts.evidence.get(SHOT)?.state).toBe('verified');
      return judgeSelfTest({ taskId: body.taskId, head: HEAD, criteria: ids, requiredReportIds, facts });
    };
    const partial = await run([first]);
    expect(partial.verdict).toBe('supplement');
    expect(partial.reasons.map(r => r.acIds)).toEqual([['AC-EXPORT']]);
    expect((await run([first, { ...first, id: 'S2', acId: ids[1]! }])).verdict).toBe('forward');
  });

  test('an indexed file changed after it was digested is hash_mismatch, and the verdict is rework', async () => {
    const { dir } = freshDir();
    writeFileSync(join(dir, SHOT), 'tampered-after-digest');
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), JSON.stringify(withEvidence('png-step-1')));
    const facts = await readSelfTestFacts(dir);
    if (facts.status !== 'parsed') throw new Error('expected a parsed report');
    const fact = facts.evidence.get(SHOT);
    expect(fact?.state).toBe('hash_mismatch');
    expect(fact?.actualSha256).toBe(digest('tampered-after-digest'));
    expect(judge(facts).verdict).toBe('rework');
  });

  test('an index path that climbs out of the task directory is out_of_scope', async () => {
    const { dir } = freshDir();
    const path = '../other-task/secret.png';
    writeFileSync(join(dir, SELF_TEST_REPORT_FILE), JSON.stringify(report({ evidence: [{ path, sha256: DIGEST, capturedAt: CAPTURED }], steps: [{ id: 'S1', acId: 'AC-BASE-IMPL-1', operation: '打开', expected: '显示', actual: '显示', result: 'pass', evidence: [path] }] })));
    const facts = await readSelfTestFacts(dir);
    if (facts.status !== 'parsed') throw new Error('expected a parsed report');
    expect(facts.evidence.get(path)?.state).toBe('out_of_scope');
    expect(judge(facts).verdict).toBe('rework');
  });

  test('a report that is a symlink to a file outside the directory is refused as invalid', async () => {
    const { root, dir } = freshDir();
    const outside = join(root, 'outside.json');
    writeFileSync(outside, JSON.stringify(report()));
    symlinkSync(outside, join(dir, SELF_TEST_REPORT_FILE));
    const facts = await readSelfTestFacts(dir);
    expect(facts.status).toBe('invalid');
    if (facts.status === 'invalid') expect(facts.detail).toContain('普通文件');
  });

  test('a task id that could leave the evidence root has no directory; a plain id resolves inside it', () => {
    expect(selfTestDirFor('/evidence', '../etc')).toBeUndefined();
    expect(selfTestDirFor('/evidence', 'a/b')).toBeUndefined();
    expect(selfTestDirFor('/evidence', 'task-2356')).toBe(join('/evidence', 'task-2356'));
  });

  test('cleanup of the temporary evidence roots', () => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    expect(roots.length).toBeGreaterThan(0);
  });
});
