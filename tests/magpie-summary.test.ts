/**
 * v0.13.157（AC-M1）Magpie 逐请求摘要纯函数：有界、脱敏、缺失不报 0、失败与未计价分开。
 */
import { expect, test } from 'bun:test';
import { summarizeMagpieRequests } from '../src/magpie-summary.ts';

const row = (patch: Record<string, unknown> = {}) => ({
  session: 'sck-internal-must-not-leak', t: '2026-12-27T01:00:00Z', model: 'deepseek', provider: 'sn',
  in: 10, out: 2, cache_read: 3, cache_write: 4, status: 200, priced: true, cost: 0.01,
  handed_on: '2026-12-27T01:00:01Z',
  prompt: 'SECRET-PROMPT-TEXT', authorization: 'Bearer SECRET-TOKEN', req: 'group/sck-haiku', ...patch,
});

test('summary keeps only allowed desensitized fields and never echoes prompt/session/auth', () => {
  const summary = summarizeMagpieRequests([row()], { limit: 5, observedAt: '2026-12-27T02:00:00Z' });
  expect(summary.state).toBe('ok');
  expect(summary.rows).toHaveLength(1);
  expect(summary.rows[0]).toEqual({
    at: '2026-12-27T01:00:00.000Z', handedOn: '2026-12-27T01:00:01.000Z', status: 200,
    model: 'deepseek', provider: 'sn', input: 10, output: 2, cacheRead: 3, cacheWrite: 4,
    priced: true, cost: 0.01, failed: false,
  });
  const text = JSON.stringify(summary);
  expect(text).not.toContain('SECRET-PROMPT-TEXT');
  expect(text).not.toContain('SECRET-TOKEN');
  expect(text).not.toContain('sck-internal');
  expect(summary.totals).toMatchObject({ requests: 1, failed: 0, unpriced: 0, pricedCostUsd: 0.01 });
});

test('missing or empty source is unknown, never zero', () => {
  for (const rows of [undefined, []]) {
    const summary = summarizeMagpieRequests(rows as never);
    expect(summary.state).toBe('unknown');
    expect(summary.complete).toBeNull();
    expect(summary.rows).toEqual([]);
    expect(summary.totals).toMatchObject({ failed: null, unpriced: null, input: null, output: null, pricedCostUsd: null });
  }
});

test('failed and unpriced are separate dimensions; unpriced rows have null cost', () => {
  const summary = summarizeMagpieRequests([
    row({ status: 529, priced: true, cost: 0 }),
    row({ status: 200, priced: false, cost: 0 }),
    row({ status: 200, priced: true, cost: 0.25 }),
  ], { limit: 10 });
  expect(summary.totals).toMatchObject({ requests: 3, failed: 1, unpriced: 1, pricedCostUsd: 0.25 });
  const unpriced = summary.rows.find(r => r.priced === false)!;
  expect(unpriced.cost).toBeNull();
  expect(unpriced.failed).toBe(false);
  const failed = summary.rows.find(r => r.status === 529)!;
  expect(failed.failed).toBe(true);
  expect(failed.cost).toBe(0);
});

test('bounded pagination is stable, ordered newest first and reports truncation', () => {
  const rows = [
    row({ t: '2026-12-27T01:00:00Z', in: 1 }),
    row({ t: '2026-12-27T03:00:00Z', in: 3 }),
    row({ t: '2026-12-27T02:00:00Z', in: 2 }),
  ];
  const page1 = summarizeMagpieRequests(rows, { limit: 2, offset: 0 });
  const page2 = summarizeMagpieRequests(rows, { limit: 2, offset: 2 });
  expect(page1.rows.map(r => r.input)).toEqual([3, 2]);
  expect(page1.state).toBe('truncated');
  expect(page1.complete).toBe(false);
  expect(page1.pagination).toEqual({ offset: 0, limit: 2, matched: 3, returned: 2 });
  expect(page2.rows.map(r => r.input)).toEqual([1]);
  expect(page2.state).toBe('ok');
  expect(page2.pagination).toEqual({ offset: 2, limit: 2, matched: 3, returned: 1 });
  expect(page1.window.from).toBe('2026-12-27T01:00:00.000Z');
  expect(page1.window.to).toBe('2026-12-27T03:00:00.000Z');
});

test('unknown fields stay null (no invented zeros) and window period is passed through', () => {
  const summary = summarizeMagpieRequests([{ t: '2026-12-27T01:00:00Z', status: '200' }], { period: '24h' });
  expect(summary.window.period).toBe('24h');
  expect(summary.rows[0]).toMatchObject({ status: null, model: null, provider: null, input: null, priced: null, cost: null, failed: null });
  expect(summary.totals).toMatchObject({ requests: 1, failed: null, unpriced: null, input: null, pricedCostUsd: null });
});
