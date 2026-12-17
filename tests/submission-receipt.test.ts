import { expect, test } from 'bun:test';
import {
  buildSubmission, stagedDigest, stagedExcerpt, SUBMISSION_LABELS,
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
