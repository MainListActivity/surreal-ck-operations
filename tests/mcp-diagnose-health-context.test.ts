import { describe, expect, test } from 'bun:test';
import { assertMcpHealthSummary, OpsBroker } from '../src/ops/broker.ts';
import { FakeCompany, FakeWorld } from './support/ops-world.ts';

describe('assertMcpHealthSummary', () => {
  test('接受 JSON 健康正文；拒绝 HTML SPA', () => {
    expect(() => assertMcpHealthSummary({
      url: 'https://h.test/health', reachable: true, status: 200, ok: true, ms: 12,
      body: { ok: true, uptime: 9 },
    }, 'sck_company')).not.toThrow();

    expect(() => assertMcpHealthSummary({
      url: 'https://company.maplayer.top/health', reachable: true, status: 200, ok: true, ms: 12,
      body: '<!doctype html><html><title>老板端</title></html>',
    }, 'sck_company')).toThrow(/HTML/);
  });
});

describe('diagnoseHealthContext / mcpBoundCall health', () => {
  test('仅有 url、无 healthUrl → not_configured（禁止 SPA 回退）', async () => {
    const world = new FakeWorld();
    const company = new FakeCompany();
    // 模拟生产 sck_company：有 url、无 broker、无 healthUrl
    company.env('sck_company', 'production', null, { url: 'https://company.maplayer.top' });
    const broker = new OpsBroker({
      core: company.core, projects: company.projects as never, secretKey: () => Buffer.alloc(32),
      controlEnv: () => ({}), fetch: world.fetch, now: world.now,
    });
    await expect(broker.mcpBoundCall({
      project: 'sck_company', role: 'engineering', subject: 'mcp-grant:g_test',
      tool: 'ops_health', args: {},
    })).rejects.toMatchObject({ code: 'not_configured' });
    expect(world.requests).toHaveLength(0);
  });

  test('显式 healthUrl 指向 JSON → 返回脱敏健康摘要', async () => {
    const world = new FakeWorld();
    const company = new FakeCompany();
    company.env('sck_company', 'production', null, {
      url: 'https://company.maplayer.top',
      healthUrl: 'https://health.test/hz',
    });
    const fetchFn = async (input: RequestInfo | URL) => {
      const url = String(input);
      world.requests.push({ method: 'GET', url });
      if (url === 'https://health.test/hz') {
        return new Response(JSON.stringify({ ok: true, service: 'native-runner', uptime: 42 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const broker = new OpsBroker({
      core: company.core, projects: company.projects as never, secretKey: () => Buffer.alloc(32),
      controlEnv: () => ({}), fetch: fetchFn as typeof world.fetch, now: world.now,
    });
    const result = await broker.mcpBoundCall({
      project: 'sck_company', role: 'qa', subject: 'mcp-grant:g_ok',
      tool: 'ops_health', args: {},
    }) as { env: string; summary: Record<string, unknown>; status: string };
    expect(result.status).toBe('ok');
    expect(result.env).toBe('production');
    expect(result.summary).toMatchObject({ reachable: true, status: 200, ok: true });
    expect(result.summary.body).toEqual({ ok: true, service: 'native-runner', uptime: 42 });
    expect(JSON.stringify(result)).not.toContain('<!doctype');
    expect(world.requests.some(r => r.url === 'https://health.test/hz')).toBe(true);
  });

  test('healthUrl 若打到 HTML → not_configured，不把 SPA 当健康数据', async () => {
    const world = new FakeWorld();
    const company = new FakeCompany();
    company.env('sck_company', 'production', null, {
      healthUrl: 'https://company.maplayer.top/health',
    });
    const fetchFn = async () => new Response('<!doctype html><html lang="zh-CN">老板端</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    });
    const broker = new OpsBroker({
      core: company.core, projects: company.projects as never, secretKey: () => Buffer.alloc(32),
      controlEnv: () => ({}), fetch: fetchFn as typeof world.fetch, now: world.now,
    });
    await expect(broker.mcpBoundCall({
      project: 'sck_company', role: 'engineering', subject: 'mcp-grant:g_spa',
      tool: 'ops_health', args: {},
    })).rejects.toMatchObject({ code: 'not_configured' });
  });
});

// 认领时序修前/修后对比见 tests/ops-job-drain-scheduler.test.ts
// （长临界区卡住时独立 interval/LIVE 仍 < JOB_WAIT_MS 认领；禁止仅 await drain() 冒充）。
