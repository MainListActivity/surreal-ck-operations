/**
 * v0.13.152 纯函数单测：合成账号前缀、参数校验、审计剥离、动作枚举。
 */
import { describe, expect, test } from 'bun:test';
import {
  SYNTHETIC_ALIAS_PREFIX,
  verifyAuthTicketAuditSafe,
} from '../src/mcp-verify-auth-ticket.ts';
import {
  CLOUD_DIAGNOSE_ACTIONS,
  CLOUD_DIAGNOSE_ACTION_NAMES,
  cloudDiagnoseArgsOf,
  cloudDiagnoseAuditSafe,
  cloudDiagnoseSummaryOf,
  runCloudDiagnose,
} from '../src/mcp-cloud-diagnose.ts';
import { MCP_LEGACY_TOOLS, MCP_SCOPE_TOOLS } from '../src/mcp-scopes.ts';
import { CompanyError } from '../src/core-errors.ts';

describe('v0.13.152 scope matrix', () => {
  test('三场景含两新工具；legacy 不含', () => {
    for (const scope of ['company.self_upgrade', 'product.iterate', 'product.ops'] as const) {
      expect(MCP_SCOPE_TOOLS[scope]).toContain('verify_auth_ticket');
      expect(MCP_SCOPE_TOOLS[scope]).toContain('cloud_diagnose');
    }
    expect(MCP_LEGACY_TOOLS).not.toContain('verify_auth_ticket');
    expect(MCP_LEGACY_TOOLS).not.toContain('cloud_diagnose');
    // 含 docs_* 共 21；tools/list 无 docs 配置时公开 18 个旧工具。
    expect(MCP_LEGACY_TOOLS).toHaveLength(21);
    expect(MCP_LEGACY_TOOLS.filter((name) => !name.startsWith('docs_'))).toHaveLength(18);
  });
});

describe('verify_auth_ticket audit', () => {
  test('剥除 ticket/token 等秘密字段', () => {
    const safe = verifyAuthTicketAuditSafe({
      project: 'ops',
      alias: `${SYNTHETIC_ALIAS_PREFIX}VERIFY`,
      ticket: 's_secret_ticket',
      token: 'tok',
      accessToken: 'at',
      expiresAt: '2030-01-01T00:00:00Z',
    }) as Record<string, unknown>;
    expect(safe.ticket).toBeUndefined();
    expect(safe.token).toBeUndefined();
    expect(safe.accessToken).toBeUndefined();
    expect(safe.project).toBe('ops');
    expect(safe.alias).toBe(`${SYNTHETIC_ALIAS_PREFIX}VERIFY`);
  });
});

describe('cloud_diagnose args', () => {
  test('动作枚举与 ops 映射完整', () => {
    expect(CLOUD_DIAGNOSE_ACTION_NAMES).toEqual([
      'origin_status', 'origin_health', 'origin_logs', 'origin_backup_summary', 'release_diagnose', 'health',
    ]);
    expect(CLOUD_DIAGNOSE_ACTIONS.origin_logs).toBe('ops_origin_logs');
    expect(CLOUD_DIAGNOSE_ACTIONS.release_diagnose).toBe('ops_release_diagnose');
  });

  test('拒绝 host/command 等注入参数；logs 校验 service', () => {
    expect(() => cloudDiagnoseArgsOf('origin_status', { host: 'evil' })).toThrow(CompanyError);
    expect(() => cloudDiagnoseArgsOf('health', { command: 'id' })).toThrow(CompanyError);
    expect(() => cloudDiagnoseArgsOf('origin_logs', { service: 'nginx' })).toThrow(CompanyError);
    expect(cloudDiagnoseArgsOf('origin_logs', { service: 'caddy', since: '1h', lines: 50 })).toEqual({
      service: 'caddy', since: '1h', lines: 50,
    });
    expect(cloudDiagnoseArgsOf('release_diagnose', {
      sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })).toEqual({ sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  });

  test('缺 runner → not_configured；注入后成功且摘要脱敏', async () => {
    await expect(runCloudDiagnose(
      { project: 'ops', action: 'health' },
      { subject: 's', enabled: true, projects: ['ops'], roles: ['qa'] },
      {},
    )).rejects.toMatchObject({ code: 'not_configured' });

    const result = await runCloudDiagnose(
      { project: 'ops', action: 'origin_status' },
      { subject: 's', enabled: true, projects: ['ops'], roles: ['engineering'] },
      {
        runner: {
          async run() {
            return {
              env: 'production',
              summary: { ok: true, token: 'should-strip-in-audit-path', note: 'fine' },
            };
          },
        },
      },
    );
    expect(result.opsTool).toBe('ops_origin_status');
    expect(result.status).toBe('ok');
    const audited = cloudDiagnoseAuditSafe(result) as Record<string, unknown>;
    expect(JSON.stringify(audited)).not.toContain('should-strip-in-audit-path');
    expect(cloudDiagnoseSummaryOf({ a: 1 })).toEqual({ a: 1 });
  });

  test('跨项目 / 停用拒绝', async () => {
    await expect(runCloudDiagnose(
      { project: 'other', action: 'health' },
      { subject: 's', enabled: true, projects: ['ops'], roles: ['qa'] },
      { runner: { async run() { return { env: 'production', summary: {} }; } } },
    )).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runCloudDiagnose(
      { project: 'ops', action: 'health' },
      { subject: 's', enabled: false, projects: ['ops'], roles: ['qa'] },
      { runner: { async run() { return { env: 'production', summary: {} }; } } },
    )).rejects.toMatchObject({ code: 'forbidden' });
  });
});
