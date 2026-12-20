import { expect, test } from 'bun:test';
import { holdLive, setLiveTransportForTest, subscribeLive } from '../src/ui/realtime.ts';
import type { LiveHandlers } from '../src/ui/source.ts';

let opened = 0;
let closed = 0;
let sdkRestored = false;
let handlers: LiveHandlers | undefined;
setLiveTransportForTest((h) => {
  opened++;
  handlers = h;
  h.state('live');
  if (sdkRestored) h.change(['*']);
  return () => { closed++; };
});

test('登录期间切换页面（旧页监听清零、新页再订阅）不关闭也不重建实时连接；释放后才关闭', () => {
  const release = holdLive();
  expect(opened).toBe(1);
  const seen: string[][] = [];
  const offTasks = subscribeLive((t) => seen.push(t));
  offTasks(); // 离开执行任务页：页面监听清零
  const offNotes = subscribeLive((t) => seen.push(['notes', ...t]));
  expect({ opened, closed }).toEqual({ opened: 1, closed: 0 });
  handlers!.change(['lane_note']);
  expect(seen).toEqual([['notes', 'lane_note']]);
  offNotes();
  expect(closed).toBe(0);
  release();
  release(); // 重复释放无副作用
  expect({ opened, closed }).toEqual({ opened: 1, closed: 1 });
});

test('没有持有时仍按旧行为：最后一个监听离开即关闭', () => {
  const before = { opened, closed };
  const off = subscribeLive(() => undefined);
  expect(opened).toBe(before.opened + 1);
  off();
  expect(closed).toBe(before.closed + 1);
});

test('首读与订阅一起失败：退避期间新增监听不抢连，恢复后只补读一次，SDK 重连不双读', async () => {
  const seen: string[][] = [];
  const release = holdLive();
  const off = subscribeLive((tables) => seen.push(tables));
  const before = opened;
  try {
    handlers!.failed();
    const another = subscribeLive(() => undefined);
    another();
    expect(opened).toBe(before);
    expect(seen).toEqual([]);
    await Bun.sleep(1100);
    expect(opened).toBe(before + 1);
    expect(seen).toEqual([['*']]);
    handlers!.state('offline');
    handlers!.state('live');
    handlers!.change(['*']);
    expect(seen).toEqual([['*'], ['*']]);
  } finally {
    off();
    release();
  }
});

test('明确授权拒绝不自动重连；主动重试后新会话不继承拒绝监听或补读', async () => {
  const denials: string[] = [];
  const release = holdLive((message) => denials.push(message));
  const before = opened;
  try {
    handlers!.failed({ phase: 'auth', detail: '当前账号未获老板端授权' });
    expect(denials).toEqual(['当前账号未获老板端授权']);
    await Bun.sleep(1100);
    expect(opened).toBe(before);
  } finally {
    release();
  }
  const seen: string[][] = [];
  const off = subscribeLive((tables) => seen.push(tables));
  try {
    expect(opened).toBe(before + 1);
    expect(seen).toEqual([]);
    handlers!.failed({ phase: 'auth', detail: '另一次拒绝' });
    expect(denials).toHaveLength(1);
  } finally {
    off();
  }
});

test('外层重试与 SDK connected 同轮恢复：SDK 已给全量变化时不再补第二读', async () => {
  const seen: string[][] = [];
  const off = subscribeLive((tables) => seen.push(tables));
  try {
    handlers!.failed();
    sdkRestored = true;
    await Bun.sleep(1100);
    expect(seen).toEqual([['*']]);
  } finally {
    sdkRestored = false;
    off();
  }
});
