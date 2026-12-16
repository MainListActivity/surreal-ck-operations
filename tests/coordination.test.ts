import { expect, test } from 'bun:test';
import { buildCoordinationSnapshot, parseCoordinationGrant, type CoordinationFact, type CoordinationTask } from '../src/coordination.ts';
import { latestAnswer, answerFile } from '../src/dispatcher/brief.ts';
import { answerLead } from '../src/outbound-render.ts';

const now = 1_800_000_000_000;
const owner = { kind: 'owner' } as const;
const T0 = '2026-12-01T00:00:00Z';
const T1 = '2026-12-01T00:10:00Z';
const task = (id: string, state: string, more: Partial<CoordinationTask> = {}): CoordinationTask =>
  ({ id, title: id, state, version: 4, ...more });
const fact = (id: string, task: string, action: string, more: Partial<CoordinationFact> = {}): CoordinationFact =>
  ({ id, task, action, actor: 'qa', version: 4, at: T0, ...more });
const byId = <T extends { id: string }>(rows: T[], id: string) => rows.find(row => row.id === id);

test('AC1：状态可回放；进展、活动、自报与独立验收互不替代', () => {
  const tasks = [
    task('doing', 'doing', { employee: 'worker', leaseExpiresAt: now / 1000 + 30, progressAt: now / 1000 - 600 }),
    task('review', 'review'), task('blocked', 'blocked'), task('ready', 'ready'), task('planned', 'planned'),
    task('accepted', 'done', { submittedBy: 'worker', acceptedBy: 'qa' }),
    task('unaccepted', 'done', { submittedBy: 'worker', acceptedBy: 'qa' }),
    task('odd', 'paused'), task('gone', 'void'),
  ];
  const facts = [
    fact('c1', 'doing', 'claim', { actor: 'worker', version: 3, at: T0 }),
    fact('c2', 'doing', 'checkpoint', { actor: 'worker', version: 4, at: T1, text: '自报完成 100%' }),
    fact('a1', 'accepted', 'accept', { actor: 'qa', version: 4, at: T1 }),
  ];
  const view = buildCoordinationSnapshot(tasks, facts, now, owner);
  expect(view.total).toBe(8);
  expect(view.counts).toEqual({ accepted: 1, unaccepted: 1, doing: 1, review: 1, blocked: 1, waiting: 2, unknown: 1 });
  expect(view.scope).toEqual({ kind: 'owner' });
  expect('acceptedRatio' in view).toBe(false);
  expect(byId(view.tasks, 'doing')).toMatchObject({ stage: 'doing', holder: 'worker', lease: 'active',
    progress: { id: 'c2', action: 'checkpoint' }, activity: { id: 'c1', action: 'claim' },
    selfReport: { id: 'c2', current: true, text: '自报完成 100%' }, acceptance: null });
  expect(byId(view.tasks, 'doing')).not.toHaveProperty('percent');
  expect(byId(view.tasks, 'doing')).toMatchObject({ progressAt: new Date(now - 600_000).toISOString() });
  expect(byId(view.tasks, 'review')).toMatchObject({ progressAt: null });
  expect(byId(view.tasks, 'accepted')).toMatchObject({ stage: 'accepted', acceptance: { id: 'a1', actor: 'qa' }, progress: null, selfReport: null });
  expect(byId(view.tasks, 'unaccepted')).toMatchObject({ stage: 'unaccepted', acceptance: null });
  expect(byId(view.tasks, 'odd')?.stage).toBe('unknown');
  expect(view.tasks.some(t => t.id === 'gone')).toBe(false);
});

