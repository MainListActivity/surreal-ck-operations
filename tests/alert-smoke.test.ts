import { expect, test } from 'bun:test';
import type { Surreal } from 'surrealdb';
import { parseRunnerAlertSmoke, runRunnerAlertSmoke } from '../src/runner/alert-smoke.ts';

test('runner alert smoke requires one exact action, immutable UTC time and explicit confirmation', () => {
  const stamp = '2026-02-25T04:00:00Z';
  const time = Date.parse(stamp);
  const confirmation = 'company-incident-smoke';
  for (const action of ['open','status','recover']) {
    expect(parseRunnerAlertSmoke([action, stamp, confirmation], time)).toEqual({ action, openedAt: time });
  }
  expect(parseRunnerAlertSmoke(['open', stamp], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation, 'other'], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['alertAll', stamp, confirmation], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', '2026-02-30T04:00:00Z', confirmation], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation], time - 1)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation], time + 86_400_000)).toBeUndefined();
});

const now = Date.parse('2026-02-25T04:00:00Z');

async function exercise(action: 'status' | 'recover' | 'open', errors: string[], reads: unknown[]) {
  const trace: string[] = [];
  const result = await runRunnerAlertSmoke({ action, openedAt: now }, now, () => {
    trace.push('new');
    return {
      async connect() {
        const next = errors.shift();
        if (next) throw new Error(next);
      },
      async close() { trace.push('close'); },
      db: {
        query(sql: string) {
          trace.push(sql.startsWith('BEGIN') ? 'publish' : 'read');
          return { retry(retry: boolean) {
            if (retry) throw new Error('unexpected automatic retry');
            return { async signal() {
              const value = reads.shift();
              if (value instanceof Error) throw value;
              return value;
            } };
          } };
        },
      } as unknown as Surreal,
    };
  }, async ms => { trace.push(String(ms)); });
  return { result, trace };
}

test('smoke retries only transient connects with fresh clients, reads status once', async () => {
  const r = await exercise('status', ['db connect timed out after 15000ms', 'socket closed'],
    [[true, { opened_ms: now }, { incidentType: 'incident', severity: 'warning' }, 0]]);
  expect(r.trace).toEqual(['new', 'close', '500', 'new', 'close', '1000', 'new', 'read', 'close']);
  expect(r.result).toMatchObject({ key: 'runner:dispatch:6becac0a72645f4f:tick:synthetic', emitted: true, incident: true, severity: 'warning', recoveryRecords: 0 });
});

test('smoke stops after three timeouts; never prints input or retries denied config', async () => {
  const r = await exercise('open', Array(4).fill('db connect timed out after 15000ms synthetic-private'), []);
  expect(r.result).toEqual({ reason: 'connect_timeout' });
  expect(r.trace).toEqual(['new', 'close', '500', 'new', 'close', '1000', 'new', 'close']);
  expect(await exercise('open', ['permission denied synthetic-private'], [])).toEqual({
    result: { reason: 'query' }, trace: ['new', 'close'],
  });
});

test('smoke guards produce fixed categories without publishing', async () => {
  for (const first of [[false, null, null, 0], [true, { opened_ms: now - 100 }, null, 0]]) {
    expect(await exercise('open', [], [first])).toEqual({
      result: { reason: 'route_or_exercise_exists' }, trace: ['new', 'read', 'close'],
    });
  }
  expect(await exercise('recover', [], [[true, { opened_ms: now }, null, 0]])).toEqual({
    result: { reason: 'no_routed_exercise' }, trace: ['new', 'read', 'close'],
  });
});

test('smoke does not expose a query error or replay a publish with a lost ACK', async () => {
  const failure = new Error('socket timed out synthetic-private route_or_exercise_exists');
  expect(await exercise('status', [], [failure])).toEqual({
    result: { reason: 'query' }, trace: ['new', 'read', 'close'],
  });
  expect(await exercise('open', [], [[true, null, null, 0], failure])).toEqual({
    result: { reason: 'query' }, trace: ['new', 'read', 'publish', 'close'],
  });
  expect(await exercise('recover', [], [[true, { opened_ms: now }, { incidentType: 'incident' }, 0], null, failure])).toEqual({
    result: { reason: 'query' }, trace: ['new', 'read', 'publish', 'read', 'close'],
  });
});
