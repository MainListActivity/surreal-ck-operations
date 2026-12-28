import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createOwnerHttp } from '../src/runner/owner-http.ts';
import { installNodeHost } from '../src/host-node.ts';
import { loadDatabaseConfig } from '../src/config.ts';

// 只检查配置的读取规则，不连库；URL 用本机地址，避开非本地数据库的测试守卫。
const saved = { ...process.env };
const SERVICE_HOME = join(tmpdir(), 'sck-cloud-config-home');
const RUNNER_ID = '35693f72-02de-4c01-bace-607e68c9d751';

function setEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const cloudEnv = {
  SCK_PRODUCT_ENV: '/dev/null',
  SCK_SERVICE_HOME: SERVICE_HOME,
  COMPANY_DB_URL: 'ws://127.0.0.1:8000/rpc',
  COMPANY_NS: undefined,
  COMPANY_DB: undefined,
  IDP_ISSUER: 'https://o.maplayer.top/t/company/',
  RUNNER_CLIENT_ID: RUNNER_ID,
  GATEWAY_URL: 'https://gateway.example.test',
  OWNER_END_URL: 'https://owner.example.test',
  SURREAL_ROOT_USER: undefined,
  SURREAL_ROOT_PASS: undefined,
};

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe('云端执行端配置', () => {
  test('配置 COMPANY_DB_URL 即走令牌模式：命名空间与库默认 company / main，不读 root 账号', () => {
    setEnv(cloudEnv);
    const config = loadDatabaseConfig();
    expect(config).toMatchObject({ url: 'ws://127.0.0.1:8000/rpc', rootUser: '', rootPassword: '', namespace: 'company', database: 'main' });
    expect(config.cloud).toMatchObject({
      idpIssuer: 'https://o.maplayer.top/t/company',
      runnerClientId: RUNNER_ID,
      gatewayUrl: 'https://gateway.example.test',
      ownerEndUrl: 'https://owner.example.test',
    });
  });

  test('凭证路径固定在服务目录的 private/cloud 下，环境变量不能把它指向别处', () => {
    setEnv({ ...cloudEnv, RUNNER_CLIENT_SECRET_FILE: '/etc/hosts', MIGRATOR_CLIENT_SECRET_FILE: '/etc/hosts' });
    const { cloud } = loadDatabaseConfig();
    expect(cloud?.runnerClientSecretFile).toBe(join(SERVICE_HOME, 'private/cloud/runner-client-secret'));
    expect(cloud?.migratorClientSecretFile).toBe(join(SERVICE_HOME, 'private/cloud/migrator-client-secret'));
  });

  test('配置了 COMPANY_DB_URL 却缺 IDP_ISSUER：报缺项，不退回 root 模式', () => {
    setEnv({ ...cloudEnv, IDP_ISSUER: undefined });
    expect(() => loadDatabaseConfig()).toThrow('Missing IDP_ISSUER');
  });

  test('测试环境未配置 COMPANY_DB_URL：用环境变量里的 root 连接（临时 fork），不带 cloud 段', () => {
    setEnv({
      ...cloudEnv,
      COMPANY_DB_URL: undefined,
      IDP_ISSUER: undefined,
      SURREAL_URL: 'ws://127.0.0.1:1/rpc',
      SURREAL_ROOT_USER: 'root',
      SURREAL_ROOT_PASS: 'local-only',
    });
    const config = loadDatabaseConfig();
    expect(config).toMatchObject({ url: 'ws://127.0.0.1:1/rpc', rootUser: 'root', rootPassword: 'local-only' });
    expect(config.cloud).toBeUndefined();
  });
});

