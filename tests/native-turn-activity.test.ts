import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeRuntime } from '../src/runner/native.ts';
import type { TurnActivity } from '../src/runner/contracts.ts';
import { cleanup, world } from './support/dispatch-world.ts';

afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

const MINUTE = 60;
const STALL_MINUTES = 90;      // 公司配置里的 stallMinutes：没有 checkpoint 就算「没有工作进度」
const QUIET_MINUTES = 20;      // 静默窗：这一轮安静多久就算闲下来了
const HARD_CAP_MINUTES = 270;  // 硬上限：再新的进展也不能一直占着租约

/**
 * 一个真的原生 CLI：claude 的 stream-json 事件形状，工具调用与工具结果都发，
 * 但不发 result 终态——整轮没有最终文本，会话一直 busy。
 * 这正是生产里被误回收的那一轮：工具在跑、租约在、但没有收尾文本。
 *
 * `continuous` 一直发工具（这一轮一直在动手）；`once` 只发一次（之后这一轮安静下来）。
 */
function nativeClientScript(dir: string, mode: 'continuous' | 'once'): string {
  const script = join(dir, `native-client-${mode}.mjs`);
  writeFileSync(script, [
    'process.stdin.resume();',
    'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'emit({ type: "system", session_id: "sess-native-fixture" });',
    'let n = 0;',
    'const work = () => {',
    '  const id = "tool-" + (++n);',
    '  emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "echo working" } }] } });',
    '  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] } });',
    '};',
    'work();',
    mode === 'continuous' ? 'setInterval(work, 40);' : 'setInterval(() => {}, 1000);',
  ].join('\n'));
  return script;
}

interface NativeTurn { runtime: NativeRuntime; sessionId: string; turnId: string }

/** 真原生执行端：真子进程、真事件流、真工具完成；这一轮没有最终文本。 */
async function liveNativeTurn(dir: string, employeeId: string, clock: { now: () => number }, mode: 'continuous' | 'once'): Promise<NativeTurn> {
  const runtime = new NativeRuntime({
    root: join(dir, 'runtime'), host: 'test-native',
    command: () => [process.execPath, nativeClientScript(dir, mode)],
    environment: async () => ({}),
    onStarted: async () => {},
    activityClock: () => clock.now(),
  });
  const sessionId = await runtime.spawn({ title: 'native', provider: 'claude', model: 'fixture', cwd: dir,
    workspaceTitle: 'native', labels: { employee_id: employeeId }, env: {}, prompt: 'work' });
  await runtime.activate(sessionId);
  const turnId = runtime.describe(sessionId)!.turnId!;
  return { runtime, sessionId, turnId };
}

/**
 * 等这一轮真的完成了一次工具（真实事件流，不是替身）。
 * 用修复前就有的活动流来观察：这一轮完成了多少个工具。
 */
async function waitForToolCompletion(turn: NativeTurn, after = 0): Promise<number> {
  for (let n = 0; n < 200; n++) {
    const done = turn.runtime.activity().find(a => a.turn === turn.turnId)?.toolsCompleted ?? 0;
    if (done > after) return done;
    await Bun.sleep(20);
  }
  return 0;
}

