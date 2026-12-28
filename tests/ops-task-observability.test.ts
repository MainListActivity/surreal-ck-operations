/**
 * v0.13.157（AC-M1）company_ops 的 ops_magpie_requests / ops_runner_health：
 * 受信 task→session 映射、有界窗口/分页、缺失/失败 unknown、跨任务隔离、零明文。
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpsBroker } from '../src/ops/broker.ts';
import { sessionKey } from '../src/model-routing/magpie-contract.ts';
import { FakeCompany, FakeWorld, brokerConfig } from './support/ops-world.ts';

const NOW = Date.parse('2026-12-27T04:00:00Z');
const EMPLOYEE_KEY = 'SECRET-EMPLOYEE-KEY-do-not-echo';

function homeWithKey(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sck-ops-observability-'));
  mkdirSync(join(dir, 'private'), { recursive: true });
  writeFileSync(join(dir, 'private', 'magpie-remote.key'), EMPLOYEE_KEY);
  return dir;
}

function rig(options: { home?: string; rows?: Array<Record<string, unknown>>; status?: number; onUrl?: (url: URL) => void } = {}) {
  const world = new FakeWorld();
  const company = new FakeCompany();
  company.env('demo', 'production', brokerConfig(), { healthUrl: 'https://app.test/health' });
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    options.onUrl?.(url);
    if (options.status && options.status >= 400) return new Response('unavailable', { status: options.status });
    return Response.json({ total: options.rows?.length ?? 0, rows: options.rows ?? [] });
  }) as unknown as typeof fetch;
  const broker = new OpsBroker({
    core: company.core, projects: company.projects as never, secretKey: () => Buffer.alloc(32),
    fetch: fetchImpl as never, now: () => NOW, serviceHome: options.home ?? '/nonexistent-home',
  });
  return { company, broker };
}

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as Error & { code: string; details?: Record<string, unknown> }; }
  throw new Error('expected failure');
};

test('ops_magpie_requests uses trusted task+employee session, bounded window and strips sensitive fields', async () => {
  const home = homeWithKey(); cleanup.push(home);
  const session = sessionKey('task-1', 'qa-1');
  const urls: URL[] = [];
  const rows = [
    { session, t: '2026-12-27T03:50:00Z', model: 'deepseek', provider: 'sn', in: 100, out: 20, cache_read: 5, cache_write: 6,
      status: 200, priced: true, cost: 0.02, handed_on: '2026-12-27T03:50:01Z', prompt: 'SECRET-PROMPT', authorization: 'Bearer SECRET-AUTH' },
    { session, t: '2026-12-27T03:40:00Z', model: 'deepseek', provider: 'sn', in: 50, out: 10, cache_read: 0, cache_write: 0,
      status: 529, priced: false, cost: 0, handed_on: '2026-12-27T03:40:01Z', prompt: 'SECRET-PROMPT-2' },
    { session, t: '2026-12-27T03:30:00Z', model: 'deepseek', provider: 'sn', in: 1, out: 1, status: 200, priced: true, cost: 0.5 },
    { session: 'sck-other-session', t: '2026-12-27T03:59:00Z', model: 'other', provider: 'x', in: 999, out: 999, status: 200, priced: true, cost: 9 },
  ];
  const { company, broker } = rig({ home, rows, onUrl: url => urls.push(url) });
  const cred = company.lease('qa-1', 'qa', 'task-1');
  const out = await broker.call(cred, 'task-1', 'ops_magpie_requests', { window: '24h', limit: 2, offset: 0 }) as Record<string, any>;
  expect(urls).toHaveLength(1);
  expect(urls[0]!.searchParams.get('q')).toBe(session);
  expect(urls[0]!.searchParams.get('period')).toBe('30d');
  expect(out).toMatchObject({ state: 'truncated', source: 'magpie-requests', window: { period: '24h' } });
  expect(out.pagination).toEqual({ offset: 0, limit: 2, matched: 3, returned: 2 });
  expect(out.rows.map((r: any) => r.input)).toEqual([100, 50]);
  expect(out.totals).toMatchObject({ requests: 3, failed: 1, unpriced: 1 });
  const serialized = JSON.stringify(out);
  expect(serialized).not.toContain(EMPLOYEE_KEY);
  expect(serialized).not.toContain(session);
  expect(serialized).not.toContain('SECRET-PROMPT');
  expect(serialized).not.toContain('SECRET-AUTH');
  expect(serialized).not.toContain('other-session');
});

test('ops_magpie_requests refuses caller-supplied session/task/url and invalid bounds', async () => {
  const home = homeWithKey(); cleanup.push(home);
  const { company, broker } = rig({ home, rows: [] });
  const cred = company.lease('qa-1', 'qa', 'task-1');
  for (const args of [
    { session: 'sck-other' }, { url: 'https://evil.test' }, { taskId: 'task-2' }, { employee: 'eng-x' },
    { limit: 21 }, { limit: 0 }, { offset: 501 }, { window: '365d' },
  ]) {
    const error = await failure(broker.call(cred, 'task-1', 'ops_magpie_requests', args));
    expect(error.code).toBe('invalid');
  }
});

test('ops_magpie_requests isolates tasks and treats unavailable source as unknown, not zero', async () => {
  const home = homeWithKey(); cleanup.push(home);
  const queried: string[] = [];
  const rows = [
    { session: sessionKey('task-1', 'qa-1'), t: '2026-12-27T03:50:00Z', status: 200, in: 1, out: 1, priced: true, cost: 0.01 },
    { session: sessionKey('task-2', 'qa-2'), t: '2026-12-27T03:51:00Z', status: 200, in: 2, out: 2, priced: true, cost: 0.02 },
  ];
  const { company, broker } = rig({ home, rows, onUrl: url => queried.push(url.searchParams.get('q') ?? '') });
  const cred1 = company.lease('qa-1', 'qa', 'task-1');
  const cred2 = company.lease('qa-2', 'qa', 'task-2');
  const first = await broker.call(cred1, 'task-1', 'ops_magpie_requests', {}) as Record<string, any>;
  const second = await broker.call(cred2, 'task-2', 'ops_magpie_requests', {}) as Record<string, any>;
  expect(queried).toEqual([sessionKey('task-1', 'qa-1'), sessionKey('task-2', 'qa-2')]);
  expect(first.rows.map((r: any) => r.input)).toEqual([1]);
  expect(second.rows.map((r: any) => r.input)).toEqual([2]);

  const failing = rig({ home, status: 500 });
  const failed = await failing.broker.call(failing.company.lease('qa-1', 'qa', 'task-1'), 'task-1', 'ops_magpie_requests', {}) as Record<string, any>;
  expect(failed.state).toBe('unknown');
  expect(failed.totals).toMatchObject({ failed: null, unpriced: null, pricedCostUsd: null });
  expect(failed.rows).toEqual([]);
});

test('ops_magpie_requests without key config is not_configured and leaks no key material', async () => {
  const { company, broker } = rig({ home: '/nonexistent-home-no-key' });
  const error = await failure(broker.call(company.lease('qa-1', 'qa', 'task-1'), 'task-1', 'ops_magpie_requests', {}));
  expect(error.code).toBe('not_configured');
  expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('magpie-remote.key');
});

test('ops_runner_health returns trusted local snapshot, rejects extra args and reports unknown before observation', async () => {
  const home = homeWithKey(); cleanup.push(home);
  const { company, broker } = rig({ home });
  const cred = company.lease('qa-1', 'qa', 'task-1');
  const { resetRunnerHealthStateForTests, startRunnerHealthObservation, noteRunnerDrainState } = await import('../src/runner/health-state.ts');
  resetRunnerHealthStateForTests();
  const unknown = await broker.call(cred, 'task-1', 'ops_runner_health', { windowMinutes: 30 }) as Record<string, any>;
  expect(unknown).toMatchObject({ state: 'unknown', source: 'runner-local', version: null, sha: null, drain: null });
  expect(unknown.scopeRejected).toEqual({ state: 'unknown', windowMinutes: 30, count: null, firstAt: null, lastAt: null, observedFrom: null });
  startRunnerHealthObservation(NOW - 10 * 60_000);
  noteRunnerDrainState({ drain: false, reason: 'none' }, NOW - 1000);
  const known = await broker.call(cred, 'task-1', 'ops_runner_health', { windowMinutes: 30 }) as Record<string, any>;
  expect(known.drain).toEqual({ active: false, reason: 'none', at: new Date(NOW - 1000).toISOString() });
  expect(known.scopeRejected).toMatchObject({ state: 'ok', windowMinutes: 30, count: 0 });
  for (const args of [{ node: 'other-node' }, { windowMinutes: 4 }, { windowMinutes: 121 }, { url: 'https://x' }]) {
    expect((await failure(broker.call(cred, 'task-1', 'ops_runner_health', args))).code).toBe('invalid');
  }
  resetRunnerHealthStateForTests();
});
