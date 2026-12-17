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
 * `continuous` 一直发工具（这一轮一直在动手）；`once` 只发一次（之后这一轮安静下来）；
 * `failing` 一直发失败的工具结果（`is_error: true`）：工具都在结束，但没有一次成功完成。
 */
function nativeClientScript(dir: string, mode: 'continuous' | 'once' | 'failing'): string {
  const script = join(dir, `native-client-${mode}.mjs`);
  writeFileSync(script, [
    'process.stdin.resume();',
    'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'emit({ type: "system", session_id: "sess-native-fixture" });',
    'let n = 0;',
    'const work = () => {',
    '  const id = "tool-" + (++n);',
    '  emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "false" } }] } });',
    `  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: ${mode === 'failing'} }] } });`,
    '};',
    'work();',
    mode === 'once' ? 'setInterval(() => {}, 1000);' : 'setInterval(work, 40);',
  ].join('\n'));
  return script;
}

interface NativeTurn { runtime: NativeRuntime; sessionId: string; turnId: string }

/** 真原生执行端：真子进程、真事件流、真工具完成；这一轮没有最终文本。 */
async function liveNativeTurn(dir: string, employeeId: string, clock: { now: () => number }, mode: 'continuous' | 'once' | 'failing'): Promise<NativeTurn> {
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

  test('任务对不上：同会话同轮次但凭据属于别的任务，不能延长这条租约', async () => {
    const { w, d, inst, agent, now } = await setup();
    w.setTurnTelemetry((a, turn) => turn === 'turn-1'
      ? { turn, toolsCompleted: 3, lastToolCompletedAt: now * 1000, lastActivityAt: now * 1000 }
      : undefined);
    // sidecar 这一层：问别的任务拿不到遥测。
    expect(w.pool.turnActivity(inst.id, 'scoped-other')).toBeUndefined();
    const scoped = w.pool.turnActivity(inst.id, 'scoped')!;
    expect(scoped).toBeDefined();
    // 调度器这一层：执行端返回的凭据任务与本租约任务对不上（持有者、轮次、投递、围栏都相同）。
    Object.assign(w.pool, { turnActivity: () => ({ ...scoped, proof: { ...scoped.proof, taskId: 'scoped-other' } }) });
    await d.tick();
    // 先按未知走有界核对：提醒写 checkpoint，租约不动。
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    expect(w.logs.some(l => l.includes('checkpoint nudge'))).toBe(true);
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['scoped']);
    expect(w.events).toContain('revoke:scoped');
    expect(w.pool.turnActivity(inst.id, 'scoped')).toBeDefined();
  });

  test('连续只有失败 tool_result 的真实原生流：不算进展、不延寿，也没有重复派工与交卷', async () => {
    const w = world('engineering', { journal: true });
    w.addTask('native-failing');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const dir = mkdtempSync(join(tmpdir(), 'native-turn-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const clock = { now: () => Date.now() };
    const turn = await liveNativeTurn(dir, inst.id, clock, 'failing');
    const { runtime, sessionId, turnId } = turn;
    inst.paseoAgentId = sessionId;
    w.pool.bindAgent(inst.id, sessionId);
    await w.pool.turnStarted(sessionId, turnId);
    w.agents.set(sessionId, { id: sessionId, status: 'running' });
    w.paseo.status = async id => id === sessionId ? await runtime.status(id) : undefined;
    w.paseo.logsTail = async () => '';
    w.paseo.canSend = id => runtime.canSend(id);
    w.paseo.send = async (id, body) => { w.events.push(`send:${id}`); return runtime.send(id, body); };
    w.paseo.stop = async id => { w.events.push(`stop:${id}`); return runtime.stop(id); };
    const telemetry = (runtime as { turnActivity?: (a: string, t: string) => TurnActivity | undefined }).turnActivity?.bind(runtime);
    w.setTurnTelemetry((agent, turn) => telemetry?.(agent, turn));

    // 真子进程一直在发失败 tool_result：工具都结束了，但没有一次成功完成。
    const first = await waitForToolCompletion(turn);
    expect(first).toBeGreaterThan(0);
    const observed = runtime.turnActivity(sessionId, turnId)!;
    expect(observed.toolsCompleted).toBeGreaterThan(0);
    expect(observed.lastToolCompletedAt).toBeUndefined();

    const base = Math.floor(clock.now() / 1000);
    w.rows[0]!.progressAt = base - (STALL_MINUTES + 1) * MINUTE;
    w.setNow(base);
    const before = { delivery: w.rows[0]!.row.delivery_id, fence: w.rows[0]!.row.fence, employee: w.rows[0]!.currentEmployee };
    const sighting = await d.tick();
    // 只是一次有界核对，不是无限续命：催办没能送达（这一轮正忙），租约原封不动。
    expect(sighting.revoked).toEqual([]);
    expect(w.rows[0]!.currentEmployee).toBe(before.employee);
    expect(w.rows[0]!.row.delivery_id).toBe(before.delivery);
    expect(w.rows[0]!.row.fence).toBe(before.fence);
    expect(w.logs.some(l => l.includes('checkpoint nudge not delivered'))).toBe(true);
    // 有界核对阶段没有重复派工：仍然只有最初的这一次认领。
    expect(w.events.filter(e => e.startsWith('claim:'))).toHaveLength(1);
    const priorEvents = w.events.length;

    // 失败工具源源不断，压过静默窗之后仍按有界核对收回：连续失败不能延寿。
    clock.now = () => (base + (QUIET_MINUTES + 1) * MINUTE) * 1000;
    const later = await waitForToolCompletion(turn, first);
    expect(later).toBeGreaterThan(first);
    w.setNow(base + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['native-failing']);
    expect(w.events).toContain('revoke:native-failing');

    // 回收之前那次租约里没有第二次认领，也没有重复交卷或复核；回收之后最多只是一次新的正常派工。
    expect(w.events.slice(0, priorEvents).filter(e => e.startsWith('claim:'))).toHaveLength(1);
    expect(w.events.slice(priorEvents).filter(e => e.startsWith('claim:')).length).toBeLessThanOrEqual(1);
    expect(w.events.filter(e => e.startsWith('submit:') || e.startsWith('review:'))).toEqual([]);
    expect(w.events.filter(e => e.startsWith('send:'))).toEqual([]);
    expect(w.events.filter(e => e === `stop:${sessionId}`)).toHaveLength(1);
    await runtime.close();
  });
});

