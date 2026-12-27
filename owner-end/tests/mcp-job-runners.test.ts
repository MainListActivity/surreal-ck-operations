import { describe, expect, test } from 'bun:test';
import type { Surreal } from 'surrealdb';
import { sealMcpTicket } from '../../src/mcp-ticket-seal.ts';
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
    const jobs = new Map<string, { state: string; result?: unknown; error?: unknown; command?: string }>();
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

  test('createMcpJobRunners：密封回执可打开且 scrub 后作业无明文', async () => {
    const jobs = new Map<string, { state: string; result?: unknown; error?: unknown; input?: string }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    let scrubbed: unknown;
    const db = {
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          const id = idOf(vars);
          const content = vars?.content as { input?: string };
          const input = JSON.parse(String(content?.input ?? '{}')) as { deliverySeal: Parameters<typeof sealMcpTicket>[1] };
          const sealedTicket = sealMcpTicket('synth-ticket-body', input.deliverySeal);
          jobs.set(id, {
            state: 'done',
            input: content?.input,
            result: JSON.stringify({
              username: 'mcp_synth_verify',
              expiresAt: '2099-01-01T00:00:00.000Z',
              env: 'production',
              sealedTicket,
            }),
          });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          if (!row) return [[]];
          return [[{
            id: key,
            command: 'mcp.verify_auth.issue',
            state: row.state,
            result: row.result,
          }]];
        }
        if (sql.includes('SET result')) {
          scrubbed = vars?.result;
          return [[]];
        }
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 2_000,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    const issued = await runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    });
    expect(issued.ticket).toBe('synth-ticket-body');
    expect(issued.username).toBe('mcp_synth_verify');
    expect(String(scrubbed)).not.toContain('synth-ticket-body');
    expect(String(scrubbed)).not.toContain('sealedTicket');
  });

  test('createMcpJobRunners：执行端若回落明文 ticket → forbidden', async () => {
    const jobs = new Map<string, { state: string; result?: unknown }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    const db = {
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          const id = idOf(vars);
          jobs.set(id, {
            state: 'done',
            result: JSON.stringify({
              ticket: 'plaintext-leak',
              username: 'u',
              expiresAt: '2099-01-01T00:00:00.000Z',
            }),
          });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          return [[row ? { ...row, id: key, command: 'mcp.verify_auth.issue' } : undefined].filter(Boolean)];
        }
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 500,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    await expect(runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    })).rejects.toMatchObject({ code: 'forbidden' });
  });
});
