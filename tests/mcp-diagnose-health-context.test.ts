import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import { OpsJobRunner, type OpsJobDeps, type OpsJobState } from '../src/cloud/ops-jobs.ts';
import { MCP_CLOUD_DIAGNOSE_JOB } from '../src/mcp-bound-jobs.ts';
import { assertMcpHealthSummary, OpsBroker } from '../src/ops/broker.ts';
import { JOB_WAIT_MS } from '../owner-end/src/jobs.ts';
import { OPS_JOB_DRAIN_MS } from '../src/runner/dispatch.ts';
import { FakeCompany, FakeWorld, brokerConfig } from './support/ops-world.ts';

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

describe('mcp.cloud_diagnose.run 认领时序（隔离通路）', () => {
  type Row = {
    id: RecordId;
    command: string;
    input?: unknown;
    actor?: unknown;
    task?: unknown;
    state: OpsJobState;
    runner?: string;
    result?: unknown;
    error?: unknown;
    created_at?: unknown;
    started_at?: unknown;
    finished_at?: unknown;
  };

  test('独立 drain：合成作业提交→认领(<25s)→执行→完成，回执为 JSON 健康数据', async () => {
    const correlationId = `diag-e2e-${Date.now().toString(36)}`;
    const timeline: Array<{ at: number; phase: string; detail?: string }> = [];
    const t0 = Date.now();
    const mark = (phase: string, detail?: string) => timeline.push({ at: Date.now() - t0, phase, detail });

    const world = new FakeWorld();
    const company = new FakeCompany();
    company.env('sck_company', 'production', null, { healthUrl: 'https://health.test/runner' });
    const fetchFn = async (input: RequestInfo | URL) => {
      if (String(input) === 'https://health.test/runner') {
        return new Response(JSON.stringify({ ok: true, correlationId, uptime: 7 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('no', { status: 404 });
    };
    const broker = new OpsBroker({
      core: company.core, projects: company.projects as never, secretKey: () => Buffer.alloc(32),
      controlEnv: () => ({}), fetch: fetchFn as typeof world.fetch, now: world.now,
    });

    const input = {
      subject: 'mcp-grant:g_e2e',
      projects: ['sck_company'],
      roles: ['engineering'],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      project: 'sck_company',
      action: 'health',
      opsTool: 'ops_health',
      args: {},
      correlationId,
    };
    const rows: Row[] = [{
      id: new RecordId('ops_job', correlationId),
      command: MCP_CLOUD_DIAGNOSE_JOB,
      input: JSON.stringify(input),
      actor: `mcp:${input.subject}`,
      state: 'queued',
      created_at: new Date().toISOString(),
    }];
    mark('submitted', correlationId);

    const db = {
      async query(sql: string, vars: Record<string, unknown> = {}) {
        if (sql.startsWith('SELECT')) {
          return [rows.filter(row => row.state === 'queued').map(row => ({ ...row }))];
        }
        if (sql.includes("SET state = 'running'")) {
          const row = rows.find(r => String(r.id) === String(vars.job));
          if (row && row.state === 'queued') {
            Object.assign(row, { state: 'running', runner: vars.runner, started_at: new Date().toISOString() });
            mark('claimed', `runner=${vars.runner}`);
            return [[{ ...row }]];
          }
          return [[]];
        }
        if (sql.includes("SET state = 'done'") || sql.includes("SET state = 'error'")) {
          const row = rows.find(r => String(r.id) === String(vars.id));
          if (row && row.state === 'running' && row.runner === vars.runner) {
            if (sql.includes("SET state = 'done'")) {
              Object.assign(row, { state: 'done', result: vars.result, finished_at: new Date().toISOString() });
              mark('completed');
            } else {
              Object.assign(row, { state: 'error', error: vars.error, finished_at: new Date().toISOString() });
              mark('errored', String(vars.error));
            }
            return [[{ ...row }]];
          }
          return [[]];
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    } as unknown as Surreal;

    const deps: OpsJobDeps = {
      db,
      runner: 'native:mac-native',
      runnerOnlyCommands: new Set(),
      opsCall: async () => ({ ok: true }),
      runnerOnly: async () => ({}),
      hostExec: async () => ({}),
      mcpBound: async (job) => {
        mark('executing', job.command);
        // 本用例验证 drain 认领时序 + healthUrl JSON 回执；授权核验由 mcp-bound-exec 单测覆盖。
        return broker.mcpBoundCall({
          project: 'sck_company',
          role: 'engineering',
          subject: 'mcp-grant:g_e2e',
          tool: 'ops_health',
          args: {},
        });
      },
    };

    // 模拟「派工长 tick 进行中」：不跑 tick，只跑独立 drain（0.13.154 修复点）。
    const runner = new OpsJobRunner(deps);
    const drained = await runner.drain();
    mark('drain_returned', `written=${drained}`);

    const row = rows[0]!;
    expect(row.state).toBe('done');
    const claimMs = timeline.find(t => t.phase === 'claimed')!.at;
    expect(claimMs).toBeLessThan(JOB_WAIT_MS);
    expect(claimMs).toBeLessThan(OPS_JOB_DRAIN_MS * 5);
    const result = JSON.parse(String(row.result)) as {
      env: string; summary: { body: Record<string, unknown>; ok: boolean }; status: string;
    };
    expect(result.status).toBe('ok');
    expect(result.summary.ok).toBe(true);
    expect(result.summary.body).toEqual({ ok: true, correlationId, uptime: 7 });
    expect(JSON.stringify(result)).not.toContain('<!doctype');

    // 写出非秘密时间线供证据目录引用（测试副作用：仅当环境变量要求时）。
    if (process.env.SCK_WRITE_DIAG_EVIDENCE) {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const dir = process.env.SCK_WRITE_DIAG_EVIDENCE;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/post-fix-timeline.json`, JSON.stringify({
        correlationId,
        command: MCP_CLOUD_DIAGNOSE_JOB,
        claimMs,
        jobWaitMs: JOB_WAIT_MS,
        drainIntervalMs: OPS_JOB_DRAIN_MS,
        timeline,
        resultSummary: result.summary,
        isError: false,
      }, null, 2));
    }
  });
});
