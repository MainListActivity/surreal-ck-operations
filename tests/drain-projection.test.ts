// drain 投影的隔离测试（0.13.141）：会话失权时经受控恢复重发幂等写/幂等读。
// 生产现场：[drain] state write failed; retry at heartbeat——UPSERT 打在失权会话上，
// 靠心跳兜底要晚一轮；作业写回同理。这里直接调用投影链路，覆盖两个入口的恢复语义。
import { describe, expect, test } from 'bun:test';
import type { Surreal } from 'surrealdb';
import {
  DRAIN_PROJECTION_SQL, drainProjectionFingerprint, drainProjectionId, readDrainProjection, writeDrainProjection,
  type DrainProjectionState,
} from '../src/runner/drain-projection.ts';

/** 假库：按记录 id 存行，UPSERT 是同主键整行覆盖（与真实 SQL 语义一致）。 */
function fakeDb(options: { failWith?: Error; failTimes?: number } = {}) {
  const rows = new Map<string, Record<string, unknown>>();
  const writes: Array<{ id: string; vars: Record<string, unknown> }> = [];
  let remaining = options.failTimes ?? 0;
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      if (sql !== DRAIN_PROJECTION_SQL) throw new Error(`假库未识别的语句：${sql}`);
      const id = String(vars.id);
      if (remaining > 0 && options.failWith) { remaining--; throw options.failWith; }
      writes.push({ id, vars });
      const row = { ...vars, kind: 'runner_drain' };
      rows.set(id, row);
      return [[row]];
    },
  };
  return { db: db as unknown as Surreal, rows, writes };
}

/** 受控恢复替身：只认会话失权；每次调用换代并返回栅栏。 */
function recovery(calls: string[], options: { failWith?: Error } = {}) {
  let generation = 0;
  return async (error: unknown) => {
    if (!(error instanceof Error) || !/^(?:Method not allowed\.?|The session has expired(?:[.:].*)?)$/i.test(error.message.trim())) return;
    calls.push('reconnect');
    if (options.failWith) throw options.failWith;
    generation++;
    const gen = generation;
    return () => { if (generation !== gen) throw new Error('ops write session changed'); };
  };
}

const state = (over: Partial<DrainProjectionState> = {}): DrainProjectionState => ({
  drain: true, reason: 'pending_update', blockedSessions: ['native:mac-native:abc'],
  blockedTasks: ['task:⟨11111111-1111-1111-1111-111111111111⟩'],
  version: '0.13.141', sha: 'abc123', ...over,
});

const deps = (db: Surreal, over: Partial<Parameters<typeof writeDrainProjection>[0]> = {}) => ({
  db, nodeId: 'mac-native', runner: 'native:mac-native', ...over,
});

describe('drain 投影：会话失权后的幂等重发', () => {
  test('首次 UPSERT 失权 → 受控恢复后重发 → company_meta 行落库且内容正确', async () => {
    const calls: string[] = [];
    const { db, rows, writes } = fakeDb({ failWith: new Error('Method not allowed'), failTimes: 1 });
    await writeDrainProjection(deps(db, { scopeRecovery: recovery(calls) }), state());
    expect(calls).toEqual(['reconnect']);
    expect(writes.length).toBe(1); // 只有恢复后的重发真正写库
    const row = rows.get(drainProjectionId('mac-native'))!;
    expect(row).toMatchObject({
      kind: 'runner_drain', node: 'mac-native', runner: 'native:mac-native',
      drain: true, reason: 'pending_update', version: '0.13.141', sha: 'abc123',
      sessions: ['native:mac-native:abc'],
    });
  });

  test('重复写幂等：同一主键只有一行，内容不被改成 drain=false', async () => {
    const { db, rows } = fakeDb();
    const first = state({ drain: true, reason: 'pending_update' });
    const second = state({ drain: false, reason: 'none' });
    await writeDrainProjection(deps(db), first);
    await writeDrainProjection(deps(db), second);
    expect(rows.size).toBe(1);
    expect(rows.get(drainProjectionId('mac-native'))!).toMatchObject({ drain: false, reason: 'none' });
    // 指纹不同的两份内容：指纹只用于「要不要重写」，内容本身始终以最后一次写为准。
    expect(drainProjectionFingerprint(first)).not.toBe(drainProjectionFingerprint(second));
  });

  test('非会话失权错误原样抛出，不写库', async () => {
    const calls: string[] = [];
    const denial = new Error('Permission denied');
    const { db, rows, writes } = fakeDb({ failWith: denial, failTimes: 1 });
    let thrown: unknown;
    try {
      await writeDrainProjection(deps(db, { scopeRecovery: recovery(calls) }), state());
    } catch (error) { thrown = error; }
    expect(thrown).toBe(denial);
    expect(calls).toEqual([]); // 不是会话失权 → 不触发恢复
    expect(writes).toEqual([]);
    expect(rows.size).toBe(0);
  });

  test('栅栏换代竞态：重发被拒（会话又换了），原始失权作为 cause 保留，且没有写入', async () => {
    const calls: string[] = [];
    const denial = new Error('Method not allowed');
    const { db, writes } = fakeDb({ failWith: denial, failTimes: 1 });
    // 恢复完成，但返回的栅栏判定会话又换代了：重发不得落在未验证的会话上。
    const recover = async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== 'Method not allowed') return;
      calls.push('reconnect');
      return () => { throw new Error('ops write session changed'); };
    };
    let thrown: unknown;
    try {
      await writeDrainProjection(deps(db, { scopeRecovery: recover }), state());
    } catch (error) { thrown = error; }
    expect((thrown as Error).message).toBe('ops write session changed');
    expect((thrown as Error).cause).toBe(denial);
    expect(writes).toEqual([]); // 重发没有发生
    expect(calls).toEqual(['reconnect']);
  });

  test('恢复本身失败：抛出的仍是原始失权，重连原因挂在 cause 上', async () => {
    const calls: string[] = [];
    const denial = new Error('The session has expired');
    const reconnectError = new Error('database reconnect failed: transport');
    const { db } = fakeDb({ failWith: denial, failTimes: 1 });
    let thrown: unknown;
    try {
      await writeDrainProjection(deps(db, { scopeRecovery: recovery(calls, { failWith: reconnectError }) }), state());
    } catch (error) { thrown = error; }
    expect(thrown).toBe(denial);
    expect((thrown as Error).cause).toBe(reconnectError);
  });
});

describe('drain 投影：受控读', () => {
  test('固定读失权 → 恢复后重读一次成功', async () => {
    const calls: string[] = [];
    let attempts = 0;
    const read = async () => {
      attempts++;
      if (attempts === 1) throw new Error('Method not allowed');
      return [['held']];
    };
    const rows = await readDrainProjection(read, { readRecovery: recovery(calls) });
    expect(rows).toEqual([['held']]);
    expect(attempts).toBe(2);
    expect(calls).toEqual(['reconnect']);
  });

  test('固定读的非会话错误原样抛出，不重读', async () => {
    const calls: string[] = [];
    const denial = new Error('Permission denied');
    let attempts = 0;
    const read = async () => { attempts++; throw denial; };
    let thrown: unknown;
    try { await readDrainProjection(read, { readRecovery: recovery(calls) }); } catch (error) { thrown = error; }
    expect(thrown).toBe(denial);
    expect(attempts).toBe(1);
    expect(calls).toEqual([]);
  });
});
