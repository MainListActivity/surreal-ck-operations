/**
 * v0.13.150：GitHub App 安装凭据签发与项目仓白名单（隔离单测）。
 * 合成 RSA 密钥 + 受控 fetch；不触网、不读老板私钥。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';
import {
  REPO_ACCESS_PERMISSIONS,
  assertExactRepoSlugs,
  createGithubAppClient,
  permissionsExactMatch,
  permissionsWiderThan,
  repoAccessAuditSafe,
  signGithubAppJwt,
} from '../src/github-app-access.ts';
import {
  githubAppConfigure,
  githubAppStatus,
  githubRepoMapClear,
  githubRepoMapGet,
  githubRepoMapSet,
  issueRepoAccess,
  repoAccessAuditSafe as issueAuditSafe,
} from '../src/github-repo-access.ts';
import { installLandscapeSource } from '../src/landscape.ts';
import { CompanyError } from '../src/core-errors.ts';

const NOW = Date.parse('2030-06-01T12:00:00Z');
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  .export({ type: 'pkcs8', format: 'pem' }).toString();

function tempKeyFile(): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'sck-ghapp-'));
  const path = join(dir, 'app.pem');
  writeFileSync(path, PEM, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function memoryDb(seed: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>(
    Object.entries(seed).map(([k, v]) => [k, { ...v }]),
  );
  const keyOf = (id: RecordId) => `${id.table}:${String(id.id)}`;
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      if (sql.includes('UPSERT $record CONTENT')) {
        const record = vars.record as RecordId;
        const row = { ...vars };
        delete row.record;
        store.set(keyOf(record), row as Record<string, unknown>);
        return [[{ id: record }]];
      }
      if (sql.includes('DELETE $record')) {
        store.delete(keyOf(vars.record as RecordId));
        return [[]];
      }
      if (sql.includes('SELECT * FROM $record') || sql.includes('SELECT grants FROM $record')) {
        const row = store.get(keyOf(vars.record as RecordId));
        return [row ? [row] : []];
      }
      if (sql.includes('SELECT id FROM project WHERE id IN')) {
        return [[]];
      }
      return [[]];
    },
    async select() { return null; },
    async close() { return undefined; },
  };
  return { db: db as unknown as Surreal, store };
}

function fakeClient(overrides: {
  repositories?: string[];
  permissions?: Record<string, string>;
  expiresAt?: string;
  token?: string;
  fail?: string;
} = {}) {
  const calls: unknown[] = [];
  return {
    calls,
    client: {
      async createInstallationToken(input: {
        repositories: string[];
        permissions: Record<string, string>;
        appId: number;
        installationId: number;
      }) {
        calls.push(input);
        if (overrides.fail) throw new CompanyError('unavailable', overrides.fail);
        return {
          token: overrides.token ?? 'ghs_test_token_not_real',
          expiresAt: overrides.expiresAt ?? new Date(NOW + 3600_000).toISOString(),
          repositories: overrides.repositories ?? input.repositories,
          permissions: overrides.permissions ?? { ...input.permissions },
          installationId: input.installationId,
          appId: input.appId,
        };
      },
    },
  };
}

describe('github-app-access 权限与仓库校验', () => {
  test('确切 slug 接受；通配/组织级/空拒绝', () => {
    expect(assertExactRepoSlugs(['MainListActivity/surreal-ck-operations'])).toEqual(['MainListActivity/surreal-ck-operations']);
    expect(() => assertExactRepoSlugs(['MainListActivity/*'])).toThrow();
    expect(() => assertExactRepoSlugs(['*'])).toThrow();
    expect(() => assertExactRepoSlugs([])).toThrow();
    expect(() => assertExactRepoSlugs(['org'])).toThrow();
  });

  test('权限精确匹配与更宽检测', () => {
    expect(permissionsExactMatch({ ...REPO_ACCESS_PERMISSIONS })).toBe(true);
    expect(permissionsExactMatch({ ...REPO_ACCESS_PERMISSIONS, administration: 'write' })).toBe(false);
    expect(permissionsWiderThan({ ...REPO_ACCESS_PERMISSIONS, administration: 'read' }, REPO_ACCESS_PERMISSIONS)).toBe(true);
    expect(permissionsWiderThan({ ...REPO_ACCESS_PERMISSIONS, contents: 'admin' }, REPO_ACCESS_PERMISSIONS)).toBe(true);
    expect(permissionsWiderThan({ ...REPO_ACCESS_PERMISSIONS }, REPO_ACCESS_PERMISSIONS)).toBe(false);
  });

  test('合成 RSA 可签 App JWT；审计剥离 token', () => {
    const jwt = signGithubAppJwt(12345, PEM, NOW);
    expect(jwt.split('.')).toHaveLength(3);
    const safe = repoAccessAuditSafe({
      token: 'ghs_secret',
      repositories: ['o/r'],
      permissions: REPO_ACCESS_PERMISSIONS,
      privateKeyFile: '/secret/path.pem',
      credentials: { token: 'ghs_secret', expiresAt: '2030-01-01T00:00:00Z' },
    }) as Record<string, unknown>;
    expect(safe.token).toBeUndefined();
    expect(safe.privateKeyFile).toBeUndefined();
    expect((safe.credentials as Record<string, unknown>).token).toBeUndefined();
    expect((safe.credentials as Record<string, unknown>).expiresAt).toBe('2030-01-01T00:00:00Z');
    expect(safe.repositories).toEqual(['o/r']);
  });

  test('受控 fetch：响应仓库超出请求或权限更宽 → fail-closed', async () => {
    const client = createGithubAppClient(async () =>
      new Response(JSON.stringify({
        token: 'ghs_x',
        expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS, administration: 'write' },
        repositories: [{ full_name: 'acme/a' }, { full_name: 'acme/extra' }],
      }), { status: 201 }));
    await expect(client.createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });

    const narrow = createGithubAppClient(async () =>
      new Response(JSON.stringify({
        token: 'ghs_x',
        expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS },
        repositories: [{ full_name: 'acme/a' }, { full_name: 'acme/extra' }],
      }), { status: 201 }));
    await expect(narrow.createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('受控 fetch：精确仓库与权限成功；记录供应商 expires_at', async () => {
    const expires = new Date(NOW + 3500_000).toISOString();
    const client = createGithubAppClient(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { repositories: string[]; permissions: Record<string, string> };
      expect(body.repositories).toEqual(['acme/a']);
      expect(permissionsExactMatch(body.permissions)).toBe(true);
      return new Response(JSON.stringify({
        token: 'ghs_ok',
        expires_at: expires,
        permissions: { ...REPO_ACCESS_PERMISSIONS },
        repositories: [{ full_name: 'acme/a' }],
      }), { status: 201 });
    });
    const result = await client.createInstallationToken({
      appId: 9, installationId: 8, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    });
    expect(result.token).toBe('ghs_ok');
    expect(result.expiresAt).toBe(new Date(expires).toISOString());
    expect(result.repositories).toEqual(['acme/a']);
  });
});

describe('github-repo-access 配置、映射与签发', () => {
  test('老板配置 App：缺私钥文件 fail-closed；齐备后 status.configured', async () => {
    const { db } = memoryDb();
    await expect(githubAppConfigure(db, {
      appId: 1, installationId: 2, privateKeyFile: '/no/such/key.pem',
    }, 'owner:test', NOW)).rejects.toMatchObject({ code: 'not_configured' });

    const key = tempKeyFile();
    try {
      const status = await githubAppConfigure(db, {
        appId: 42, installationId: 99, privateKeyFile: key.path,
      }, 'owner:test', NOW);
      expect(status.configured).toBe(true);
      expect(status.appId).toBe(42);
      expect(status.missing).toEqual([]);
      expect(await githubAppStatus(db)).toMatchObject({ configured: true, installationId: 99 });
      await expect(githubAppConfigure(db, {
        appId: 1, installationId: 2, privateKeyFile: key.path, privateKeyPem: PEM,
      }, 'owner:test', NOW)).rejects.toMatchObject({ code: 'invalid' });
    } finally {
      key.cleanup();
    }
  });

  test('repo_map 只接受确切仓；通配拒绝；clear 后为空', async () => {
    const { db } = memoryDb();
    await expect(githubRepoMapSet(db, {
      project: 'ops', repositories: ['acme/*'],
    }, 'owner:test', NOW)).rejects.toMatchObject({ code: 'invalid' });
    await expect(githubRepoMapSet(db, {
      project: 'ops', repositories: ['acme/a'], organization: 'acme',
    }, 'owner:test', NOW)).rejects.toMatchObject({ code: 'invalid' });

    const map = await githubRepoMapSet(db, {
      project: 'ops', repositories: ['Acme/A', 'acme/b'],
    }, 'owner:test', NOW);
    expect(map.projects.ops).toEqual(['Acme/A', 'acme/b']);
    const got = await githubRepoMapGet(db, { project: 'ops' });
    expect(got.mapped).toEqual(['Acme/A', 'acme/b']);
    await githubRepoMapClear(db, { project: 'ops' }, 'owner:test', NOW);
    expect((await githubRepoMapGet(db, { project: 'ops' })).mapped).toEqual([]);
  });

  test('landscape ∪ map 交集签发；跨项目/无 codeProjects/未批准仓拒绝', async () => {
    installLandscapeSource(() => ({
      version: 1,
      updatedAt: '2030-01-01T00:00:00Z',
      rules: [],
      hosts: [{ id: 'h1', kind: 'mac', baselineUnits: [] }],
      repos: [{
        id: 'r-ops', github: 'MainListActivity/surreal-ck-operations',
        project: 'ops', purpose: 'company', status: 'active',
      }],
      services: [{
        id: 's1', repo: 'r-ops', host: 'h1', kind: 'launchd', unit: 'x',
        deploy: 'd', rollback: 'r', status: 'active', verified: true,
      }],
    }));
    const key = tempKeyFile();
    const { db } = memoryDb();
    try {
      await githubAppConfigure(db, {
        appId: 7, installationId: 8, privateKeyFile: key.path,
      }, 'owner:test', NOW);
      await githubRepoMapSet(db, {
        project: 'ops', repositories: ['MainListActivity/report-private'],
      }, 'owner:test', NOW);
      await githubRepoMapSet(db, {
        project: 'other', repositories: ['acme/other'],
      }, 'owner:test', NOW);

      const { client, calls } = fakeClient();
      const granted = await issueRepoAccess(db, { project: 'ops' }, {
        subject: 'mcp-grant:g_test', enabled: true,
        projects: ['ops'], codeProjects: ['ops'],
      }, { client, now: NOW });
      expect(granted.repositories.sort()).toEqual([
        'MainListActivity/report-private',
        'MainListActivity/surreal-ck-operations',
      ].sort());
      expect(granted.token).toBe('ghs_test_token_not_real');
      expect(granted.expiresAt).toBe(new Date(NOW + 3600_000).toISOString());
      expect(calls[0]).toMatchObject({
        repositories: expect.arrayContaining([
          'MainListActivity/surreal-ck-operations',
          'MainListActivity/report-private',
        ]),
        permissions: REPO_ACCESS_PERMISSIONS,
      });
      expect(issueAuditSafe(granted)).not.toHaveProperty('token');

      // 子集
      const subset = await issueRepoAccess(db, {
        project: 'ops', repositories: ['MainListActivity/surreal-ck-operations'],
      }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client, now: NOW });
      expect(subset.repositories).toEqual(['MainListActivity/surreal-ck-operations']);

      // 跨项目
      await expect(issueRepoAccess(db, { project: 'other' }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });

      // 无 codeProjects
      await expect(issueRepoAccess(db, { project: 'ops' }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: [],
      }, { client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });

      // 未批准仓
      await expect(issueRepoAccess(db, {
        project: 'ops', repositories: ['acme/not-allowed'],
      }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });

      // 供应商返回更宽仓
      const wide = fakeClient({
        repositories: ['MainListActivity/surreal-ck-operations', 'acme/extra'],
      });
      await expect(issueRepoAccess(db, {
        project: 'ops', repositories: ['MainListActivity/surreal-ck-operations'],
      }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client: wide.client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });

      // 取消映射后仍可签发 landscape 仓
      await githubRepoMapClear(db, { project: 'ops' }, 'owner:test', NOW);
      const afterClear = await issueRepoAccess(db, { project: 'ops' }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client, now: NOW });
      expect(afterClear.repositories).toEqual(['MainListActivity/surreal-ck-operations']);

      // 取消 code 权
      await expect(issueRepoAccess(db, { project: 'ops' }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['other'],
      }, { client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });
    } finally {
      key.cleanup();
      installLandscapeSource(undefined);
    }
  });

  test('未配置 App 时签发返回准确待配置项；续签重新核验', async () => {
    installLandscapeSource(() => ({
      version: 1, updatedAt: '2030-01-01T00:00:00Z', rules: [],
      hosts: [{ id: 'h1', kind: 'mac', baselineUnits: [] }],
      repos: [{ id: 'r', github: 'acme/a', project: 'ops', purpose: 'p', status: 'active' }],
      services: [{
        id: 's1', repo: 'r', host: 'h1', kind: 'launchd', unit: 'x',
        deploy: 'd', rollback: 'r', status: 'active', verified: true,
      }],
    }));
    const { db } = memoryDb();
    try {
      await expect(issueRepoAccess(db, { project: 'ops' }, {
        subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
      }, { client: fakeClient().client, now: NOW })).rejects.toMatchObject({
        code: 'not_configured',
      });

      const key = tempKeyFile();
      try {
        await githubAppConfigure(db, {
          appId: 1, installationId: 2, privateKeyFile: key.path,
        }, 'owner:test', NOW);
        const { client, calls } = fakeClient({
          expiresAt: new Date(NOW + 3600_000).toISOString(),
        });
        const first = await issueRepoAccess(db, { project: 'ops' }, {
          subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
        }, { client, now: NOW });
        const second = await issueRepoAccess(db, { project: 'ops' }, {
          subject: 's', enabled: true, projects: ['ops'], codeProjects: ['ops'],
        }, { client, now: NOW + 30 * 60_000 });
        expect(calls).toHaveLength(2);
        expect(first.expiresAt).toBe(new Date(NOW + 3600_000).toISOString());
        expect(second.repositories).toEqual(['acme/a']);
        // 授权收紧后拒绝，不回退旧凭据
        await expect(issueRepoAccess(db, { project: 'ops' }, {
          subject: 's', enabled: false, projects: ['ops'], codeProjects: ['ops'],
        }, { client, now: NOW })).rejects.toMatchObject({ code: 'forbidden' });
      } finally {
        key.cleanup();
      }
    } finally {
      installLandscapeSource(undefined);
    }
  });
});
