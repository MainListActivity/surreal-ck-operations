import { expect, test } from 'bun:test';
import { CompanyError } from '../src/core-errors.ts';
import {
  buildSubmission, currentFormalSubmitRefusal, diagnosticFromFormalSubmitError, stagedDigest, stagedExcerpt, SUBMISSION_LABELS,
  type SubmissionAuditRow,
} from '../src/submission-receipt.ts';

const stagedRow = (delivery: string, over: Partial<SubmissionAuditRow> = {}): SubmissionAuditRow => ({
  id: `audit:staged-${delivery}`, action: 'submit_staged', delivery, staged_action: 'submit', fence: 1,
  at: '2026-12-17T00:21:00.000Z', evidence: '已完成实现，等待复核。', summary_digest: 'digest-1', sha: 'a'.repeat(40),
  ...over,
});
const submitRow = (delivery: string, over: Partial<SubmissionAuditRow> = {}): SubmissionAuditRow => ({
  id: `audit:submit-${delivery}`, action: 'submit', delivery, at: '2026-12-17T00:30:00.000Z', ...over,
});

test('仅暂存：当前投递有检查点但没有权威动作，不算已入审', () => {
  const view = buildSubmission({ deliveryId: 'd1', fence: 2, taskState: 'doing' }, [stagedRow('d1')]);
  expect(view.state).toBe('staged');
  expect(view.label).toBe('仅暂存，结束本轮后送审');
  expect(view.current?.boundary).toBe('current');
  expect(view.current?.summaryDigest).toBe('digest-1');
  expect(view.note).toContain('交卷工具返回 ok');
});

test('已入审：只有投递号一致的权威 submit 才算入审', () => {
  const view = buildSubmission({ deliveryId: 'd1', fence: 2 }, [stagedRow('d1'), submitRow('d1')]);
  expect(view.state).toBe('submitted');
  expect(view.label).toBe('已入审');
  expect(view.current?.confirmedBy).toBe('submit');
});

test('别的投递的权威动作不能替这一轮入审', () => {
  const view = buildSubmission({ deliveryId: 'd2', fence: 3 }, [stagedRow('d2'), submitRow('d1')]);
  expect(view.state).toBe('staged');
  expect(view.current?.state).toBe('staged');
  // 旧投递的权威动作属于旧轮，落在历史里。
  expect(view.history[0]?.delivery).toBe('d1');
  expect(view.history[0]?.state).toBe('submitted');
});

test('中断待核实：旧轮只暂存未见权威动作，明确未知且不得据此自动接纳', () => {
  const view = buildSubmission({ deliveryId: 'd2', fence: 3 }, [stagedRow('d1', { fence: 1 })]);
  expect(view.state).toBe('interrupted');
  expect(view.label).toBe('中断待核实/未入审');
  expect(view.history[0]?.boundary).toBe('previous');
  expect(view.history[0]?.delivery).toBe('d1');
  expect(view.history[0]?.note).toContain('不得据此自动接纳');
  expect(view.note).toContain('d1');
});

test('旧轮已入审、当前轮尚无结论时，顶层不谎称已入审', () => {
  const view = buildSubmission({ deliveryId: 'd2', fence: 3 }, [stagedRow('d1'), submitRow('d1')]);
  expect(view.state).toBe('none');
  expect(view.label).toBe('本轮暂无交卷记录');
  expect(view.history[0]?.state).toBe('submitted');
});

test('历史权威行没有投递号：不能替任何一轮入审，只作为独立历史事实', () => {
  const view = buildSubmission({ deliveryId: 'd2', fence: 3 }, [
    stagedRow('d2'), { id: 'audit:legacy', action: 'submit', at: '2026-01-01T00:00:00.000Z' },
  ]);
  expect(view.current?.state).toBe('staged');
  const legacy = view.history.find(round => round.delivery === undefined);
  expect(legacy?.state).toBe('submitted');
  expect(legacy?.note).toContain('未记录投递号');
});

test('同号重启：同一投递只认最新一条检查点，新成果不被旧成果覆盖', () => {
  const view = buildSubmission({ deliveryId: 'd1', fence: 2 }, [
    stagedRow('d1', { at: '2026-12-17T00:10:00.000Z', summary_digest: 'old' }),
    stagedRow('d1', { at: '2026-12-17T00:21:00.000Z', summary_digest: 'new' }),
  ]);
  expect(view.current?.summaryDigest).toBe('new');
  expect(view.history).toHaveLength(0);
});

