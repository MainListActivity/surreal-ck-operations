import { describe, expect, test } from 'bun:test';
import {
  MCP_CLOUD_DIAGNOSE_JOB,
  MCP_VERIFY_AUTH_JOB,
  mcpBoundAuthAlive,
  mcpBoundJobResultAuditSafe,
  parseMcpCloudDiagnoseJobInput,
  parseMcpVerifyAuthJobInput,
} from '../src/mcp-bound-jobs.ts';

describe('mcp-bound-jobs 契约', () => {
  test('verify_auth input：合法收紧；禁止未知键与非合成 alias', () => {
    const ok = parseMcpVerifyAuthJobInput({
      subject: 'mcp-grant:g_abc',
      projects: ['ops', 'ops'],
      roles: ['qa', 'engineering'],
      expiresAt: '2099-01-01T00:00:00.000Z',
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
    });
    expect(ok.projects).toEqual(['ops']);
    expect(ok.alias).toBe('MCP_SYNTH_VERIFY');

    expect(() => parseMcpVerifyAuthJobInput({
      subject: 'mcp-grant:g_abc', projects: ['ops'], roles: ['qa'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'ops', alias: 'REAL_USER',
    })).toThrow(/MCP_SYNTH_/);

    expect(() => parseMcpVerifyAuthJobInput({
      subject: 'mcp-grant:g_abc', projects: ['ops'], roles: ['qa'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'other', alias: 'MCP_SYNTH_VERIFY',
    })).toThrow(/授权范围/);

    expect(() => parseMcpVerifyAuthJobInput({
      subject: 'mcp-grant:g_abc', projects: ['ops'], roles: ['qa'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'ops', alias: 'MCP_SYNTH_VERIFY',
      host: '1.2.3.4',
    })).toThrow(/禁止参数/);
  });

  test('cloud_diagnose input：action/opsTool 必须一致；拒绝 command/host', () => {
    const ok = parseMcpCloudDiagnoseJobInput({
      subject: 'user-1', projects: ['ops'], roles: ['engineering'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'ops',
      action: 'health', opsTool: 'ops_health', args: {},
    });
    expect(ok.opsTool).toBe('ops_health');

    expect(() => parseMcpCloudDiagnoseJobInput({
      subject: 'user-1', projects: ['ops'], roles: ['engineering'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'ops',
      action: 'health', opsTool: 'ops_origin_status', args: {},
    })).toThrow(/映射不一致/);

    expect(() => parseMcpCloudDiagnoseJobInput({
      subject: 'user-1', projects: ['ops'], roles: ['engineering'],
      expiresAt: '2099-01-01T00:00:00.000Z', project: 'ops',
      action: 'health', opsTool: 'ops_health', args: {}, command: 'id',
    })).toThrow(/禁止参数/);
  });

  test('授权时效与结果脱敏', () => {
    expect(mcpBoundAuthAlive({
      subject: 's', projects: ['ops'], roles: ['qa'], expiresAt: '2099-01-01T00:00:00.000Z',
    })).toBe(true);
    expect(mcpBoundAuthAlive({
      subject: 's', projects: ['ops'], roles: ['qa'], expiresAt: '2000-01-01T00:00:00.000Z',
    })).toBe(false);

    const safe = mcpBoundJobResultAuditSafe(MCP_VERIFY_AUTH_JOB, {
      ticket: 'eyJhbGciOiJIUzI1NiJ9.aaa.bbb', username: 'u', project: 'ops',
    });
    expect(safe).toMatchObject({ username: 'u', project: 'ops' });
    expect(safe).not.toHaveProperty('ticket');

    expect(MCP_CLOUD_DIAGNOSE_JOB).toBe('mcp.cloud_diagnose.run');
    expect(MCP_VERIFY_AUTH_JOB).toBe('mcp.verify_auth.issue');
  });
});
