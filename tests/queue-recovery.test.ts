import { expect, spyOn, test } from 'bun:test';
import { CallTerminatedError, ConnectionUnavailableError, RecordId } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { Workforce } from '../src/workforce.ts';
import { scopedTick } from '../src/runner/tick-scope.ts';
import { DOT_TYPE } from '../src/dot-lane.ts';

const tick = <T>(run: () => Promise<T>) => scopedTick(run, () => {});
function fixture(results: unknown[], proof = true) {
  const db = new CompanyDatabase({
    url: 'ws://example.invalid', namespace: 'test', database: 'queue', rootUser: '', rootPassword: '',
    cloud: { idpIssuer: 'https://example.invalid', runnerClientId: 'test', runnerClientSecretFile: 'not-read' },
  });
  const calls: string[] = [];
  const socket = (generation: string) => ({
    withSignal(signal: AbortSignal) {
      expect(signal.aborted).toBe(false);
      return this;
    },
    query(sql: string) {
      if (sql.includes('session::ns()')) {
        calls.push('probe:' + generation);
        return { retry: () => ({ signal: async () => [proof] }) };
      }
      calls.push((sql.startsWith('SELECT id, title') ? 'read:' : sql.includes('FROM route:') ? 'route:' : 'other:') + generation);
      const result = results.shift();
      return result instanceof Error ? Promise.reject(result) : Promise.resolve([result]);
    },
  });
  const install = () => Object.assign(db, { session: socket('new') });
  Object.assign(db, { session: socket('old'), rebuildNow: async () => { calls.push('connect'); install(); } });
  const wf = new Workforce(db, undefined, { id: 'native:test' });
  return { calls, db, install, read: () => wf.tasks() };
}

test('queue reconnects once, proves scope before SELECT and reuses the new connection for the same pass', async () => {
  const f = fixture([new CallTerminatedError(), [], [], new ConnectionUnavailableError()]);
  await tick(async () => {
    expect(await f.read()).toEqual([]);
    expect(await f.read()).toEqual([]);
    await expect(f.read()).rejects.toBeInstanceOf(ConnectionUnavailableError);
  });
  expect(f.calls).toEqual(['read:old', 'connect', 'probe:new', 'read:new', 'read:new', 'read:new']);
});

test('timeout shares the reconnect already completed by the SDK disconnect handler', async () => {
  const f = fixture([new DOMException('timed out', 'TimeoutError'), []]);
  await tick(async () => {
    const inFlight = f.read();
    f.install();
    expect(await inFlight).toEqual([]);
  });
  expect(f.calls).toEqual(['read:old', 'probe:new', 'read:new']);
});

test('no retry on permission/schema/conflict or caller cancellation, nor outside the runner pass', async () => {
  for (const e of [new Error('permission denied: connection'), new Error('type mismatch: timeout'),
    new Error('transaction conflict'), new DOMException('cancelled', 'AbortError')]) {
    const f = fixture([e]);
    await expect(tick(f.read)).rejects.toBe(e);
    expect(f.calls).toEqual(['read:old']);
  }
  const f = fixture([new CallTerminatedError()]);
  await expect(f.read()).rejects.toBeInstanceOf(CallTerminatedError);
  expect(f.calls).toEqual(['read:old']);
});

test('wrong scope or second disconnect fails closed', async () => {
  for (const valid of [true, false]) {
    const f = fixture([new ConnectionUnavailableError(), new CallTerminatedError()], valid);
    await expect(tick(f.read)).rejects.toThrow(valid ? /connection was closed/ : /scope mismatch/);
    expect(f.calls).toEqual(['read:old', 'connect', 'probe:new', ...(valid ? ['read:new'] : [])]);
  }
});

test('route read failure stays closed, and neither it nor a write gets replayed', async () => {
  const f = fixture([[{ id: new RecordId('task', 'fake'), type: DOT_TYPE }], new CallTerminatedError(), new CallTerminatedError()]);
  await tick(async () => {
    expect((await f.read())[0].dotRouteOpen).toBe(false);
    await expect(f.db.db.query('UPDATE dummy SET a=true;')).rejects.toBeInstanceOf(CallTerminatedError);
  });
  expect(f.calls).toEqual(['read:old', 'route:old', 'other:old']);
});

test('late pass preserves the initial error and reserves the remaining budget for persistence', async () => {
  const error = new CallTerminatedError();
  const f = fixture([error]);
  await tick(async () => {
    const later = performance.now() + 120_000;
    const clock = spyOn(performance, 'now').mockReturnValue(later);
    try { await expect(f.read()).rejects.toBe(error); }
    finally { clock.mockRestore(); }
  });
  expect(f.calls).toEqual(['read:old']);
});

test('separate passes observing the same broken socket join one in-flight reconnect', async () => {
  const f = fixture([new CallTerminatedError(), new ConnectionUnavailableError(), [], []]);
  let opened = 0;
  Object.assign(f.db, { rebuildNow: async () => { opened++; await Promise.resolve(); f.install(); } });
  expect(await Promise.all([tick(f.read), tick(f.read)])).toEqual([[], []]);
  expect(opened).toBe(1);
  expect(f.calls.filter(c => c === 'read:new')).toHaveLength(2);
});
