/**
 * v0.13.152 verify_auth_ticket 纯函数：参数校验、合成前缀、审计剥离。
 */
import { describe, expect, test } from 'bun:test';
import {
  SYNTHETIC_ALIAS_PREFIX,
  issueVerifyAuthTicket,
  verifyAuthTicketAuditSafe,
  type VerifyAuthTicketRunner,
} from '../src/mcp-verify-auth-ticket.ts';
import { CompanyError } from '../src/core-errors.ts';
import { RecordId, type Surreal } from 'surrealdb';

const CTX = {
  subject: 'sub-1',
  enabled: true,
  projects: ['ops'] as const,
  roles: ['engineering'] as const,
};

function dbWith(projects: Record<string, unknown> | null) {
  const record = new RecordId('company_meta', 'mcp_verify_auth');
  return {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      if (sql.includes('SELECT * FROM $record') && String(vars.record) === String(record)) {
        return [projects ? [{ projects }] : []];
      }
      return [[]];
    },
  } as unknown as Surreal;
}

const runnerOk: VerifyAuthTicketRunner = {
  async issue() {
    return {
      env: 'production',
      username: 'mcp-synth-verify@synth.test',
      expiresAt: '2030-01-01T01:00:00.000Z',
      ticket: 'ticket-plain-secret',
      accountResult: 'exists',
    };
  },
};

describe('mcp-verify-auth-ticket 纯函数', () => {
  test('SYNTHETIC_ALIAS_PREFIX 为 MCP_SYNTH_', () => {
    expect(SYNTHETIC_ALIAS_PREFIX).toBe('MCP_SYNTH_');
  });

  test('verifyAuthTicketAuditSafe 剥除 ticket/token/password/secret', () => {
    const safe = verifyAuthTicketAuditSafe({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      ticket: 'ticket-plain-secret',
      token: 'tok',
      password: 'pw',
      secret: 's',
      session: 'sess',
      refreshToken: 'rt',
      username: 'mcp-synth-verify@synth.test',
    }) as Record<string, unknown>;
    expect(safe.ticket).toBeUndefined();
    expect(safe.token).toBeUndefined();
    expect(safe.password).toBeUndefined();
    expect(safe.secret).toBeUndefined();
    expect(safe.session).toBeUndefined();
    expect(safe.refreshToken).toBeUndefined();
    expect(safe.project).toBe('ops');
    expect(safe.alias).toBe('MCP_SYNTH_VERIFY');
    expect(safe.username).toBe('mcp-synth-verify@synth.test');
  });

  test('自报 email/password/username/alias 拒绝；跨项目 forbidden；缺配置 not_configured', async () => {
    const db = dbWith({ ops: { alias: 'MCP_SYNTH_VERIFY' } });
    for (const banned of [
      { email: 'a@b.com' },
      { password: 'x' },
      { username: 'u' },
      { alias: 'MCP_SYNTH_OTHER' },
    ]) {
      await expect(issueVerifyAuthTicket(db, { project: 'ops', ...banned }, CTX, { runner: runnerOk }))
        .rejects.toMatchObject({ code: 'invalid' });
    }

    await expect(issueVerifyAuthTicket(db, { project: 'other' }, CTX, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'forbidden' });

    await expect(issueVerifyAuthTicket(dbWith(null), { project: 'ops' }, CTX, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'not_configured' });

    await expect(issueVerifyAuthTicket(db, { project: 'ops' }, CTX, {}))
      .rejects.toMatchObject({ code: 'not_configured' });
  });

  test('非 MCP_SYNTH_ 映射被配置读取跳过 → not_configured；合法映射签发成功', async () => {
    await expect(issueVerifyAuthTicket(
      dbWith({ ops: { alias: 'REAL_CUSTOMER' } }),
      { project: 'ops' },
      CTX,
      { runner: runnerOk },
    )).rejects.toMatchObject({ code: 'not_configured' });

    const issued = await issueVerifyAuthTicket(
      dbWith({ ops: { alias: 'MCP_SYNTH_VERIFY' } }),
      { project: 'ops' },
      CTX,
      { runner: runnerOk },
    );
    expect(issued.ticket).toBe('ticket-plain-secret');
    expect(issued.alias).toBe('MCP_SYNTH_VERIFY');
    expect(issued.kind).toBe('customer');
  });

  test('停用主体 / 无岗位 → forbidden', async () => {
    const db = dbWith({ ops: { alias: 'MCP_SYNTH_VERIFY' } });
    await expect(issueVerifyAuthTicket(db, { project: 'ops' }, { ...CTX, enabled: false }, { runner: runnerOk }))
      .rejects.toBeInstanceOf(CompanyError);
    await expect(issueVerifyAuthTicket(db, { project: 'ops' }, { ...CTX, roles: [] }, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'forbidden' });
  });
});
