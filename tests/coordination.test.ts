import { expect, test } from 'bun:test';
import { summarizeCoordinationWork } from '../src/coordination-workforce.ts';
import { buildCoordinationSnapshot, coordinationDecisionsOf, coordinationFactOf, coordinationLiveOf, parseCoordinationGrant, parseOwnerProjects, type CoordinationFact, type CoordinationTask } from '../src/coordination.ts';
import { latestAnswer, answerFile } from '../src/dispatcher/brief.ts';
import { answerLead } from '../src/outbound-render.ts';

const now = 1_800_000_000_000;
const owner = { kind: 'owner', projects: 'all' } as const;
const T0 = '2026-12-01T00:00:00Z';
const T1 = '2026-12-01T00:10:00Z';
const T2 = '2026-12-01T00:20:00Z';
const task = (id: string, state: string, more: Partial<CoordinationTask> = {}): CoordinationTask =>
  ({ id, title: id, state, version: 4, ...more });
const fact = (id: string, task: string, action: string, more: Partial<CoordinationFact> = {}): CoordinationFact =>
  ({ id, task, action, actor: 'qa', version: 4, at: T0, ...more });
/** 运行时活动行：没有任务版本，只有观测时间与观测内容。 */
const live = (id: string, task: string, actor: string, more: Partial<CoordinationFact> = {}): CoordinationFact =>
  ({ id, task, action: 'agent_activity', actor, at: T1, observed: { state: 'running', toolsCompleted: 1 }, ...more });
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
    live('l1', 'doing', 'worker', { at: T2, observed: { state: 'running', toolsCompleted: 3, tool: 'Bash', checklist: { done: 1, total: 4 } } }),
    fact('a1', 'accepted', 'accept', { actor: 'qa', version: 4, at: T1 }),
  ];
  const view = buildCoordinationSnapshot(tasks, facts, now, owner);
  expect(view.total).toBe(8);
  expect(view.counts).toEqual({ accepted: 1, unaccepted: 1, doing: 1, review: 1, blocked: 1, waiting: 2, unknown: 1 });
  expect(view.scope).toEqual({ kind: 'owner', projects: 'all' });
  expect('acceptedRatio' in view).toBe(false);
  // 运行中的任务：最近进展取当前负责人的运行时活动（比检查点更新）；调度时钟陈旧不等于没有进展。
  expect(byId(view.tasks, 'doing')).toMatchObject({ stage: 'doing', holder: 'worker', lease: 'active',
    progress: { id: 'l1', action: 'agent_activity' },
    activity: { id: 'l1', observed: { state: 'running', toolsCompleted: 3, tool: 'Bash', checklist: { done: 1, total: 4 } } },
    selfReport: { id: 'c2', current: true, text: '自报完成 100%' }, acceptance: null });
  expect(byId(view.tasks, 'doing')).not.toHaveProperty('percent');
  expect(byId(view.tasks, 'doing')).toMatchObject({ progressAt: new Date(now - 600_000).toISOString() });
  expect(byId(view.tasks, 'review')).toMatchObject({ progressAt: null, progress: null, activity: null });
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
    live('live', 'doing', 'worker', { at: T1 }),
  ];
  const expected = buildCoordinationSnapshot(tasks, facts, now, owner);
  const rotations = facts.map((_, i) => [...facts.slice(i), ...facts.slice(0, i)]);
  for (const order of [...rotations, [...facts].reverse()]) {
    expect(buildCoordinationSnapshot(tasks, order, now, owner)).toEqual(expected);
  }
  // 同一时间时版本优先：k2 与 k3 同为版本 4，再以标识定序取 k3；机器观测没有版本，排在其后。
  expect(expected.tasks[0]).toMatchObject({ selfReport: { id: 'k2', current: true, text: '新版本' },
    progress: { id: 'k3' }, activity: { id: 'live' } });
});