test('同一时间戳与乱序读取：结果只由事实集合决定', () => {
  const tasks = [task('doing', 'doing', { employee: 'worker', leaseExpiresAt: now / 1000 + 30 })];
  const facts = [
    fact('k1', 'doing', 'checkpoint', { actor: 'worker', version: 3, at: T1, text: '旧版本' }),
    fact('k2', 'doing', 'checkpoint', { actor: 'worker', version: 4, at: T1, text: '新版本' }),
    fact('k3', 'doing', 'claim', { actor: 'worker', version: 4, at: T1 }),
    fact('live', 'doing', 'agent_activity', { actor: 'worker', version: undefined, at: T1 }),
  ];
  const expected = buildCoordinationSnapshot(tasks, facts, now, owner);
  const rotations = facts.map((_, i) => [...facts.slice(i), ...facts.slice(0, i)]);
  for (const order of [...rotations, [...facts].reverse()]) {
    expect(buildCoordinationSnapshot(tasks, order, now, owner)).toEqual(expected);
  }
  expect(expected.tasks[0]).toMatchObject({ selfReport: { id: 'k2', current: true, text: '新版本' },
    progress: { id: 'k3' }, activity: { id: 'k3' } });
});

test('过期租约、旧版本自报与旧验收、非负责人活动都不冒充当前状态', () => {
  const tasks = [
    task('expired', 'doing', { employee: 'worker', leaseExpiresAt: now / 1000 - 1 }),
    task('old-report', 'doing', { employee: 'worker', leaseExpiresAt: now / 1000 + 30, version: 5 }),
    task('stale-accept', 'done', { submittedBy: 'worker', acceptedBy: 'qa', version: 5 }),
    task('self-accept', 'done', { submittedBy: 'qa', acceptedBy: 'qa' }),
    task('other-holder', 'doing', { employee: 'worker2', leaseExpiresAt: now / 1000 + 30 }),
  ];
  const facts = [
    fact('e1', 'expired', 'claim', { actor: 'worker', version: 3, at: T0 }),
    fact('o1', 'old-report', 'checkpoint', { actor: 'worker', version: 4, at: T0, text: '第四版自报' }),
    fact('s1', 'stale-accept', 'accept', { actor: 'qa', version: 4, at: T0 }),
    fact('x1', 'self-accept', 'accept', { actor: 'qa', version: 4, at: T0 }),
    fact('w1', 'other-holder', 'claim', { actor: 'worker2', version: 3, at: T0 }),
    fact('w2', 'other-holder', 'agent_activity', { actor: 'worker', version: undefined, at: T1 }),
  ];
  const view = buildCoordinationSnapshot(tasks, facts, now, owner);
  expect(byId(view.tasks, 'expired')).toMatchObject({ lease: 'expired', holder: null, activity: null, progress: { id: 'e1' } });
  expect(byId(view.tasks, 'old-report')).toMatchObject({ selfReport: { id: 'o1', current: false, text: '第四版自报', version: 4 } });
  expect(byId(view.tasks, 'stale-accept')).toMatchObject({ stage: 'unaccepted', acceptance: null });
  expect(byId(view.tasks, 'self-accept')).toMatchObject({ stage: 'unaccepted', acceptance: null });
  expect(byId(view.tasks, 'other-holder')).toMatchObject({ holder: 'worker2', activity: { id: 'w1', actor: 'worker2' } });
});

test('无记录为未知，不推算百分比', () => {
  expect(buildCoordinationSnapshot([], [], now, owner)).toMatchObject({ total: 0, tasks: [],
    counts: { accepted: 0, unaccepted: 0, doing: 0, review: 0, blocked: 0, waiting: 0, unknown: 0 } });
  const view = buildCoordinationSnapshot([task('bare', 'doing'), task('no-lease', 'doing', { employee: 'worker' })], [], now, owner);
  expect(byId(view.tasks, 'bare')).toMatchObject({ lease: 'none', holder: null, progress: null, progressAt: null, activity: null, selfReport: null, acceptance: null });
  // 进展时钟不是有限数字时视为未知，不得编造时间。
  const clockless = buildCoordinationSnapshot([task('nan', 'doing', { progressAt: Number.NaN })], [], now, owner);
  expect(clockless.tasks[0]).toMatchObject({ progressAt: null });
  expect(byId(view.tasks, 'no-lease')).toMatchObject({ lease: 'unknown', holder: null, progress: null });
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
