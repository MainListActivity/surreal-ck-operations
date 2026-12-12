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


test('慢轮与退避：冲突、断网与成功交替，满八轮五败时打开一次并按原签名恢复', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-slow-'));
  try {
    const events: unknown[] = [];
    const send = async (event: unknown) => { events.push(event); };
    const conflict = { phase: 'tick', category: dispatchCategory(new Error('Transaction conflict')) } as const;
    const network = { phase: 'tick', category: dispatchCategory(new Error('network disconnected')) } as const;
    const m = new DispatchHealth(home, 'slow');
    let now = 10_000_000;
    for (const [i, result] of [conflict, undefined, network, undefined, conflict, network, undefined, conflict].entries()) {
      expect(events).toHaveLength(0);
      now += (i === 3 ? 2_000 : i % 2 ? 80 : 140) * 1000 + 300_000;
      await m.observe(result, send, now);
    }
    const start = { phase: 'tick', category: 'conflict', openedAt: now };
    expect(events).toEqual([start]);
    await m.observe(network, send, now += 120_000);
    await m.observe(undefined, send, now += 120_000);
    await m.observe(undefined, send, now += 120_000);
    expect(events).toEqual([start]);
    await m.observe(undefined, send, now += 120_000);
    expect(events).toEqual([start, { ...start, recoveredAt: now }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('零散失败不跨过 90 分钟边界拼接，真实五连败不受时限', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-expiry-'));
  try {
    const monitor = new DispatchHealth(home, 'expiry');
    const events: unknown[] = [];
    const send = async (event: unknown) => { events.push(event); };
    let now = 10_000_000;
    for (const result of [fault, undefined, fault, undefined, fault, undefined, fault]) {
      await monitor.observe(result, send, ++now);
    }
    await monitor.observe(fault, send, now += 90 * 60_000);
    expect(events).toEqual([]);
    for (let i = 0; i < 3; i++) await monitor.observe(fault, send, now += 2_000_000);
    expect(events).toEqual([{ ...fault, openedAt: now }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('慢轮窗口首轮或末轮成功仍触发，最后失败类别跨重启保留', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runner-health-edge-'));
  try {
    for (const pattern of ['FFSFSFFS', 'SFFSFSFF']) {
      let monitor = new DispatchHealth(home, pattern);
      const events: unknown[] = [];
      for (const [i, result] of [...pattern].entries()) {
        if (i === 7) monitor = new DispatchHealth(home, pattern);
        expect(events).toHaveLength(0);
        await monitor.observe(result === 'F' ? fault : undefined, async event => { events.push(event); }, (i + 1) * 350_000);
      }
      expect(events).toEqual([{ ...fault, openedAt: 2_800_000 }]);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