test('时间为主序：较晚的事实胜出，无法解析的时间永不胜出', () => {
  const tasks = [task('t', 'doing', { version: 5, employee: 'worker', leaseExpiresAt: now / 1000 + 30 })];
  const facts = [
    fact('early', 't', 'checkpoint', { actor: 'worker', version: 5, at: T0, text: '较早、版本较新' }),
    fact('late', 't', 'checkpoint', { actor: 'worker', version: 4, at: T1, text: '较晚、版本较旧' }),
    fact('unparsed', 't', 'checkpoint', { actor: 'worker', version: 9, at: 'not-a-time', text: '时间无法解析' }),
  ];
  const [row] = buildCoordinationSnapshot(tasks, facts, now, owner).tasks;
  expect(row!.selfReport).toMatchObject({ id: 'late', current: false, text: '较晚、版本较旧' });
  expect(row!.progress).toMatchObject({ id: 'late' });
  expect(buildCoordinationSnapshot(tasks, [...facts].reverse(), now, owner)).toEqual(buildCoordinationSnapshot(tasks, facts, now, owner));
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
    live('e2', 'expired', 'worker', { at: T2 }),
    fact('o1', 'old-report', 'checkpoint', { actor: 'worker', version: 4, at: T0, text: '第四版自报' }),
    fact('s1', 'stale-accept', 'accept', { actor: 'qa', version: 4, at: T0 }),
    fact('x1', 'self-accept', 'accept', { actor: 'qa', version: 4, at: T0 }),
    fact('w1', 'other-holder', 'claim', { actor: 'worker2', version: 3, at: T0 }),
    live('w2', 'other-holder', 'worker', { at: T2 }),
  ];
  const view = buildCoordinationSnapshot(tasks, facts, now, owner);
  expect(byId(view.tasks, 'expired')).toMatchObject({ lease: 'expired', holder: null, activity: null, progress: { id: 'e1' } });
  expect(byId(view.tasks, 'old-report')).toMatchObject({ selfReport: { id: 'o1', current: false, text: '第四版自报', version: 4 } });
  expect(byId(view.tasks, 'stale-accept')).toMatchObject({ stage: 'unaccepted', acceptance: null });
  expect(byId(view.tasks, 'self-accept')).toMatchObject({ stage: 'unaccepted', acceptance: null });
  expect(byId(view.tasks, 'other-holder')).toMatchObject({ holder: 'worker2', activity: null, progress: { id: 'w1' } });
});

test('无记录为未知，不推算百分比', () => {
  expect(buildCoordinationSnapshot([], [], now, owner)).toMatchObject({ total: 0, tasks: [],
    counts: { accepted: 0, unaccepted: 0, doing: 0, review: 0, blocked: 0, waiting: 0, unknown: 0 } });
  const view = buildCoordinationSnapshot([task('bare', 'doing'), task('no-lease', 'doing', { employee: 'worker' })], [], now, owner);
  expect(byId(view.tasks, 'bare')).toMatchObject({ lease: 'none', holder: null, progress: null, progressAt: null,
    leaseUntil: null, activity: null, selfReport: null, acceptance: null });
  // 进展时钟不是有限数字时视为未知，不得编造时间。
  const clockless = buildCoordinationSnapshot([task('nan', 'doing', { progressAt: Number.NaN })], [], now, owner);
  expect(clockless.tasks[0]).toMatchObject({ progressAt: null });
  expect(byId(view.tasks, 'no-lease')).toMatchObject({ lease: 'unknown', holder: null, progress: null });
});