describe('生产只连云端', () => {
  test('缺 COMPANY_DB_URL 拒绝启动并说明原因，即使 SURREAL_* 本机库配置齐全也不回落', () => {
    setEnv({
      ...cloudEnv,
      COMPANY_DB_URL: undefined,
      IDP_ISSUER: undefined,
      SURREAL_URL: 'ws://127.0.0.1:38480/rpc',
      SURREAL_ROOT_USER: 'root',
      SURREAL_ROOT_PASS: 'local-only',
    });
    process.env.NODE_ENV = 'production';
    expect(() => loadDatabaseConfig()).toThrow('未配置 COMPANY_DB_URL，拒绝启动');
    expect(() => loadDatabaseConfig()).toThrow(join(SERVICE_HOME, 'private/company-db.env'));
  });

  test('company-db.env 只读云端字段：文件里的 SURREAL_* 不生效，缺 COMPANY_DB_URL 仍拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sck-company-env-'));
    try {
      const file = join(dir, 'company-db.env');
      writeFileSync(file, 'SURREAL_URL=ws://127.0.0.1:38480/rpc\nSURREAL_ROOT_USER=root\nSURREAL_ROOT_PASS=local-only\n');
      setEnv({
        ...cloudEnv,
        COMPANY_DB_URL: undefined,
        IDP_ISSUER: undefined,
        SCK_COMPANY_DB_ENV: file,
        SURREAL_URL: undefined,
        SURREAL_ROOT_USER: undefined,
        SURREAL_ROOT_PASS: undefined,
      });
      process.env.NODE_ENV = 'production';
      expect(() => loadDatabaseConfig()).toThrow('未配置 COMPANY_DB_URL，拒绝启动');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('company-db.env 的云端字段照旧生效：COMPANY_DB_URL、IDP_ISSUER、RUNNER_CLIENT_ID 从文件读取，允许远端地址', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sck-company-env-'));
    try {
      const file = join(dir, 'company-db.env');
      writeFileSync(file, `COMPANY_DB_URL=wss://cloud.example.com/rpc\nIDP_ISSUER=https://o.maplayer.top/t/company\nRUNNER_CLIENT_ID=${RUNNER_ID}\n`);
      setEnv({ ...cloudEnv, COMPANY_DB_URL: undefined, IDP_ISSUER: undefined, RUNNER_CLIENT_ID: undefined, SCK_COMPANY_DB_ENV: file });
      process.env.NODE_ENV = 'production';
      const config = loadDatabaseConfig();
      expect(config).toMatchObject({ url: 'wss://cloud.example.com/rpc', rootUser: '', rootPassword: '' });
      expect(config.cloud).toMatchObject({ idpIssuer: 'https://o.maplayer.top/t/company', runnerClientId: RUNNER_ID });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('本机已登记 tenant-id 回退（仅合成临时服务目录）', () => {
  const tenant = '234a91fb-1520-43fe-95d6-afdebcc239b2';
  const explicit = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'sck-tenant-config-'));
    const dir = join(home, 'private/cloud');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    setEnv({ ...cloudEnv, SCK_SERVICE_HOME: home, SCK_COMPANY_DB_ENV: undefined,
      IDP_TENANT_ID: undefined, NODE_ENV: 'test', IDP_ISSUER: 'https://o.config-fixture.invalid/t/company' });
    return { home, dir, file: join(dir, 'tenant-id'), cleanup: () => rmSync(home, { recursive: true, force: true }) };
  }

  test('nonempty environment and existing explicit company-db.env win even if tenant file has unsafe mode', () => {
    const f = fixture();
    try {
      writeFileSync(f.file, tenant, { mode: 0o644 });
      setEnv({ IDP_TENANT_ID: '  ' + explicit + '  ' });
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBe(explicit);
      const configFile = join(f.home, 'private/company-db.env');
      writeFileSync(configFile, 'IDP_TENANT_ID=' + explicit + '\n', { mode: 0o600 });
      setEnv({ IDP_TENANT_ID: ' ', SCK_COMPANY_DB_ENV: configFile });
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBe(explicit);
    } finally { f.cleanup(); }
  });

  test('missing/blank explicit value uses only the fixed 0600 UUID file and trims newline', () => {
    const f = fixture();
    try {
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBeUndefined();
      writeFileSync(f.file, '  ' + tenant + '\n', { mode: 0o600 });
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBe(tenant);
      setEnv({ IDP_TENANT_ID: '  ' });
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBe(tenant);
      expect(loadDatabaseConfig().cloud?.idpAdminTokenFile).toBe(join(f.dir, 'idp-admin-token'));
    } finally { f.cleanup(); }
  });

  test('empty, malformed, oversized, unsafe permissions, directory and symlink remain unconfigured without breaking loader', () => {
    const f = fixture();
    try {
      for (const entry of ['', 'not-a-tenant-id', 'a'.repeat(129)]) {
        writeFileSync(f.file, entry, { mode: 0o600 });
        expect(loadDatabaseConfig().cloud?.idpTenantId).toBeUndefined();
      }
      writeFileSync(f.file, tenant, { mode: 0o600 });
      for (const mode of [0o644, 0o640, 0o400]) {
        chmodSync(f.file, mode);
        expect(loadDatabaseConfig().cloud?.idpTenantId).toBeUndefined();
      }
      rmSync(f.file);
      mkdirSync(f.file, { mode: 0o600 });
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBeUndefined();
      rmSync(f.file, { recursive: true });
      const other = join(f.dir, 'synthetic-other');
      writeFileSync(other, tenant, { mode: 0o600 });
      symlinkSync(other, f.file);
      expect(loadDatabaseConfig().cloud?.idpTenantId).toBeUndefined();
      expect(loadDatabaseConfig().cloud?.idpIssuer).toBe('https://o.config-fixture.invalid/t/company');
    } finally { f.cleanup(); }
  });

  test('actual sck owner CLI -> host HTTP -> loadDatabaseConfig uses existing 0600 tenant-id and admin file without env duplication', async () => {
    installNodeHost();
    const f = fixture();
    const originalFetch = globalThis.fetch;
    let server: ReturnType<typeof Bun.serve> | undefined;
    let calls = 0;
    try {
      writeFileSync(f.file, tenant + '\n', { mode: 0o600 });
      writeFileSync(join(f.dir, 'idp-admin-token'), 'synthetic-admin-config-only', { mode: 0o600 });
      const config = loadDatabaseConfig();
      expect(config.cloud?.idpTenantId).toBe(tenant);
      const fakeDb = {
        async query(sql: string) { return sql.startsWith('SELECT principals FROM') ? [[{ principals: [] }]] : [[]]; },
        async select() { return undefined; },
      };
      // Existing owner-http production resolver: no mcpAgent dependency injection, no live service.
      const handler = createOwnerHttp({ home: f.home,
        company: async () => ({ db: { db: fakeDb, config }, core: {}, opsRepo: '/fixture' }) as never });
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url !== 'https://o.config-fixture.invalid/admin/tenants/' + tenant + '/sessions') {
          return new Response('unexpected fixture path', { status: 500 });
        }
        calls++;
        return Response.json({ sessions: [] });
      }) as typeof fetch;
      server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
      writeFileSync(join(f.home, 'private/service.env'), 'SCK_PREVIEW_PORT=' + server.port + '\n', { mode: 0o600 });
      const cli = Bun.spawn(['sh', resolve(import.meta.dir, '../scripts/sck.sh'), 'owner', 'mcp.session.list', '{}'], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: f.home, SCK_SERVICE_HOME: f.home },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ sessions: [] });
      expect(calls).toBe(1);
      expect((out + err).includes('synthetic-admin-config-only')).toBe(false);
    } finally {
      server?.stop(true);
      globalThis.fetch = originalFetch;
      f.cleanup();
    }
  });
});
