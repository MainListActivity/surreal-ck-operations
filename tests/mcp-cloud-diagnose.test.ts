/**
 * v0.13.152 cloud_diagnose 纯函数：动作/参数校验、host 拒绝、审计剥离。
 */
import { describe, expect, test } from 'bun:test';
import {
  CLOUD_DIAGNOSE_ACTIONS,
  cloudDiagnoseArgsOf,
  cloudDiagnoseAuditSafe,
  runCloudDiagnose,
  type CloudDiagnoseRunner,
} from '../src/mcp-cloud-diagnose.ts';
import { CompanyError } from '../src/core-errors.ts';

const CTX = {
  subject: 'sub-1',
  enabled: true,
  projects: ['ops'] as const,
  roles: ['engineering'] as const,
};

const runnerOk: CloudDiagnoseRunner = {
  async run(input) {
    return {
      env: input.env ?? 'production',
      summary: { ok: true, token: 'upstream-secret' },
      status: 'ok',
    };
  },
};

describe('mcp-cloud-diagnose 纯函数', () => {
  test('CLOUD_DIAGNOSE_ACTIONS 映射既有 ops_* 工具名', () => {
    expect(CLOUD_DIAGNOSE_ACTIONS.health).toBe('ops_health');
    expect(CLOUD_DIAGNOSE_ACTIONS.origin_status).toBe('ops_origin_status');
    expect(CLOUD_DIAGNOSE_ACTIONS.release_diagnose).toBe('ops_release_diagnose');
  });

  test('cloudDiagnoseArgsOf：host/token/password 等注入型字段拒绝；未知键拒绝', () => {
    for (const key of ['host', 'ip', 'command', 'shell', 'path', 'token', 'secret', 'password', 'privateKey']) {
      expect(() => cloudDiagnoseArgsOf('health', { [key]: 'x' })).toThrow(CompanyError);
    }
    expect(() => cloudDiagnoseArgsOf('health', { weird: 1 })).toThrow(CompanyError);
    expect(cloudDiagnoseArgsOf('health', {})).toEqual({});
    expect(cloudDiagnoseArgsOf('origin_backup_summary', {})).toEqual({ limit: 3 });
    expect(cloudDiagnoseArgsOf('origin_logs', { service: 'caddy' })).toMatchObject({
      service: 'caddy', since: '30m', lines: 200,
    });
    expect(() => cloudDiagnoseArgsOf('origin_logs', { service: 'sshd' })).toThrow(CompanyError);
    expect(() => cloudDiagnoseArgsOf('release_diagnose', { sha: 'abc' })).toThrow(CompanyError);
    expect(cloudDiagnoseArgsOf('release_diagnose', { sha: 'a'.repeat(40) })).toEqual({ sha: 'a'.repeat(40) });
  });

  test('cloudDiagnoseAuditSafe 剥除 token/password/secret 并对 summary 脱敏', () => {
    const safe = cloudDiagnoseAuditSafe({
      project: 'ops',
      action: 'health',
      token: 't',
      password: 'pw',
      secret: 's',
      privateKey: 'pk',
      authorization: 'Bearer x',
      cookie: 'c',
      summary: { status: 'ok', token: 'nested-secret' },
    }) as Record<string, unknown>;
    expect(safe.token).toBeUndefined();
    expect(safe.password).toBeUndefined();
    expect(safe.secret).toBeUndefined();
    expect(safe.privateKey).toBeUndefined();
    expect(safe.authorization).toBeUndefined();
    expect(safe.cookie).toBeUndefined();
    expect(safe.project).toBe('ops');
    expect(JSON.stringify(safe.summary)).not.toContain('nested-secret');
  });

  test('runCloudDiagnose：未知 action / 跨项目 / 缺 runner 拒绝；注入 runner 成功', async () => {
    await expect(runCloudDiagnose({ project: 'ops', action: 'shell_exec' }, CTX, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'invalid' });

    await expect(runCloudDiagnose({ project: 'other', action: 'health' }, CTX, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'forbidden' });

    await expect(runCloudDiagnose({ project: 'ops', action: 'health', host: '1.2.3.4' }, CTX, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'invalid' });

    await expect(runCloudDiagnose({ project: 'ops', action: 'health' }, CTX, {}))
      .rejects.toMatchObject({ code: 'not_configured' });

    const ok = await runCloudDiagnose({ project: 'ops', action: 'health' }, CTX, { runner: runnerOk });
    expect(ok.action).toBe('health');
    expect(ok.opsTool).toBe('ops_health');
    expect(ok.status).toBe('ok');
    expect(ok.project).toBe('ops');
    expect(JSON.stringify(ok.summary)).not.toContain('upstream-secret');
  });

  test('停用主体 / 无岗位 → forbidden', async () => {
    await expect(runCloudDiagnose({ project: 'ops', action: 'health' }, { ...CTX, enabled: false }, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(runCloudDiagnose({ project: 'ops', action: 'health' }, { ...CTX, roles: [] }, { runner: runnerOk }))
      .rejects.toMatchObject({ code: 'forbidden' });
  });
});