test('带前缀的身份与编号：纯投影与无前缀写法结果一致，多步流转后仍需独立验收', () => {
  const prefixed = [
    task('task:px', 'done', { title: 'px', version: 5, submittedBy: 'employee:worker', acceptedBy: 'employee:qa' }),
    task('task:pw', 'doing', { title: 'pw', version: 2, employee: 'employee:worker', leaseExpiresAt: now / 1000 + 30 }),
  ];
  const prefixedFacts = [
    fact('p1', 'task:px', 'claim', { actor: 'employee:worker', version: 3, at: T0 }),
    fact('p2', 'px', 'submit', { actor: 'employee:worker', version: 4, at: T1, text: '提交正文' }),
    fact('p3', 'task:px', 'accept', { actor: 'employee:qa', version: 5, at: T2 }),
    live('p4', 'task:pw', 'employee:worker', { at: T2 }),
  ];
  const plain = [
    task('px', 'done', { title: 'px', version: 5, submittedBy: 'worker', acceptedBy: 'qa' }),
    task('pw', 'doing', { title: 'pw', version: 2, employee: 'worker', leaseExpiresAt: now / 1000 + 30 }),
  ];
  const plainFacts = [
    fact('p1', 'px', 'claim', { actor: 'worker', version: 3, at: T0 }),
    fact('p2', 'px', 'submit', { actor: 'worker', version: 4, at: T1, text: '提交正文' }),
    fact('p3', 'px', 'accept', { actor: 'qa', version: 5, at: T2 }),
    live('p4', 'pw', 'worker', { at: T2 }),
  ];
  const view = buildCoordinationSnapshot(prefixed, prefixedFacts, now, owner);
  expect(view).toEqual(buildCoordinationSnapshot(plain, plainFacts, now, owner));
  expect(byId(view.tasks, 'px')).toMatchObject({ stage: 'accepted', acceptance: { id: 'p3', actor: 'qa' },
    progress: { id: 'p2', actor: 'worker' }, selfReport: { id: 'p2', current: false, text: '提交正文' } });
  expect(byId(view.tasks, 'pw')).toMatchObject({ holder: 'worker', activity: { id: 'p4' }, progress: { id: 'p4' } });
});

test('数据库行转事实：运行时活动保留观测与计数；数据库时间统一为毫秒 ISO，无法识别的时间为空', () => {
  const observed = coordinationLiveOf('t', { id: 'agent_activity:a1', employee: 'employee:worker', last_at: now - 5_000,
    state: 'running', tools: 3, tool: 'Bash', checklist: { done: 1, total: 4 } });
  expect(observed).toEqual({ id: 'agent_activity:a1', task: 't', action: 'agent_activity', actor: 'worker',
    at: new Date(now - 5_000).toISOString(), observed: { state: 'running', lastActivityAt: new Date(now - 5_000).toISOString(), toolsCompleted: 3, tool: 'Bash', checklist: { done: 1, total: 4 } } });
  expect(coordinationLiveOf('t', { id: 'agent_activity:a2', employee: 'worker', last_at: undefined, state: 'running' })).toBeNull();
  // SDK 的 datetime 对象：String() 即带纳秒的 ISO 文本；截到毫秒，不丢时间。
  const fromDatabase = { toString: () => '2026-12-01T00:00:00.123456789Z' };
  expect(coordinationFactOf('t', { id: 'audit:x', action: 'claim', actor: 'employee:worker', at: fromDatabase }))
    .toMatchObject({ at: '2026-12-01T00:00:00.123Z', actor: 'worker' });
  expect(coordinationFactOf('t', { id: 'audit:y', action: 'claim', actor: 'worker', at: { toString: () => 'not a time' } }).at).toBe('');
  expect(coordinationFactOf('t', { id: 'audit:z', action: 'claim', actor: 'worker', at: new Date(0) }).at).toBe('1970-01-01T00:00:00.000Z');
});

test('授权默认拒绝通配、空范围和非显式岗位', () => {
  expect(() => parseCoordinationGrant({ subject: 'dots', enabled: true, projects: ['*'], tasks: [], roles: ['engineering'] })).toThrow();
  expect(() => parseCoordinationGrant({ subject: 'dots', enabled: true, projects: [], tasks: [], roles: ['engineering'] })).toThrow();
  expect(parseCoordinationGrant({ subject: 'dots', enabled: true, projects: ['p'], tasks: [], roles: ['engineering'] }).enabled).toBe(true);
});

