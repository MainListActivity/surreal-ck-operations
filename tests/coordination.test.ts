import { expect, test } from 'bun:test';
import { buildCoordinationSnapshot, parseCoordinationGrant, type CoordinationFact, type CoordinationTask } from '../src/coordination.ts';
import { latestAnswer, answerFile } from '../src/dispatcher/brief.ts';
import { answerLead } from '../src/outbound-render.ts';

const now = 1_800_000_000_000;
const task = (state: string, more: Partial<CoordinationTask> = {}): CoordinationTask =>
  ({ id: state, title: state, state, version: 4, ...more });
const fact = (task: string, action: string, more: Partial<CoordinationFact> = {}): CoordinationFact =>
  ({ task, action, actor: 'employee:qa', version: 4, at: '2026-12-01T00:00:00Z', ...more });

test('AC1：状态可回放；活动、自报与独立验收互不替代', () => {
  const tasks = [task('doing', { employee: 'worker', leaseExpiresAt: now / 1000 + 30 }),
    task('review'), task('blocked'), task('ready'), task('planned'),
    task('done', { submittedBy: 'worker', acceptedBy: 'qa' }), task('done', { id: 'false-done' }), task('void')];
  const facts = [fact('doing', 'claim'), fact('doing', 'checkpoint', { text: '自报完成 100%' }), fact('done', 'accept')];
  const view = buildCoordinationSnapshot(tasks, facts, now);
  expect(view).toEqual(buildCoordinationSnapshot(tasks, [...facts].reverse(), now));
  expect(view.counts).toEqual({ accepted: 1, doing: 1, review: 1, blocked: 1, waiting: 2, unknown: 1 });
  expect(view.total).toBe(7);
  expect(view.tasks[0]).toMatchObject({ holder: 'worker', percent: null,
    selfReport: { text: '自报完成 100%' }, acceptance: null, activity: { action: 'claim' } });
  expect(view.tasks.find(t => t.id === 'false-done')?.stage).toBe('unknown');
});

test('无记录、租约到期、自验和旧版本验收都不能幻造成完成', () => {
  expect(buildCoordinationSnapshot([], [], now).acceptedRatio).toBeNull();
  const tasks = [task('doing', { employee: 'worker', leaseExpiresAt: now / 1000 }),
    task('done', { submittedBy: 'qa', acceptedBy: 'qa' }),
    task('done', { id: 'stale', submittedBy: 'worker', acceptedBy: 'qa' })];
  const view = buildCoordinationSnapshot(tasks, [fact('done', 'accept'), fact('stale', 'accept', { version: 3 })], now);
  expect(view.counts.accepted).toBe(0);
  expect(view.tasks[0]).toMatchObject({ holder: null, lease: 'expired', percent: null, selfReport: null });
});

test('授权默认拒绝通配、空范围和非显式岗位', () => {
  expect(() => parseCoordinationGrant({ subject: 'dots', enabled: true, projects: ['*'], tasks: [], roles: ['engineering'] })).toThrow();
  expect(() => parseCoordinationGrant({ subject: 'dots', enabled: true, projects: [], tasks: [], roles: ['engineering'] })).toThrow();
  expect(parseCoordinationGrant({ subject: 'dots', enabled: true, projects: ['p'], tasks: [], roles: ['engineering'] }).enabled).toBe(true);
});

test('协调席具体补充进入下一棒交接，不冒充老板，不遗失原阻塞', () => {
  const answer = latestAnswer([
    { action: 'block', actor: 'worker', evidence: '缺少工具说明', at: '' },
    { action: 'coordination_unblock', actor: 'dots', evidence: '使用公司工具 capability_X', at: '' },
  ]);
  expect(answer).toEqual({ blocker: '缺少工具说明', reply: '使用公司工具 capability_X', source: 'coordination' });
  expect(answerFile(answer!)).toContain('协调席补充');
  expect(answerLead(answer)).not.toContain('老板');
});
