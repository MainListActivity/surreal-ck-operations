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

  test('受控 fetch：响应仓库超出请求/缺 ID/权限更宽 → fail-closed，且不回显 token', async () => {
    const installation = async (url: string, init?: RequestInit) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/2')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        token: 'ghs_secret_never_echo',
        expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS, administration: 'write' },
        repositories: [{ id: 1, full_name: 'acme/a' }],
      }), { status: 201 });
    };
    const widerPermission = createGithubAppClient(installation);
    await expect(widerPermission.createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });

    const extra = createGithubAppClient(async (url, init) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/2')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        token: 'ghs_x',
        expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS },
        repositories: [{ id: 1, full_name: 'acme/a' }, { id: 2, full_name: 'acme/extra' }],
      }), { status: 201 });
    });
    await expect(extra.createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });

    // 缺 ID 的响应不得交付。
    const noId = createGithubAppClient(async (url, init) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/2')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        token: 'ghs_x', expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS }, repositories: [{ full_name: 'acme/a' }],
      }), { status: 201 });
    });
    await expect(noId.createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('受控 fetch：短名回退需 owner 一致且短名无冲突；请求体只发短名', async () => {
    const expires = new Date(NOW + 3500_000).toISOString();
    const seen: Array<Record<string, unknown>> = [];
    const client = createGithubAppClient(async (url, init) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/8')) {
        return new Response(JSON.stringify({ account: { login: 'Acme' } }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push(body);
      expect(body.repositories).toEqual(['a']);
      expect(body.repository_ids).toBeUndefined();
      expect(permissionsExactMatch(body.permissions as Record<string, string>)).toBe(true);
      return new Response(JSON.stringify({
        token: 'ghs_ok', expires_at: expires,
        permissions: { ...REPO_ACCESS_PERMISSIONS },
        repositories: [{ id: 11, full_name: 'Acme/a' }],
      }), { status: 201 });
    });
    const result = await client.createInstallationToken({
      appId: 9, installationId: 8, privateKeyPem: PEM,
      repositories: ['Acme/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    });
    expect(result.token).toBe('ghs_ok');
    expect(result.expiresAt).toBe(new Date(expires).toISOString());
    expect(result.repositories).toEqual(['Acme/a']);
    expect(result.repositoryIds).toEqual([11]);
    expect(seen).toHaveLength(1);

    // 错 owner：安装归属 acme，但批准仓是 evil/a → forbidden，且不调用 access_tokens。
    let tokensPosted = 0;
    const wrongOwner = createGithubAppClient(async (url, init) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/8')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      tokensPosted++;
      return new Response('{}', { status: 201 });
    });
    await expect(wrongOwner.createInstallationToken({
      appId: 9, installationId: 8, privateKeyPem: PEM,
      repositories: ['evil/a'], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });
    expect(tokensPosted).toBe(0);

    // 空列表 / 非法权限直接拒绝。
    const noop = createGithubAppClient(async () => new Response('{}', { status: 200 }));
    await expect(noop.createInstallationToken({
      appId: 9, installationId: 8, privateKeyPem: PEM,
      repositories: [], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'invalid' });
    await expect(noop.createInstallationToken({
      appId: 9, installationId: 8, privateKeyPem: PEM,
      repositories: ['Acme/a'], permissions: { contents: 'read' }, now: NOW,
    })).rejects.toMatchObject({ code: 'invalid' });
  });

  test('repository_ids 优先路径：探测仅 metadata:read 短名并撤销；最终只发 repository_ids', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown>; auth?: string }> = [];
    const client = createGithubAppClient(async (url, init) => {
      const method = String(init?.method ?? 'GET');
      const headers = init?.headers as Record<string, string> | undefined;
      const auth = headers?.authorization ?? headers?.Authorization;
      calls.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}), auth });
      if (method === 'GET' && url.endsWith('/app/installations/8')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      if (method === 'DELETE' && url.endsWith('/installation/token')) return new Response(null, { status: 204 });
      if (method === 'POST' && url.endsWith('/app/installations/8/access_tokens')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (Array.isArray(body.repository_ids)) {
          return new Response(JSON.stringify({
            token: 'ghs_final_token_secret',
            expires_at: new Date(NOW + 3600_000).toISOString(),
            permissions: { ...REPO_ACCESS_PERMISSIONS },
            repositories: [{ id: 101, full_name: 'acme/a' }, { id: 102, full_name: 'acme/b' }],
          }), { status: 201 });
        }
        return new Response(JSON.stringify({
          token: 'ghs_lookup_token_secret',
          expires_at: new Date(NOW + 600_000).toISOString(),
          permissions: { metadata: 'read' },
          repositories: [{ id: 102, full_name: 'acme/b' }, { id: 101, full_name: 'acme/a' }],
        }), { status: 201 });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const ids = await client.resolveRepositoryIds!({
      appId: 9, installationId: 8, privateKeyPem: PEM, repositories: ['acme/a', 'acme/b'], now: NOW,
    });
    expect(ids).toEqual([101, 102]);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts[0]!.body).toEqual({ repositories: ['a', 'b'], permissions: { metadata: 'read' } });
    expect(posts[0]!.auth).toContain('Bearer ');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/installation/token'))).toBe(true);
    // 零明文：审计安全视图不含任何 token。
    expect(repoAccessAuditSafe({ token: 'ghs_final_token_secret', repositories: ['acme/a'] })).not.toHaveProperty('token');
  });

  test('实际签发入口：探测权限或仓库不匹配、撤销未确认均禁止最终签发', async () => {
    const key = tempKeyFile();
    const { db } = memoryDb();
    const probeToken = 'ghs_synthetic_probe_only';
    const repo = { id: 101, full_name: 'acme/a' };
    const cases = [
      { permissions: { metadata: 'read', contents: 'write' }, repos: [repo], revoke: 204, code: 'forbidden' },
      { permissions: { metadata: 'write' }, repos: [repo], revoke: 204, code: 'forbidden' },
      { permissions: {}, repos: [repo], revoke: 204, code: 'forbidden' },
      { permissions: { metadata: 'read', extra: null }, repos: [repo], revoke: 204, code: 'forbidden' },
      { permissions: { metadata: 'read' }, repos: [{ id: 101, full_name: 'other/a' }], revoke: 204, code: 'forbidden' },
      { permissions: { metadata: 'read' }, repos: [repo, { id: 102, full_name: 'acme/extra' }], revoke: 204, code: 'forbidden' },
      { permissions: { metadata: 'read' }, repos: [repo], revoke: 500, code: 'unavailable' },
      { permissions: { metadata: 'read' }, repos: [repo], revoke: 'network', code: 'unavailable' },
    ] as const;
    try {
      await githubAppConfigure(db, {
        appId: 9, installationId: 8, privateKeyFile: key.path,
      }, 'owner:test', NOW);
      await githubRepoMapSet(db, { project: 'probe_test', repositories: ['acme/a'] }, 'owner:test', NOW);
      for (const scenario of cases) {
        let probes = 0;
        let finalPosts = 0;
        let revokes = 0;
        const client = createGithubAppClient(async (url, init) => {
          const method = String(init?.method ?? 'GET');
          if (method === 'GET' && url.endsWith('/app/installations/8')) {
            return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
          }
          if (method === 'POST' && url.endsWith('/app/installations/8/access_tokens')) {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            if (Array.isArray(body.repository_ids)) {
              finalPosts++;
              throw new Error('unexpected final signing');
            }
            probes++;
            expect(body).toEqual({ repositories: ['a'], permissions: { metadata: 'read' } });
            return new Response(JSON.stringify({
              token: probeToken, permissions: scenario.permissions, repositories: scenario.repos,
              expires_at: new Date(NOW + 600_000).toISOString(),
            }), { status: 201 });
          }
          if (method === 'DELETE' && url.endsWith('/installation/token')) {
            revokes++;
            expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${probeToken}`);
            if (scenario.revoke === 'network') throw new Error(probeToken);
            return scenario.revoke === 204 ? new Response(null, { status: 204 }) : new Response(probeToken, { status: scenario.revoke });
          }
          throw new Error('unexpected GitHub request');
        });
        let error: unknown;
        try {
          await issueRepoAccess(db, { project: 'probe_test' }, {
            subject: 'synthetic', enabled: true, projects: ['probe_test'], codeProjects: ['probe_test'],
          }, { client, now: NOW });
        } catch (caught) { error = caught; }
        expect(error).toMatchObject({ code: scenario.code });
        expect(String(error)).not.toContain(probeToken);
        expect(JSON.stringify(error)).not.toContain(probeToken);
        expect(probes).toBe(1);
        expect(revokes).toBe(1);
        expect(finalPosts).toBe(0);
      }
    } finally {
      key.cleanup();
    }
  });

  test('ID 路径响应 ID 不一致、重复或空 ID 均 fail-closed', async () => {
    const withResponse = (repos: unknown[]) => createGithubAppClient(async (url, init) => {
      if (String(init?.method ?? 'GET') === 'GET' && url.endsWith('/app/installations/2')) {
        return new Response(JSON.stringify({ account: { login: 'acme' } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        token: 'ghs_x', expires_at: new Date(NOW + 3600_000).toISOString(),
        permissions: { ...REPO_ACCESS_PERMISSIONS }, repositories: repos,
      }), { status: 201 });
    });
    await expect(withResponse([{ id: 999, full_name: 'acme/a' }]).createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], repositoryIds: [101], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(withResponse([{ id: 101, full_name: 'acme/a' }, { id: 101, full_name: 'acme/b' }]).createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a', 'acme/b'], repositoryIds: [101, 102], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(withResponse([{ id: 101, full_name: 'acme/a' }]).createInstallationToken({
      appId: 1, installationId: 2, privateKeyPem: PEM,
      repositories: ['acme/a'], repositoryIds: [], permissions: { ...REPO_ACCESS_PERMISSIONS }, now: NOW,
    })).rejects.toMatchObject({ code: 'invalid' });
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