test('协调代码写权默认拒绝，只能授权项目子集并保留独立 QA', () => {
  const grant = { subject: 'code-coordinator', enabled: true, projects: ['alpha', 'read-only'],
    tasks: [], roles: ['engineering', 'qa'] };
  expect(parseCoordinationGrant(grant).codeProjects).toBeUndefined();
  expect(parseCoordinationGrant({ ...grant, codeProjects: ['alpha', 'alpha'] }).codeProjects).toEqual(['alpha']);
  for (const codeProjects of [true, null, ['*'], ['another']]) {
    expect(() => parseCoordinationGrant({ ...grant, codeProjects })).toThrow();
  }
  expect(() => parseCoordinationGrant({ ...grant, roles: ['engineering'], codeProjects: ['alpha'] })).toThrow();
});

test('老板视图项目筛选：省略或 null 即全部项目；拒绝通配、空列表与非法标识', () => {
  expect(parseOwnerProjects(undefined)).toBeUndefined();
  expect(parseOwnerProjects(null)).toBeUndefined();
  expect(parseOwnerProjects(['alpha', 'alpha', 'beta-1'])).toEqual(['alpha', 'beta-1']);
  for (const bad of ['*', [], ['*'], ['a b'], [1], {}]) expect(() => parseOwnerProjects(bad)).toThrow();
});

test('协调席具体补充进入下一棒交接，不冒充老板，不遗失原阻塞', () => {
  const answer = latestAnswer([
    { action: 'block', actor: 'worker', evidence: '缺少工具说明', at: '' },
    { action: 'coordination_unblock', actor: 'dots', evidence: '使用公司工具 capability_X', at: '' },
  ]);
  expect(answer).toEqual({ blocker: '缺少工具说明', reply: '使用公司工具 capability_X', source: 'coordinator' });
  expect(answerFile(answer!)).toContain('协调席答复');
  expect(answerLead(answer)).not.toContain('老板');
});


test('按人回放：只按有效持有人和原提交人记账，不把旧租约、自报、审核人或待审当通过', () => {
  const tasks = [
    task('a', 'doing', { employee: 'eng', leaseExpiresAt: now / 1000 + 20 }),
    task('b', 'doing', { employee: 'eng', leaseExpiresAt: now / 1000 + 20 }),
    task('c', 'doing', { employee: 'eng', leaseExpiresAt: now / 1000 + 20 }),
    task('old', 'doing', { employee: 'old-holder', leaseExpiresAt: now / 1000 }),
    task('missing-time', 'doing', { employee: 'missing-holder' }),
    task('review', 'review', { submittedBy: 'sender', employee: 'reviewer', leaseExpiresAt: now / 1000 + 20 }),
    task('unknown-sender', 'review'),
    task('closed', 'done', { employee: 'stale', leaseExpiresAt: now / 1000 + 20, submittedBy: 'sender', acceptedBy: 'qa' }),
    task('no-proof', 'done', { submittedBy: 'not-verified', acceptedBy: 'qa' }),
    task('new-stage', 'something-else'), task('gone', 'void'),
  ];
  const facts = [live('act-a','a','eng'), live('act-b','b','eng'), live('act-old','old','old-holder'),
    live('other-user','c','other'), fact('self','c','checkpoint',{actor:'eng',text:'我已交付全部！'}),
    fact('accepted','closed','accept',{actor:'qa'}), fact('past-accept','no-proof','accept',{actor:'qa',version:3})];
  const rows = buildCoordinationSnapshot(tasks, facts, now, owner).tasks;
  const work = summarizeCoordinationWork(rows);
  expect(summarizeCoordinationWork([...rows].reverse())).toEqual(work);
  expect(work.people).toEqual([
    { employee:'eng', held:3, observed:2, observationUnknown:1, submittedAwaitingReview:0, independentlyAccepted:0,
      lastActivity:{taskId:'b',eventId:'act-b',at:T1} },
    { employee:'reviewer', held:1, observed:0, observationUnknown:1, submittedAwaitingReview:0, independentlyAccepted:0, lastActivity:null },
    { employee:'sender', held:0, observed:0, observationUnknown:0, submittedAwaitingReview:1, independentlyAccepted:1, lastActivity:null },
  ]);
  expect(work.openWithoutHolder).toEqual({none:1, expired:1, unknown:1});
  expect(work.reviewWithoutSubmitter).toBe(1);
  expect(work.unknownStage).toBe(1);
  expect(work.efficiency).toBe('not_assessed');
  expect(work.quality).toBe('not_assessed');
  expect(JSON.stringify(work)).not.toContain('我已交付全部');
});