describe('催办只按真实投递回执计送达，且不打断正在忙或收尾的轮次', () => {
  const quietSetup = async () => {
    const w = world('engineering', { journal: true });
    w.addTask('nudge');
    const d = w.dispatcher();
    await d.tick();
    const inst = w.instances[0]!;
    const agent = inst.paseoAgentId!;
    await w.pool.turnStarted(agent, 'turn-1');
    const now = Math.floor(Date.now() / 1000);
    w.rows[0]!.progressAt = now - (STALL_MINUTES + 1) * MINUTE;
    w.setNow(now);
    const stale = (now - (QUIET_MINUTES + 5) * MINUTE) * 1000;
    w.setTurnTelemetry((a, turn) => turn === 'turn-1'
      ? { turn, toolsCompleted: 1, lastToolCompletedAt: stale, lastActivityAt: stale }
      : undefined);
    return { w, d, inst, agent, now };
  };

  test('投递抛错：草稿保留但不标已送达，日志按实际结果说话；之后仍按有界核对回收', async () => {
    const { w, d, inst, agent, now } = await quietSetup();
    w.paseo.canSend = () => true;
    w.paseo.send = async () => { w.events.push(`send-attempt:${agent}`); throw new Error('lane refused'); };
    const sighting = await d.tick();
    expect(sighting.revoked).toEqual([]);
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);
    expect(w.events.filter(e => e === `send-attempt:${agent}`)).toHaveLength(1);
    expect(w.events.filter(e => e === 'markSent:d-nudge-nudge')).toEqual([]);
    expect(w.logs.some(l => l.includes('checkpoint nudge drafted but not delivered'))).toBe(true);
    expect(w.logs.some(l => l.includes('checkpoint nudge delivered'))).toBe(false);
    // 有界核对之后安静仍超过静默窗：租约回收。
    w.setNow(now + (QUIET_MINUTES + 1) * MINUTE);
    const report = await d.tick();
    expect(report.revoked).toEqual(['nudge']);
  });

  test('投递成功：取得回执才标已送达一次，忙轮或收尾中不投递也不打断', async () => {
    const { w, d, inst, agent } = await quietSetup();
    w.paseo.canSend = () => true;
    w.paseo.send = async (id, body) => { w.events.push(`send:${id}`); w.sentBodies.push({ id, body }); };
    const sighting = await d.tick();
    expect(sighting.revoked).toEqual([]);
    expect(w.events.filter(e => e === `send:${agent}`)).toHaveLength(1);
    expect(w.events.filter(e => e === 'markSent:d-nudge-nudge')).toHaveLength(1);
    expect(w.sentBodies).toHaveLength(1);
    expect(w.logs.some(l => l.includes('checkpoint nudge delivered'))).toBe(true);
    expect(w.events.filter(e => e.startsWith('stop:'))).toEqual([]);
    // 同一轮再次 tick：仍在静默窗内有界核对，不重复催办、不重复标送达。
    await d.tick();
    expect(w.events.filter(e => e === `send:${agent}`)).toHaveLength(1);
    expect(w.events.filter(e => e === 'markSent:d-nudge-nudge')).toHaveLength(1);
    expect(w.rows[0]!.currentEmployee).toBe(inst.id);

    // 执行端报忙（或在收尾窗口）：不能收消息就不投递，也不留送达标记。
    const busy = await quietSetup();
    busy.w.agents.set(busy.agent, { id: busy.agent, status: 'running' });
    busy.w.paseo.canSend = () => false;
    busy.w.paseo.send = async () => { busy.w.events.push(`send-attempt:${busy.agent}`); };
    const waiting = await busy.d.tick();
    expect(waiting.revoked).toEqual([]);
    expect(busy.w.events.filter(e => e.startsWith('send-attempt:'))).toEqual([]);
    expect(busy.w.events.filter(e => e === 'markSent:d-nudge-nudge')).toEqual([]);
    expect(busy.w.events.filter(e => e.startsWith('stop:'))).toEqual([]);
    expect(busy.w.logs.some(l => l.includes('holder busy, checkpoint nudge not delivered (no interruption)'))).toBe(true);
    expect(busy.w.rows[0]!.currentEmployee).toBe(busy.inst.id);
  });
});
