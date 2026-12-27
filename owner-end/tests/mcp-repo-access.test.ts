/**
 * v0.13.150 repo_access MCP 工具：场景发现/直调守卫 + 授权与签发（合成客户端，不触网）。
 * 自备 installNodeHost：owner-end 无根 bunfig preload，须与 VPS Bun 入口同路径。
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';
import { fakeSessions, keyFixture, signToken, testConfig, type FakeCall, type KeyFixture } from './_support.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { REPO_ACCESS_PERMISSIONS } from '../../src/github-app-access.ts';
import { GITHUB_APP_CONFIG_RECORD, GITHUB_REPO_MAP_RECORD } from '../../src/github-repo-access.ts';
import { installLandscapeSource } from '../../src/landscape.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { MCP_SCOPE_TOOLS } from '../../src/mcp-scopes.ts';

installNodeHost();

const ORIGIN = 'https://company.test.invalid';
const RESOURCE = `${ORIGIN}/api/mcp`;
const SUB = 'repo-access-sub';
const NOW = new Date('2030-01-01T00:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const cfg = testConfig();
let KEY: KeyFixture;

const PRINCIPAL = { sub: SUB, providers: ['devin-cloud'], label: 'repo主体', enabled: true };
const GRANT = {
  subject: SUB, enabled: true, projects: ['ops'], tasks: [],
  roles: ['engineering', 'qa'], codeProjects: ['ops'],
};

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  .export({ type: 'pkcs8', format: 'pem' }).toString();

function tempKey(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'sck-mcp-gh-'));
  const path = join(dir, 'app.pem');
  writeFileSync(path, PEM, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface Shape {
  principals?: unknown[];
  grant?: unknown;
  app?: Record<string, unknown> | null;
  map?: Record<string, unknown> | null;
  audits?: Array<Record<string, unknown>>;
}

function fakeDb(shape: Shape = {}) {
  const calls: FakeCall[] = [];
  const audits: Array<Record<string, unknown>> = shape.audits ?? [];
  const grantId = new RecordId('company_meta', `coordination:grant:${SUB}`);
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      calls.push({ sql, vars });
      if (sql.includes('FROM $record') && sql.includes('principals')) {
        return [[{ principals: shape.principals ?? [PRINCIPAL] }]];
      }
      if (sql.includes('CREATE ops_audit') || sql.includes('ops_audit')) {
        audits.push(vars);
        return [[]];
      }
      if (sql.includes('SELECT * FROM $record')) {
        const record = vars.record as RecordId;
        if (String(record) === String(GITHUB_APP_CONFIG_RECORD)) return [shape.app ? [shape.app] : []];
        if (String(record) === String(GITHUB_REPO_MAP_RECORD)) return [shape.map ? [shape.map] : []];
        return [[]];
      }
      return [[]];
    },
    async select(id: RecordId) {
      if (String(id) === String(grantId)) return shape.grant ?? GRANT;
      return null;
    },
    async close() { return undefined; },
  };
  return { db: db as unknown as Surreal, calls, audits };
}

async function token(scope: string, audience = RESOURCE): Promise<string> {
  KEY ??= await keyFixture();
  return signToken(KEY, { sub: SUB, ac: 'agent', scope }, { audience });
}

function rpc(method: string, params?: unknown): Request {
  return new Request(RESOURCE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

function authed(request: Request, value: string): Request {
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${value}`);
  return new Request(request, { headers });
}

function toolNames(body: Record<string, unknown>): string[] {
  return ((body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name).sort();
}

function toolResult(body: Record<string, unknown>) {
  return body.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
}

describe('v0.13.150 repo_access MCP', () => {
  test('tools/list：self_upgrade/iterate 可见；ops 与 legacy 不可见', async () => {
    const { db } = fakeDb();
    const deps = (extra: Partial<McpDeps> = {}): McpDeps => ({
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0, ...extra,
    });
    KEY ??= await keyFixture();
    const withoutDocs = (scope: keyof typeof MCP_SCOPE_TOOLS) =>
      MCP_SCOPE_TOOLS[scope].filter((name) => !name.startsWith('docs_')).sort();

    for (const scope of ['company.self_upgrade', 'product.iterate'] as const) {
      const value = await token(scope);
      const response = await handleCompanyMcp(authed(rpc('tools/list'), value), deps());
      const body = await response.json() as Record<string, unknown>;
      expect(toolNames(body)).toEqual(withoutDocs(scope));
      expect(toolNames(body)).toContain('repo_access');
    }
    for (const scope of ['product.ops', 'company.work'] as const) {
      const value = await token(scope);
      const response = await handleCompanyMcp(authed(rpc('tools/list'), value), deps());
      const body = await response.json() as Record<string, unknown>;
      expect(toolNames(body)).not.toContain('repo_access');
    }
  });

  test('直调：ops/legacy 拒绝；iterate 在缺配/无 code 权拒绝；齐备后签发且审计无 token', async () => {
    const key = tempKey();
    installLandscapeSource(() => ({
      version: 1, updatedAt: '2030-01-01T00:00:00Z', rules: [],
      hosts: [{ id: 'h1', kind: 'mac', baselineUnits: [] }],
      repos: [{ id: 'r', github: 'acme/app', project: 'ops', purpose: 'p', status: 'active' }],
      services: [{
        id: 's1', repo: 'r', host: 'h1', kind: 'launchd', unit: 'x',
        deploy: 'd', rollback: 'r', status: 'active', verified: true,
      }],
    }));
    try {
      KEY ??= await keyFixture();
      const { db, audits } = fakeDb({
        app: {
          appId: 11, installationId: 22, privateKeyFile: key.path,
          configuredAt: NOW.toISOString(), configuredBy: 'owner:test',
        },
        map: { projects: { ops: ['acme/report'] } },
      });
      const githubApp = {
        async createInstallationToken(input: { repositories: string[]; permissions: Record<string, string>; appId: number; installationId: number }) {
          return {
            token: 'ghs_mcp_test_secret',
            expiresAt: new Date((NOW_SECONDS + 3600) * 1000).toISOString(),
            repositories: input.repositories,
            permissions: { ...input.permissions },
            installationId: input.installationId,
            appId: input.appId,
          };
        },
      };
      const deps: McpDeps = {
        cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0, githubApp,
      };

      for (const scope of ['product.ops', 'company.work']) {
        const value = await token(scope);
        const response = await handleCompanyMcp(authed(rpc('tools/call', {
          name: 'repo_access', arguments: { project: 'ops' },
        }), value), deps);
        const body = await response.json() as Record<string, unknown>;
        expect(toolResult(body)?.isError === true || body.error !== undefined).toBe(true);
      }

      // 无 codeProjects
      const noCode = fakeDb({
        grant: { ...GRANT, codeProjects: [] },
        app: {
          appId: 11, installationId: 22, privateKeyFile: key.path,
          configuredAt: NOW.toISOString(), configuredBy: 'owner:test',
        },
      });
      const denied = await handleCompanyMcp(authed(rpc('tools/call', {
        name: 'repo_access', arguments: { project: 'ops' },
      }), await token('product.iterate')), {
        cfg, sessions: fakeSessions(noCode.db), keys: KEY.keys, now: () => NOW, waitMs: 0, githubApp,
      });
      const deniedBody = await denied.json() as Record<string, unknown>;
      expect(toolResult(deniedBody)?.isError).toBe(true);

      // 成功签发
      audits.length = 0;
      const ok = await handleCompanyMcp(authed(rpc('tools/call', {
        name: 'repo_access', arguments: { project: 'ops' },
      }), await token('product.iterate')), deps);
      const okBody = await ok.json() as Record<string, unknown>;
      const result = toolResult(okBody);
      expect(result?.isError).not.toBe(true);
      const content = result?.structuredContent as Record<string, unknown>;
      expect(content.token).toBe('ghs_mcp_test_secret');
      expect(content.repositories).toEqual(expect.arrayContaining(['acme/app', 'acme/report']));
      expect(content.permissions).toEqual(REPO_ACCESS_PERMISSIONS);
      // 审计只存摘要/digest，不得含安装 token 明文
      const dumped = JSON.stringify(audits);
      expect(dumped).not.toContain('ghs_mcp_test_secret');
      expect(dumped).toContain('mcp.repo_access');
      expect(audits.some((row) => typeof row.resultDigest === 'string')).toBe(true);
    } finally {
      key.cleanup();
      installLandscapeSource(undefined);
    }
  });
});