test('空或部分可见的任务只汇总其本身；无观测不推断停工，无依据不发评分', () => {
  const empty = summarizeCoordinationWork([]);
  expect(empty).toEqual({basis:'visible_tasks_only', people:[], openWithoutHolder:{none:0,expired:0,unknown:0},
    reviewWithoutSubmitter:0, unknownStage:0, efficiency:'not_assessed', quality:'not_assessed'});
  const [row] = buildCoordinationSnapshot([task('visible','doing',{employee:'a',leaseExpiresAt:now / 1000 + 60})], [], now, owner).tasks;
  const invalid = { id:'broken', task:row.id, actor:'a', action:'agent_activity', at:'' };
  expect(summarizeCoordinationWork([{...row, activity:invalid}]).people[0]).toMatchObject({
    employee:'a', observed:0, observationUnknown:1, lastActivity:null,
  });
});

// ---- 0.13.146 coordination_task decisions：只读裁决摘要（纯投影） ----
test('0.13.146：协调席返工不记为独立 QA；QA 验收与老板批准各自标明来源；旧验收不标当前通过', () => {
  const base = { state: 'review', version: 7, submitted_by: 'eng', accepted_by: 'qa', reviewer_role: 'qa' };
  const rows = [
    { id: 'audit:r', action: 'return', actor: 'coordinator:coord-1', version: 6, at: T0, evidence: '协调席返工：补充证据' },
    { id: 'audit:o', action: 'owner_approve', actor: 'owner', version: 5, at: T0, evidence: '老板批准' },
    { id: 'audit:a', action: 'accept', actor: 'qa', version: 4, at: T0, evidence: '旧验收通过' },
  ];
  const decisions = coordinationDecisionsOf(base, rows);
  expect(decisions.map(d => d.verdict)).toEqual(['coordination_return', 'owner_approve', 'qa_accept']);
  expect(decisions[0]).toMatchObject({ kind: 'coordination', source: 'coordinator', independentQa: false, superseded: true, textStatus: 'available', current: false });
  expect(decisions[0].id).toBe('audit:r');
  expect(decisions[1]).toMatchObject({ kind: 'owner', source: 'owner', independentQa: false });
  expect(decisions[2]).toMatchObject({ kind: 'qa', source: 'independent_qa', independentQa: true, current: false, superseded: true });
  // 任务仍 review：历史 QA 验收不能标成当前通过。
  expect(decisions.some(d => d.superseded === false)).toBe(false);
  // 纯字符串授权主体的 return（coord.return 的真实落库形状）同样按协调席返工处理，不当独立 QA。
  const plain = coordinationDecisionsOf({ state: 'ready', version: 8, submitted_by: 'eng', accepted_by: null, reviewer_role: 'qa' }, [
    { id: 'audit:p', action: 'return', actor: 'coord-sub', version: 7, at: T0, evidence: '协调席补证' },
  ]);
  expect(plain[0]).toMatchObject({ kind: 'coordination', source: 'coordinator', independentQa: false, verdict: 'coordination_return', current: false });
});