test('催报草稿、通知与复核结论都不是入审', () => {
  const view = buildSubmission({ deliveryId: 'd1' }, [
    stagedRow('d1'),
    { id: 'audit:nudge', action: 'notice', delivery: 'd1', at: '2026-12-17T00:04:09.000Z' },
    { id: 'audit:review', action: 'accept', delivery: 'd1', at: '2026-12-17T00:05:00.000Z' },
  ]);
  expect(view.state).toBe('staged');
  expect(view.history).toHaveLength(0);
});

test('没有任何交卷痕迹时是暂无交卷记录', () => {
  const view = buildSubmission({ deliveryId: 'd1' }, []);
  expect(view.state).toBe('none');
  expect(view.label).toBe('本轮暂无交卷记录');
  expect(view.current).toBeUndefined();
});

test('摘要先脱敏再截断，指纹稳定', () => {
  const excerpt = stagedExcerpt('token=sk-abcdefghijklmnopqrstuvwxyz0123456789 and more text '.repeat(20));
  expect(excerpt).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
  // 片段只留 300 字正文（后面跟一个截断标记），原文不整段进审计。
  expect(excerpt.length).toBeLessThan(340);
  expect(excerpt).toContain('truncated');
  expect(stagedDigest('同一段结论')).toBe(stagedDigest('同一段结论'));
  expect(stagedDigest('a')).not.toBe(stagedDigest('b'));
});

test('三态标签是约定的三句', () => {
  expect(SUBMISSION_LABELS.staged).toBe('仅暂存，结束本轮后送审');
  expect(SUBMISSION_LABELS.submitted).toBe('已入审');
  expect(SUBMISSION_LABELS.interrupted).toBe('中断待核实/未入审');
});

test('正式送审拒绝：只保存可操作的结构化缺项，不带服务器正文或重复条目', () => {
  const unsafe = 'https://example.invalid/private /Users/fixture/repo token=synthetic-marker';
  const error = new CompanyError('invalid', unsafe, false, {
    formalSubmit: {
      reason: 'github_repository_missing',
      acIds: ['AC-BASE-IMPL-1', 'AC-CLIENT-TEST', 'AC-BASE-IMPL-1', 'AC-/Users/fixture', 'AC-token=x', 'AC-'],
      text: unsafe,
    },
  });
  const stored = diagnosticFromFormalSubmitError(error);
  expect(stored).toEqual({ reason: 'github_repository_missing', acIds: ['AC-BASE-IMPL-1', 'AC-CLIENT-TEST'] });
  const view = currentFormalSubmitRefusal({ ...stored, rawError: unsafe, nextStep: unsafe, status: 'submitted' });
  expect(view).toEqual({
    reason: 'github_repository_missing', acIds: ['AC-BASE-IMPL-1', 'AC-CLIENT-TEST'],
    phase: 'formal-submit', status: 'not-in-review', nextStep: expect.stringContaining('正式 CI'),
  });
  expect(JSON.stringify(view)).not.toContain('synthetic-marker');
});

test('正式送审拒绝：不从错误正文猜原因，无法确认已拒绝的错误不作诊断', () => {
  const detail = { formalSubmit: { reason: 'github_repository_missing' } };
  expect(diagnosticFromFormalSubmitError(new CompanyError('invalid', 'the repository has no GitHub remote')))
    .toEqual({ reason: 'refusal_detail_unavailable' });
  expect(diagnosticFromFormalSubmitError(new Error('connection interrupted'))).toBeUndefined();
  expect(diagnosticFromFormalSubmitError(new CompanyError('forbidden', 'blocked', false, detail))).toBeUndefined();
  expect(diagnosticFromFormalSubmitError(new CompanyError('conflict', 'stale lease'))).toBeUndefined();
  expect(currentFormalSubmitRefusal({ reason: 'constructor' })).toBeUndefined();
});

test('正式送审拒绝：检查等待和失败分开，既有结构化验收缺项仍能转译', () => {
  expect(diagnosticFromFormalSubmitError(new CompanyError('ci_pending', 'do not display this'))).toEqual({ reason: 'ci_pending' });
  expect(diagnosticFromFormalSubmitError(new CompanyError('ci_failed', 'do not display this'))).toEqual({ reason: 'ci_failed' });
  expect(diagnosticFromFormalSubmitError(new CompanyError('invalid', 'details only', false, {
    phase: 'submit',
    unmet: [{ acId: 'AC-RUNTIME', explanation: 'private detail' }, {}, { acId: 'invalid' }],
  }))).toEqual({ reason: 'verified_evidence_missing', acIds: ['AC-RUNTIME'] });
  expect(currentFormalSubmitRefusal({
    reason: 'verified_evidence_missing', acIds: Array.from({ length: 12 }, (_, i) => 'AC-CHECK-' + i),
  })?.acIds).toHaveLength(8);
});
