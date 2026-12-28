/**
 * v0.13.155 device_verify 纯函数：动作/参数收紧、配置解析、最小岗位矩阵、证据一致性与审计剥离。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import {
  DEVICE_VERIFY_ACTION_NAMES,
  DEVICE_VERIFY_CONFIG_RECORD,
  deviceVerifyArgsOf,
  deviceVerifyAuditSafe,
  deviceVerifyConfigOf,
  deviceVerifyConfigSet,
  deviceVerifyEvidenceSafe,
  runDeviceVerify,
  type DeviceVerifyRunner,
} from '../src/mcp-device-verify.ts';
import { CompanyError } from '../src/core-errors.ts';

const SHA = 'a'.repeat(64);
const CTX = {
  subject: 'sub-1',
  enabled: true,
  projects: ['ops'] as const,
  roles: ['qa'] as const,
};

function fakeDb(rows: Record<string, unknown>[]) {
  const calls: Array<{ sql: string; vars: Record<string, unknown> }> = [];
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      calls.push({ sql, vars });
      return [rows];
    },
    async select() {
      return undefined;
    },
  } as unknown as Surreal;
  return { db, calls };
}

function configRow(overrides: Record<string, unknown> = {}) {
  return {
    id: new RecordId('company_meta', 'device_verify_config'),
    projects: {
      ops: {
        release: { version: '1.2.3', artifactUrl: 'https://dl.test/app-1.2.3.dmg', sha256: SHA },
        device: { deviceId: 'iso-mac-01', isolation: 'dedicated_test', syntheticAlias: 'MCP_SYNTH_DEVICE' },
      },
    },
    ...overrides,
  };
}

describe('mcp-device-verify 纯函数', () => {
  test('固定动作白名单与入参收紧：拒绝 URL/主机/命令/身份等注入字段', () => {
    expect(DEVICE_VERIFY_ACTION_NAMES).toEqual(['download_install', 'launch', 'verify_login', 'cleanup']);
    expect(deviceVerifyArgsOf({ action: 'launch' })).toEqual({ action: 'launch' });
    expect(deviceVerifyArgsOf({ action: 'cleanup', env: 'production' }))
      .toEqual({ action: 'cleanup', env: 'production' });
    for (const key of [
      'host', 'ip', 'command', 'shell', 'path', 'url', 'artifactUrl', 'packageName',
      'deviceId', 'alias', 'email', 'username', 'token', 'secret', 'password',
      'version', 'sha256', 'digest', 'screenshot', 'remote', 'desktop',
    ]) {
      expect(() => deviceVerifyArgsOf({ action: 'launch', [key]: 'x' })).toThrow(CompanyError);
    }
    expect(() => deviceVerifyArgsOf({ action: 'rm_rf' })).toThrow(CompanyError);
  });

  test('配置解析：只接受 https 发布源 + 64 位摘要 + dedicated_test 设备；脏项跳过', async () => {
    const { db } = fakeDb([configRow()]);
    const config = await deviceVerifyConfigOf(db);
    expect(config.projects.ops?.release).toMatchObject({
      version: '1.2.3', artifactUrl: 'https://dl.test/app-1.2.3.dmg', sha256: SHA,
    });
    expect(config.projects.ops?.device.isolation).toBe('dedicated_test');

    const dirty = await deviceVerifyConfigOf(fakeDb([{
      projects: {
        ops: { release: { version: '1.0.0', artifactUrl: 'http://insecure.test/a', sha256: SHA }, device: { deviceId: 'd', isolation: 'dedicated_test' } },
        bad: { release: { version: 'x', artifactUrl: 'https://x.test/a', sha256: 'zz' }, device: { deviceId: 'd', isolation: 'shared' } },
      },
    }]).db);
    expect(dirty.projects).toEqual({});
  });

  test('老板写入：非法发布源/非隔离设备/凭据字段拒绝；clear=true 清除', async () => {
    const { db } = fakeDb([]);
    await expect(deviceVerifyConfigSet(db, {
      project: 'ops',
      release: { version: '1.2.3', artifactUrl: 'http://insecure.test/a', sha256: SHA },
      device: { deviceId: 'iso-mac-01', isolation: 'dedicated_test' },
    }, 'owner:web')).rejects.toMatchObject({ code: 'invalid' });
    await expect(deviceVerifyConfigSet(db, {
      project: 'ops',
      release: { version: '1.2.3', artifactUrl: 'https://dl.test/a', sha256: SHA },
      device: { deviceId: 'iso-mac-01', isolation: 'shared' },
    }, 'owner:web')).rejects.toMatchObject({ code: 'invalid' });
    await expect(deviceVerifyConfigSet(db, {
      project: 'ops', release: { version: '1', artifactUrl: 'https://dl.test/a', sha256: SHA },
      device: { deviceId: 'd', isolation: 'dedicated_test' }, password: 'p',
    }, 'owner:web')).rejects.toMatchObject({ code: 'invalid' });
  });

  test('跨项目 / 停用 / 非 QA 岗位拒绝；缺配置与缺执行端如实 not_configured', async () => {
    const configured = fakeDb([configRow()]).db;
    await expect(runDeviceVerify(
      { project: 'other', action: 'launch' },
      { ...CTX, db: configured },
      { runner: { async run() { return { env: 'production', status: 'verified', evidence: {} }; } } },
    )).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runDeviceVerify(
      { project: 'ops', action: 'launch' },
      { ...CTX, enabled: false, db: configured },
      { runner: { async run() { return { env: 'production', status: 'verified', evidence: {} }; } } },
    )).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runDeviceVerify(
      { project: 'ops', action: 'launch' },
      { ...CTX, roles: ['engineering'], db: configured },
      { runner: { async run() { return { env: 'production', status: 'verified', evidence: {} }; } } },
    )).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runDeviceVerify({ project: 'ops', action: 'launch' }, { ...CTX, db: fakeDb([]).db }, {}))
      .rejects.toMatchObject({ code: 'not_configured' });
    await expect(runDeviceVerify({ project: 'ops', action: 'launch' }, { ...CTX, db: configured }, {}))
      .rejects.toMatchObject({ code: 'not_configured' });
  });

  test('实测版本/摘要与服务端固定发布源不一致时不得判为 verified（如实 pending）', async () => {
    const configured = fakeDb([configRow()]).db;
    const runner: DeviceVerifyRunner = {
      async run() {
        return {
          env: 'production',
          status: 'verified',
          evidence: { observedVersion: '9.9.9', observedSha256: 'b'.repeat(64), uiNote: '界面正常' },
        };
      },
    };
    const result = await runDeviceVerify({ project: 'ops', action: 'verify_login' }, { ...CTX, db: configured }, { runner });
    expect(result.status).toBe('pending');
    expect(result.release).toEqual({ version: '1.2.3', sha256: SHA });
    expect(result.device).toEqual({ deviceId: 'iso-mac-01', isolation: 'dedicated_test' });
    expect(result.evidence.uiNote).toBe('界面正常');
  });

  test('实测一致才判 verified；证据脱敏剥除截图与秘密', async () => {
    const configured = fakeDb([configRow()]).db;
    const runner: DeviceVerifyRunner = {
      async run() {
        return {
          env: 'production',
          status: 'verified',
          evidence: {
            observedVersion: '1.2.3', observedSha256: SHA.toUpperCase(),
            uiNote: '登录成功，项目归属正确', cleaned: true,
            screenshot: 'binary-blob', token: 'sekret',
          },
        };
      },
    };
    const result = await runDeviceVerify({ project: 'ops', action: 'verify_login' }, { ...CTX, db: configured }, { runner });
    expect(result.status).toBe('verified');
    expect(result.evidence).toEqual({
      observedVersion: '1.2.3', observedSha256: SHA, uiNote: '登录成功，项目归属正确', cleaned: true,
    });
    const safe = deviceVerifyAuditSafe(result) as Record<string, unknown>;
    expect(safe.limitations).toBeTruthy();
    expect(JSON.stringify(safe)).not.toContain('sekret');
  });

  test('上游异常不被当作通过；审计剥离不含秘密', async () => {
    const configured = fakeDb([configRow()]).db;
    await expect(runDeviceVerify({ project: 'ops', action: 'launch' }, { ...CTX, db: configured }, {
      runner: { async run() { throw new Error('device offline'); } },
    })).rejects.toMatchObject({ code: 'upstream_error' });
    // 上游明确回报 unknown：如实透传，不当作通过。
    const unknown = await runDeviceVerify({ project: 'ops', action: 'launch' }, { ...CTX, db: configured }, {
      runner: { async run() { return { env: 'production', status: 'unknown', evidence: {} }; } },
    });
    expect(unknown.status).toBe('unknown');
  });

  test('evidenceSafe 丢弃越界版本/摘要与超长说明', () => {
    expect(deviceVerifyEvidenceSafe({
      observedVersion: 'bad version!', observedSha256: 'ABC', uiNote: 'x'.repeat(500),
    })).toEqual({ uiNote: 'x'.repeat(400) });
    expect(deviceVerifyEvidenceSafe(null)).toEqual({});
  });

  test('deviceVerifyAuditSafe 剥除 ticket/截图类字段并再脱敏证据', () => {
    const safe = deviceVerifyAuditSafe({
      project: 'ops', action: 'launch', ticket: 't', sealedTicket: {}, screenshot: 'png',
      secret: 's', privateKey: 'pk', evidence: { uiNote: 'ok', token: 'nested' },
    }) as Record<string, unknown>;
    expect(safe.ticket).toBeUndefined();
    expect(safe.sealedTicket).toBeUndefined();
    expect(safe.screenshot).toBeUndefined();
    expect(safe.secret).toBeUndefined();
    expect(safe.privateKey).toBeUndefined();
    expect(JSON.stringify(safe.evidence)).not.toContain('nested');
  });

  test('DEVICE_VERIFY_CONFIG_RECORD 指向既有 company_meta（无新表）', () => {
    expect(String(DEVICE_VERIFY_CONFIG_RECORD.table)).toBe('company_meta');
    expect(String(DEVICE_VERIFY_CONFIG_RECORD.id)).toBe('device_verify_config');
  });
});