test('0.13.146：正文恶意凭据脱敏（私钥/账号口令形状），缺失为空串不编造', () => {
  const pem = ['-----BEGIN', 'RSA PRIVATE KEY-----', 'MIIEow', '-----END RSA PRIVATE KEY-----'].join(' ');
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ4eXoifQ', 'c2lnbmF0dXJl'].join('.');
  const urlCredential = 'synthetic-url-password';
  const tokenValue = 'synthetic-token-value';
  const apiKey = 'sk-synthetic1234567890';
  const body = `退回：${pem} ${jwt} Bearer abc.def-ghi ${apiKey} https://user:${urlCredential}@example.invalid/x token=${tokenValue}`;
  const decisions = coordinationDecisionsOf({ state: 'done', version: 3, submitted_by: 'eng', accepted_by: 'qa', reviewer_role: 'qa' }, [
    { id: 'audit:x', action: 'accept', actor: 'qa', version: 3, at: T0, evidence: body },
    { id: 'audit:y', action: 'return', actor: 'qa', version: 2, at: T0 },
  ]);
  const text = decisions[0].text;
  expect(text).not.toContain('PRIVATE KEY');
  expect(text).not.toContain('MIIEow');
  expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  expect(text).not.toContain('abc.def-ghi');
  expect(text).not.toContain(apiKey);
  expect(text).not.toContain(urlCredential);
  expect(text).not.toContain(tokenValue);
  expect(text).toContain('https://[redacted]@example.invalid/x');
  expect(decisions[1]).toMatchObject({ text: '', textStatus: 'unknown' });
});

test('0.13.146：跨 4000 字符切片边界的未闭合私钥/JWT/URL 账号口令仍被遮蔽', () => {
  const cutPem = `说明 ${'文'.repeat(600)}-----BEGIN RSA PRIVATE KEY-----\n${'B'.repeat(800)}`;
  const cutJwt = '说明 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4eXoifQ';
  const cutUrl = '说明 https://alice:s3cretpass';
  const decisions = coordinationDecisionsOf({ state: 'review', version: 2, reviewer_role: 'qa' }, [
    { id: 'audit:a', action: 'return', actor: 'coordinator:c', version: 2, at: T0, evidence: cutPem },
    { id: 'audit:b', action: 'return', actor: 'coordinator:c', version: 2, at: T0, evidence: cutJwt },
    { id: 'audit:c', action: 'return', actor: 'coordinator:c', version: 2, at: T0, evidence: cutUrl },
  ]);
  expect(decisions[0].text).not.toContain('PRIVATE KEY');
  expect(decisions[0].text).not.toContain('B'.repeat(50));
  expect(decisions[1].text).not.toContain('eyJ');
  expect(decisions[1].text).not.toContain('eyJzdWIiOiJ4eXoifQ');
  expect(decisions[2].text).not.toContain('s3cretpass');
  expect(decisions[2].text).toContain('https://[redacted]');
});

test('0.13.146：结果有数量与长度上限；当前与历史按版本区分；空列表为空数组', () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `audit:${index}`, action: 'return', actor: 'coordinator:c', version: 100 - index, at: T0, evidence: 'x'.repeat(5000),
  }));
  const decisions = coordinationDecisionsOf({ state: 'review', version: 100, submitted_by: 'eng', accepted_by: 'qa', reviewer_role: 'qa' }, rows);
  expect(decisions).toHaveLength(5);
  expect(decisions.every(d => d.text.length <= 1000)).toBe(true);
  expect(decisions[0].current).toBe(true);
  expect(decisions[4].current).toBe(false);
  expect(coordinationDecisionsOf({ state: 'ready', version: 1, reviewer_role: 'qa' }, [])).toEqual([]);
  // 当前版本最终 QA 验收（done）才不标 superseded；提交人自己不能算独立 QA。
  const final = coordinationDecisionsOf({ state: 'done', version: 4, submitted_by: 'eng', accepted_by: 'qa', reviewer_role: 'qa' }, [
    { id: 'audit:z', action: 'accept', actor: 'qa', version: 4, at: T0, evidence: '通过' },
  ]);
  expect(final[0]).toMatchObject({ superseded: false, current: true });
  expect(coordinationDecisionsOf({ state: 'done', version: 4, submitted_by: 'qa', accepted_by: 'qa', reviewer_role: 'qa' }, [
    { id: 'audit:z', action: 'accept', actor: 'qa', version: 4, at: T0, evidence: '自审' },
  ])[0]).toMatchObject({ independentQa: false, superseded: true });
});