describe('原生执行端的一轮靠真实工具完成续命，不靠会话时间线', () => {
  test('有真实工具完成的忙碌轮次：压过静默窗也保留原租约', async () => {
    const w = world('engineering', { journal: true });
    w.addTask('native-live');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const dir = mkdtempSync(join(tmpdir(), 'native-turn-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    // 时间压缩用的时钟：执行端的活动时刻与派工端的公司时间一起走。
    const clock = { now: () => Date.now() };
    const turn = await liveNativeTurn(dir, inst.id, clock, 'continuous');
    const { runtime, sessionId, turnId } = turn;

    // 会话换成真的原生会话：租约还是同一份，轮次与工具遥测都来自真实执行端。
    inst.paseoAgentId = sessionId;
    w.pool.bindAgent(inst.id, sessionId);
    await w.pool.turnStarted(sessionId, turnId);
    w.agents.set(sessionId, { id: sessionId, status: 'running' });
    w.paseo.status = async id => id === sessionId ? await runtime.status(id) : undefined;
    w.paseo.logsTail = async () => '';
    w.paseo.canSend = id => runtime.canSend(id);
    w.paseo.send = async (id, body) => { w.events.push(`send:${id}`); return runtime.send(id, body); };
    w.paseo.stop = async id => runtime.stop(id);
    // 执行端不提供轮次遥测时（修复前），这一段就是「没有证据」，不是「什么都没干」。
    const telemetry = (runtime as { turnActivity?: (a: string, t: string) => TurnActivity | undefined }).turnActivity?.bind(runtime);
    w.setTurnTelemetry((agent, turn) => telemetry?.(agent, turn));

    const first = await waitForToolCompletion(turn);
    expect(first).toBeGreaterThan(0);

    // 合成时间：进度停在 91 分钟前（面板上看起来卡住），刚刚完成过一次工具。
    const base = Math.floor(clock.now() / 1000);
    w.rows[0]!.progressAt = base - (STALL_MINUTES + 1) * MINUTE;
    w.setNow(base);
    const before = { delivery: w.rows[0]!.row.delivery_id, fence: w.rows[0]!.row.fence, employee: w.rows[0]!.currentEmployee };
    expect((await d.tick()).revoked).toEqual([]);

    // 时间压过静默窗（21 分钟）：这一轮仍在完成工具，工作不能被当成闲下来。
    clock.now = () => (base + (QUIET_MINUTES + 1) * MINUTE) * 1000;
    const later = await waitForToolCompletion(turn, first);
    expect(later).toBeGreaterThan(first);
    w.setNow(base + (QUIET_MINUTES + 1) * MINUTE);

    const report = await d.tick();
    expect(report.revoked).toEqual([]);
    expect(w.rows[0]!.currentEmployee).toBe(before.employee);
    // 原租约原封不动：投递、围栏、持有者都没变。
    expect(w.rows[0]!.row.delivery_id).toBe(before.delivery);
    expect(w.rows[0]!.row.fence).toBe(before.fence);
    // 没有重复派工，也没有重复的复核或写入。
    expect(w.events.filter(e => e.startsWith('claim:'))).toHaveLength(1);
    expect(w.events.filter(e => e.startsWith('submit:') || e.startsWith('review:'))).toEqual([]);
    // 忙的那一轮没有被打断，也没有把催办塞进正在跑的活。
    expect(w.events.filter(e => e === `stop:${sessionId}`)).toEqual([]);
    expect(w.events.filter(e => e === `send:${sessionId}`)).toEqual([]);
    expect(runtime.describe(sessionId)?.turnId).toBe(turnId);
    await runtime.close();
  });

  test('安静超过 20 分钟：这一轮没有新的工具完成，租约仍然被回收（有界核对）', async () => {
    const w = world('engineering', { journal: true });
    w.addTask('native-quiet');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const dir = mkdtempSync(join(tmpdir(), 'native-turn-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const clock = { now: () => Date.now() };
    const turn = await liveNativeTurn(dir, inst.id, clock, 'once');
    const { runtime, sessionId, turnId } = turn;
    inst.paseoAgentId = sessionId;
    w.pool.bindAgent(inst.id, sessionId);
    await w.pool.turnStarted(sessionId, turnId);
    w.agents.set(sessionId, { id: sessionId, status: 'running' });
    w.paseo.status = async id => id === sessionId ? await runtime.status(id) : undefined;
    w.paseo.logsTail = async () => '';
    w.paseo.canSend = id => runtime.canSend(id);
    w.paseo.send = async (id, body) => { w.events.push(`send:${id}`); return runtime.send(id, body); };
    w.paseo.stop = async id => runtime.stop(id);
    const telemetry = (runtime as { turnActivity?: (a: string, t: string) => TurnActivity | undefined }).turnActivity?.bind(runtime);
    w.setTurnTelemetry((agent, turn) => telemetry?.(agent, turn));

    const first = await waitForToolCompletion(turn);
    expect(first).toBeGreaterThan(0);
    const base = Math.floor(clock.now() / 1000);
    w.rows[0]!.progressAt = base - (STALL_MINUTES + 1) * MINUTE;
    // 这一轮在 25 分钟前完成了最后一次工具，之后一直安静。
    w.setNow(base + (QUIET_MINUTES + 5) * MINUTE);
    const sighting = await d.tick();
    // 第一次看见安静：还有一次有界核对，租约仍在。
    expect(sighting.revoked).toEqual([]);
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    // 催办没能送达（这一轮正忙），没有投递就没有回执。
    expect(w.events.filter(e => e === `send:${sessionId}`)).toEqual([]);
    expect(w.logs.some(line => line.includes('checkpoint nudge not delivered'))).toBe(true);

    w.setNow(base + (QUIET_MINUTES + 5 + QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['native-quiet']);
    expect(w.events).toContain('revoke:native-quiet');
    await runtime.close();
  });

  test('硬上限保留：再新的工具完成也不能一直占着租约', async () => {
    const w = world('engineering', { journal: true });
    w.addTask('native-cap');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const agent = inst.paseoAgentId!;
    await w.pool.turnStarted(agent, 'turn-cap');
    const now = Math.floor(Date.now() / 1000);
    w.rows[0]!.progressAt = now - (HARD_CAP_MINUTES + 2) * MINUTE;
    // 工具刚刚完成过：只是进展，不越过硬上限。
    w.setTurnTelemetry((a, turn) => turn === 'turn-cap'
      ? { turn, toolsCompleted: 9, lastToolCompletedAt: now * 1000, lastActivityAt: now * 1000 }
      : undefined);
    w.setNow(now);
    const report = await d.tick();
    expect(report.revoked).toEqual(['native-cap']);
    expect(w.events).toContain('revoke:native-cap');
  });
});

describe('只有当前租约当前轮次的工具完成才能续命', () => {
  const setup = async () => {
    const w = world('engineering', { journal: true });
    w.addTask('scoped');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const agent = inst.paseoAgentId!;
    await w.pool.turnStarted(agent, 'turn-1');
    const now = Math.floor(Date.now() / 1000);
    w.rows[0]!.progressAt = now - (STALL_MINUTES + 1) * MINUTE;
    w.setNow(now);
    return { w, d, inst, agent, now };
  };

  test('投递或围栏对不上：旧投递的工具完成不能延长现在的租约', async () => {
    const { w, d, inst, now } = await setup();
    w.setTurnTelemetry((a, turn) => turn === 'turn-1'
      ? { turn, toolsCompleted: 3, lastToolCompletedAt: now * 1000, lastActivityAt: now * 1000 }
      : undefined);
    // 任务行的投递/围栏与本地租约凭据不一致：这份遥测属于别的代际。
    w.rows[0]!.row.delivery_id = 'd-other';
    w.rows[0]!.row.fence = (w.rows[0]!.row.fence ?? 0) + 1;
    await d.tick();
    expect(w.rows[0]!.currentEmployee).toBe(inst.id); // 第一次看见安静：还有一次有界核对
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
  });

  test('轮次对不上：上一轮的工具完成不能延长这一轮', async () => {
    const { w, d, inst, now } = await setup();
    // 遥测属于别的轮次：执行端没有这一轮的记录。
    w.setTurnTelemetry((a, turn) => turn === 'turn-old'
      ? { turn, toolsCompleted: 3, lastToolCompletedAt: now * 1000, lastActivityAt: now * 1000 }
      : undefined);
    await d.tick();
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
  });

  test('别的会话（别的租户）的工具完成不能延长这条租约', async () => {
    const { w, d, inst, now } = await setup();
    // 遥测的会话对不上：sidecar 只认持有这次租约的那一个会话。
    w.setTurnTelemetry((a, turn) => turn === 'turn-1' && a === 'native:other-host:other-session'
      ? { turn, toolsCompleted: 3, lastToolCompletedAt: now * 1000, lastActivityAt: now * 1000 }
      : undefined);
    await d.tick();
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
  });

  test('只有心跳与助手文本，没有成功的工具完成：不算进展', async () => {
    const { w, d, inst, now } = await setup();
    // 有遥测、有计数、有活动时刻，但没有一次成功完成的工具。
    w.setTurnTelemetry((a, turn) => turn === 'turn-1'
      ? { turn, toolsCompleted: 0, lastActivityAt: now * 1000 }
      : undefined);
    await d.tick();
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
  });

  test('遥测未知：仍然有界，不会无限占着租约', async () => {
    const { w, d, now } = await setup();
    // 执行端不提供这一轮的遥测：按未知处理，交给既有判据。
    w.setTurnTelemetry(() => undefined);
    await d.tick();
    expect(w.rows[0]!.currentEmployee).toBeDefined();
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
  });
});
