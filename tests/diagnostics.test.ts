import { expect, spyOn, test } from 'bun:test';
import { RecordId } from 'surrealdb';
import { SurrealCompanyCore } from '../src/core.ts';
import { CompanyDatabase } from '../src/database.ts';
import { DispatchTimings } from '../src/diagnostics.ts';

test('real authentication path preserves concurrent results, revocation and errors without logging secrets', async () => {
  const credential = 'sck_synthetic-private-credential';
  const failure = new Error('synthetic-private-query-error');
  const output: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((line: string) => { output.push(line); });
  let mode: 'pending' | 'revoked' | 'failure' = 'pending';
  const pending: Array<(value: unknown[][]) => void> = [];
  const database = { db: { query: () => {
    if (mode === 'failure') return Promise.reject(failure);
    if (mode === 'revoked') return Promise.resolve([[{ revoked: true }]]);
    return new Promise<unknown[][]>(resolve => { pending.push(resolve); });
  } } } as unknown as CompanyDatabase;
  const core = new SurrealCompanyCore(database);
  try {
    const a = core.authenticate(credential), b = core.authenticate(credential);
    const row = { id: new RecordId('employee', 'fixture'), role: 'qa', capabilities: ['execute'] };
    for (const resolve of pending) resolve([[row]]);
    expect(await a).toMatchObject({ employeeId: 'fixture', role: 'qa' });
    expect(await b).toMatchObject({ employeeId: 'fixture', role: 'qa' });
    expect(output.some(line => line.includes('concurrentAtStart=2'))).toBe(true);
    mode = 'failure'; await expect(core.authenticate(credential)).rejects.toBe(failure);
    expect(output.at(-1)).toContain('queryOk=false');
    mode = 'revoked'; await expect(core.authenticate(credential)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(output.at(-1)).toContain('concurrentAtStart=1');
    expect(output.join('\n')).not.toContain(credential);
    expect(output.join('\n')).not.toContain(failure.message);
    expect(output.join('\n')).not.toContain('SELECT');
  } finally { log.mockRestore(); }
});

test('dispatch diagnostics attribute a slow stage and propagate its original failure without error content', async () => {
  let clock = 0;
  const timing = new DispatchTimings(() => clock);
  await timing.measure('quota', async () => { clock += 12; });
  const failure = new Error('private-provider-response');
  await expect(timing.measure('tick', async () => { clock += 20000; throw failure; })).rejects.toBe(failure);
  expect(timing.summary()).toEqual({ totalMs: 20012, stagesMs: { quota: 12, tick: 20000 }, ok: false, failedStage: 'tick' });
  expect(JSON.stringify(timing.summary())).not.toContain(failure.message);
});

import { SweepCursor } from '../src/dispatcher/worktree-registry.ts';
import { scopedTick, tickStep, inTick } from '../src/runner/tick-scope.ts';
import { dispatchCategory, dispatchCause } from '../src/runner/health-alert.ts';

test('routine sweep rotates repositories and tree ids with fresh rows, never exceeding four', () => {
  let now = 0;
  const cursor = new SweepCursor(() => now);
  const rows = [...'gcabdef'].map(id => ({ id: new RecordId('worktree', id) }));
  const names = (repo: string) => [...cursor.batch(repo, rows, now)].map(row => row.id.id).join('');
  expect(cursor.nextRepo(['b', 'a'])).toBe('a');
  expect(names('a')).toBe('abcd');
  expect(cursor.nextRepo(['a', 'b'])).toBe('b');
  expect(names('b')).toBe('abcd');
  expect(cursor.nextRepo(['b', 'a'])).toBe('a');
  const batch = cursor.batch('a', rows, 0);
  expect(batch.next().value?.id.id).toBe('e');
  now += 20_000;
  expect(batch.next().done).toBe(true);
  expect(names('a')).toBe('fgab');
});

test('scoped timings aggregate without leaking SQL, propagate unknown writes, never replay', async () => {
  let calls = 0, receipt: unknown;
  const err = new Error('secret-unknown-commit');
  await expect(scopedTick(async () => {
    expect(inTick()).toBe(true);
    await tickStep('queue', async () => 'secret');
    await tickStep('finish', async () => { calls++; throw err; });
  }, steps => { receipt = steps; })).rejects.toBe(err);
  expect(calls).toBe(1);
  expect(inTick()).toBe(false);
  expect(receipt).toMatchObject({ queue: { count: 1, failed: 0 }, finish: { count: 1, failed: 1 } });
  expect(JSON.stringify(receipt)).not.toContain('secret');
});

test('heartbeat connection failures map to fixed causes only', () => {
  for (const message of ['You must be connected to a SurrealDB instance before performing this operation',
    'The call has been terminated because the connection was closed']) {
    expect(dispatchCategory(new Error(message))).toBe('transport');
  }
  expect(dispatchCategory(Object.assign(new Error('x'), {name:'ConnectionUnavailableError'}))).toBe('transport');
  expect(dispatchCause(Object.assign(new Error('secret'), {name:'secret'}))).toBe('other');
});

test('tick only: SDK abort stops waiting on a silent socket without a second send', async () => {
  const database = new CompanyDatabase({ url: '', rootUser: '', rootPassword: '', namespace: '', database: '' });
  let sent = 0;
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new DOMException('deadline', 'TimeoutError')), 5);
    return ctrl.signal;
  });
  try {
    Object.assign(database, { session: {
      query: async () => ['unscoped'],
      withSignal: (signal: AbortSignal) => ({
        query: () => new Promise((_, reject) => {
          sent++;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      }),
    } });
    await expect(scopedTick(async () => await database.db.query('RETURN true'), () => {}))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(sent).toBe(1);
    expect(await database.db.query('RETURN true')).toEqual(['unscoped']);
  } finally { timeout.mockRestore(); }
});

test('a failed probe of an already replaced session must not close its successor', async () => {
  const db = new CompanyDatabase({ url: '', rootUser: '', rootPassword: '', namespace: '', database: '' });
  let closed = 0;
  Object.assign(db, { session: { query: async () => {
    Object.assign(db, { session: { close: async () => { closed++; } } });
    throw new Error('stale probe');
  } } });
  try { await db.ensureConnected(); expect(closed).toBe(0); }
  finally { await db.close(); }
});

import { PeriodicSweep } from '../src/runner/tick-scope.ts';
test('native routine sweep never blocks foreground; overlaps collapse and shutdown joins the original job', async () => {
  let release!: () => void, calls = 0, drained = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sweep = new PeriodicSweep();
  const job = async () => { calls++; await gate; };
  sweep.start(job); sweep.start(job);
  const shutdown = sweep.drain().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(calls).toBe(1);
  release();
  await shutdown;
  expect(drained).toBe(true);
  sweep.start(job);
  await sweep.drain();
  expect(calls).toBe(2);
});
