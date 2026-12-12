import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DispatchHealth } from '../src/runner/dispatch-health.ts';
import { dispatchCategory, runnerAlertKey, type DispatchFault } from '../src/runner/health-alert.ts';

const fault = { phase: 'tick', category: 'schema' } as const;
const path = (home: string) => join(home, 'private', readdirSync(join(home, 'private'))[0]);
test('八轮五败触发、间歇成功不重复、三连好恢复一次、相同故障能再次触发', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-'));
  try {
    let monitor = new DispatchHealth(home, 'runner-a');
    const sent: unknown[] = [];
    let n = 0;
    const step = (f?: DispatchFault) => monitor.observe(f, async event => { sent.push(event); }, ++n);
    for (let i = 0; i < 4; i++) { await step(fault); await step(); }
    await step(fault);
    expect(sent).toHaveLength(0);
    monitor = new DispatchHealth(home, 'runner-a');
    await step(fault);
    expect(sent).toEqual([{ ...fault, openedAt: 10 }]);
    for (let i = 0; i < 60; i++) await step(i === 10 ? undefined : fault);
    await step();
    await step();
    expect(sent).toHaveLength(1);
    monitor = new DispatchHealth(home, 'runner-a');
    await step();
    await step();
    expect(sent).toEqual([{ ...fault, openedAt: 10 }, { ...fault, openedAt: 10, recoveredAt: 74 }]);
    for (let i = 0; i < 5; i++) await step(fault);
    expect(sent.at(-1)).toEqual({ ...fault, openedAt: 79 });
    expect(statSync(path(home)).mode & 0o777).toBe(0o600);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('断网和进程重启不丢待发状态，先故障后恢复；输出与磁盘不含原文', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-'));
  try {
    const failed = async () => { throw new Error('private-sentinel'); };
    const health = new DispatchHealth(home, 'runner-a');
    const input = { phase: 'tick', category: dispatchCategory(new Error("Couldn't coerce private-sentinel")) } as const;
    for (let i = 0; i < 9; i++) await health.observe(i < 5 ? input : undefined, failed, i + 1);
    expect(readFileSync(path(home), 'utf8')).not.toContain('private-sentinel');
    const sent: unknown[] = [];
    const next = new DispatchHealth(home, 'runner-a');
    for (let i = 0; i < 3; i++) await next.observe(undefined, async event => { sent.push(event); });
    expect(sent).toEqual([{ ...fault, openedAt: 5 }, { ...fault, openedAt: 5, recoveredAt: 9 }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('告警键只用固定枚举和节点摘要', () => {
  const event = { ...fault, nodeId: 'sensitive-node', openedAt: 123 };
  expect(runnerAlertKey(event)).toMatch(/^runner:dispatch:[a-f0-9]{16}:tick:schema$/);
  expect(runnerAlertKey(event)).toBe(runnerAlertKey({ ...event, recoveredAt: 124 }));
  expect(() => runnerAlertKey({ ...event, category: 'sensitive' } as unknown as typeof event)).toThrow();
  expect(dispatchCategory('Transaction conflict')).toBe('conflict');
  expect(dispatchCategory('private-sentinel')).toBe('unknown');
});

test('样本有时限、执行端不串线、长期投递失败积压有界', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-'));
  try {
    const a = new DispatchHealth(home, 'a', () => {});
    const sent: unknown[] = [];
    const publish = async (event: unknown) => { sent.push(event); };
    for (let n = 1; n <= 4; n++) await a.observe(fault, publish, n);
    const b = new DispatchHealth(home, 'b');
    await b.observe(fault, publish, 5);
    await a.observe(undefined, publish, 5);
    await a.observe(fault, publish, 1_800_006);
    expect(sent).toHaveLength(0);
    expect(readdirSync(join(home, 'private'))).toHaveLength(2);
    const offline = async () => { throw new Error('offline'); };
    for (let n = 0; n < 180; n++) await a.observe(n % 9 < 5 ? fault : undefined, offline, 2_000_000 + n);
    const files = readdirSync(join(home, 'private'));
    const count = files.map(name => JSON.parse(readFileSync(join(home, 'private', name), 'utf8')).outbox.length);
    expect(Math.max(...count)).toBe(32);
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test('five consecutive failures still count when long passes do not fit in the rolling window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-streak-'));
  try {
    let mon = new DispatchHealth(home, 'streak-fixture');
    const events: unknown[] = [];
    const publish = async (event: unknown) => { events.push(event); };
    for (let i=1;i<=4;i++) await mon.observe(fault,publish,i*1_900_000);
    expect(events).toEqual([]);
    mon = new DispatchHealth(home, 'streak-fixture');
    await mon.observe(fault,publish,9_500_000);
    expect(events).toEqual([{...fault,openedAt:9_500_000}]);
  } finally { rmSync(home, {recursive:true,force:true}); }
});


test('a globally skipped pass cannot count toward recovery or failure streaks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-paused-'));
  try {
    const monitor = new DispatchHealth(home, 'pause-fixture');
    const sent: unknown[] = [];
    const publish = async (event: unknown) => { sent.push(event); };
    for (let i=1;i<=5;i++) await monitor.observe(fault,publish,i);
    await monitor.observe(undefined,publish,6);
    await monitor.observe(undefined,publish,7);
    await monitor.observe(null,publish,8);
    await monitor.observe(undefined,publish,9);
    await monitor.observe(undefined,publish,10);
    expect(sent).toHaveLength(1);
    await monitor.observe(undefined,publish,11);
    await monitor.observe(undefined,publish,12);
    expect(sent).toEqual([{...fault,openedAt:5},{...fault,openedAt:5,recoveredAt:12}]);
  } finally { rmSync(home, {recursive:true,force:true}); }
});
