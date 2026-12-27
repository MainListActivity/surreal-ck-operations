import { describe, expect, test } from 'bun:test';
import type { Surreal } from 'surrealdb';
import { createMcpJobRunners } from '../src/mcp-job-runners.ts';
import { installMcpRunners, mcpRunnersOf } from '../src/mcp-runner-host.ts';

describe('mcp-job-runners / host', () => {
  test('installMcpRunners 登记后可被 mcpRunnersOf 读出；未登记为空', () => {
    installMcpRunners({});
    expect(mcpRunnersOf().verifyAuthTicket).toBeUndefined();
    expect(mcpRunnersOf().cloudDiagnose).toBeUndefined();

    const runners = createMcpJobRunners({
      db: async () => {
        throw new Error('db should not be touched in this test');
      },
    });
    installMcpRunners(runners);
    expect(mcpRunnersOf().verifyAuthTicket).toBe(runners.verifyAuthTicket);
    expect(mcpRunnersOf().cloudDiagnose).toBe(runners.cloudDiagnose);
    installMcpRunners({}); // 复位，避免污染其它用例
  });

  test('createMcpJobRunners：执行端超时 → temporarily_unavailable', async () => {
    const jobs = new Map<string, { state: string; result?: unknown; error?: unknown }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    const db = {
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          jobs.set(idOf(vars), { state: 'queued' });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          return [[row ? { ...row, id: key, command: 'mcp.verify_auth.issue' } : undefined].filter(Boolean)];
        }
        if (sql.includes('SET result')) return [[]];
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 50,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    await expect(runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    })).rejects.toMatchObject({ code: 'temporarily_unavailable' });
  });
});
