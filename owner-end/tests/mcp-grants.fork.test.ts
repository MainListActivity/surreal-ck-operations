/**
 * v0.13.149 隔离集成验收：真实公司 DB fork（~/.surrealdb/surreal）+ 老板命令 + 实际 HTTP/MCP。
 * 覆盖三场景签发/发现/work_next、非法范围、撤销/过期 401、持久化只存哈希、原 OAuth 兼容、路径脱敏。
 * 只用隔离临时库与合成资料；不访问生产、不打印真实授权码或完整授权 URL。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { CompanyDatabase } from '../../src/database.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { mcpGrantIssue, mcpGrantList, mcpGrantRevoke, mcpGrantsOf, MCP_GRANT_PATH_PREFIX, sha256Hex } from '../../src/mcp-grants.ts';
import { MCP_SCOPE_TOOLS } from '../../src/mcp-scopes.ts';
import { redactText } from '../../src/ops/redact.ts';
import { CompanyError } from '../../src/core-errors.ts';
import { mcpPrincipalsOf } from '../../src/mcp-principals.ts';
import worker from '../src/worker.ts';
import type { Env } from '../src/env.ts';

const run = test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS !== '1');
const rootPass = 'mcp-grants-fixture-only';
const ISSUER_PATH = '/issuer';
let surreal: ReturnType<typeof Bun.spawn>, company: CompanyDatabase;
let dir: string, dbPort: number;
let jwksServer: ReturnType<typeof Bun.serve>, httpServer: ReturnType<typeof Bun.serve>;
let jwksPort: number, httpPort: number;
let privateKey: CryptoKey, kid: string;
let origin: string, resource: string;

async function startFork() {
  surreal = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${dbPort}`,
    '--user', 'root', '--pass', rootPass, '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  let ready = false;
  for (let n = 0; n < 200; n++) {
    try { if ((await fetch(`http://127.0.0.1:${dbPort}/health`)).ok) { ready = true; break; } } catch { /* wait */ }
    await Bun.sleep(25);
  }
  if (!ready) throw new Error('公司 fork 未就绪');
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${dbPort}/rpc`, rootUser: 'root',
    rootPassword: rootPass, namespace: 'mcp_grants_fixture', database: 'main' });
  await company.connect();
  await company.db.use({ namespace: 'mcp_grants_fixture', database: 'main' });
  await company.bootstrap();
}

function envOf(): Env {
  return {
    ASSETS: { fetch: async () => new Response('asset') },
    IDP_ISSUER: `http://127.0.0.1:${jwksPort}${ISSUER_PATH}`,
    IDP_JWKS_URL: `http://127.0.0.1:${jwksPort}/jwks.json`,
    CONSOLE_CLIENT_ID: 'console-client-id',
    COMPANY_DB_URL: `ws://127.0.0.1:${dbPort}/rpc`,
    COMPANY_NS: 'mcp_grants_fixture',
    COMPANY_DB: 'main',
    DEV_DB_ROOT_USER: 'root',
    DEV_DB_ROOT_PASS: rootPass,
    OWNER_SUBJECTS: 'owner-user',
  } as Env;
}

async function oauthToken(sub: string, scope: string, audience = resource): Promise<string> {
  return new SignJWT({ sub, ac: 'agent', scope })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(`http://127.0.0.1:${jwksPort}${ISSUER_PATH}`)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

async function rpcGrant(url: string, method: string, params?: unknown, id = 1) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    redirect: 'manual',
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
  return { status: response.status, headers: response.headers, body, text };
}

async function rpcOAuth(path: string, token: string, method: string, params?: unknown) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
  return { status: response.status, headers: response.headers, body };
}

function toolNames(body: Record<string, unknown>): string[] {
  return ((body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name).sort();
}

function toolData(body: Record<string, unknown>): Record<string, unknown> | undefined {
  return (body.result as { structuredContent?: Record<string, unknown> } | undefined)?.structuredContent;
}

/** 测试内持有完整 URL，但断言与日志只比较脱敏形态，永不 expect 完整码。 */
function redactUrl(url: string): string {
  return redactText(url);
}

async function seedProject(id: string) {
  await company.db.query(
    "UPSERT ONLY $p CONTENT { name: $id, repo_path: $repo, default_branch: 'main', release: 'fixture', rollback: 'fixture', red_lines: [], runbooks: [] };",
    { p: new RecordId('project', id), id, repo: `fixture/${id}` },
  );
}

async function seedTask(id: string, project: string, state = 'ready') {
  await company.db.query('CREATE $task CONTENT $content;', {
    task: new RecordId('task', id),
    content: {
      title: `合成 ${id}`, state, version: 1, fence: 0, kind: 'task',
      project: new RecordId('project', project),
      executor_role: 'engineering', reviewer_role: 'qa',
      acceptance_text: '冻结验收',
    },
  });
}

beforeAll(async () => {
  if (process.env.RUN_COORDINATION_FORK_TESTS !== '1') return;
  installNodeHost();
  const { publicKey, privateKey: secret } = await generateKeyPair('RS256', { extractable: true });
  privateKey = secret; kid = 'mcp-grants-fixture';
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  jwksServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ keys: [jwk] }) });
  jwksPort = jwksServer.port!;
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
  dbPort = probe.port!; probe.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'mcp-grants-fork-'));
  await startFork();
  await seedProject('ops');
  await seedProject('prod');
  await seedProject('other');
  await seedTask('g-ready-ops', 'ops');
  await seedTask('g-ready-prod', 'prod');
  await seedTask('g-ready-other', 'other');
  const env = envOf();
  httpServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => worker.fetch(request, env) });
  httpPort = httpServer.port!;
  origin = `http://127.0.0.1:${httpPort}`;
  resource = `${origin}/api/mcp`;
}, 90000);

afterAll(async () => {
  if (process.env.RUN_COORDINATION_FORK_TESTS !== '1') return;
  httpServer?.stop(true); jwksServer?.stop(true);
  await company?.close().catch(() => undefined);
  surreal?.kill(); await surreal?.exited;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

run('AC-G1：签发/列表/撤销；库只存哈希；非法范围拒绝；完整 URL 只在签发回执', async () => {
  const issued = await mcpGrantIssue(company.db, {
    label: 'ops-readonly',
    scope: 'product.ops',
    projects: ['ops'],
    roles: ['engineering'],
    origin,
    ttlSeconds: 3600,
  }, 'owner:test');
  expect(issued.id).toMatch(/^g_[a-z0-9]{16}$/);
  expect(issued.status).toBe('active');
  expect(issued.url.startsWith(`${origin}${MCP_GRANT_PATH_PREFIX}`)).toBe(true);
  expect(issued.url.length).toBe(`${origin}${MCP_GRANT_PATH_PREFIX}`.length + 43);
  // 回执含 url；持久化不得含明文码或完整地址。
  const stored = await mcpGrantsOf(company.db);
  expect(stored).toHaveLength(1);
  expect(stored[0]!.codeHash).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(stored)).not.toContain(issued.url);
  const code = issued.url.slice(issued.url.lastIndexOf('/') + 1);
  expect(JSON.stringify(stored)).not.toContain(code);
  expect(stored[0]!.codeHash).toBe(await sha256Hex(code));
  expect(stored[0]!.codePrefix).toBe(code.slice(0, 4));

  const principals = await mcpPrincipalsOf(company.db);
  const principal = principals.find((p) => p.sub === `mcp-grant:${issued.id}`)!;
  expect(principal).toBeDefined();
  expect(principal.providers).toEqual(['mcp-grant']);
  expect(principal.enabled).toBe(true);

  const listed = await mcpGrantList(company.db);
  expect(listed.grants).toHaveLength(1);
  expect(listed.grants[0]!.id).toBe(issued.id);
  expect((listed.grants[0] as { url?: unknown }).url).toBeUndefined();
  expect(JSON.stringify(listed)).not.toContain(code);

  await expect(mcpGrantIssue(company.db, {
    label: 'bad', scope: 'product.ops', projects: ['missing_proj'], origin,
  }, 'owner:test')).rejects.toBeInstanceOf(CompanyError);

  await expect(mcpGrantIssue(company.db, {
    label: 'bad-ttl', scope: 'product.iterate', projects: ['ops'], origin, ttlSeconds: 10,
  }, 'owner:test')).rejects.toBeInstanceOf(CompanyError);

  const revoked = await mcpGrantRevoke(company.db, { id: issued.id }, 'owner:test');
  expect(revoked.grant.status).toBe('revoked');
  const after = await mcpPrincipalsOf(company.db);
  expect(after.find((p) => p.sub === `mcp-grant:${issued.id}`)?.enabled).toBe(false);
});

run('AC-G2：三场景路径接入、tools/list 与 work_next；畸形/撤销/过期 401；OAuth 兼容', async () => {
  const scopes = ['company.self_upgrade', 'product.iterate', 'product.ops'] as const;
  const issued = [];
  for (const scope of scopes) {
    const projects = scope === 'company.self_upgrade' ? ['ops', 'prod'] : scope === 'product.iterate' ? ['prod'] : ['ops'];
    const roles = scope === 'product.ops' ? ['engineering'] : ['engineering', 'qa'];
    issued.push(await mcpGrantIssue(company.db, {
      label: `scene-${scope}`, scope, projects, roles, origin, ttlSeconds: 7200,
    }, 'owner:test'));
  }

  for (const grant of issued) {
    const init = await rpcGrant(grant.url, 'initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'grant-fixture', version: '1' },
    });
    expect(init.status, grant.scope).toBe(200);
    expect(init.headers.get('cache-control')).toBe('no-store');
    expect(init.headers.get('referrer-policy')).toBe('no-referrer');
    expect(init.headers.get('www-authenticate')).toBeNull();

    const list = await rpcGrant(grant.url, 'tools/list');
    expect(list.status, grant.scope).toBe(200);
    const expected = MCP_SCOPE_TOOLS[grant.scope].filter((name) => !name.startsWith('docs_')).sort();
    expect(toolNames(list.body), grant.scope).toEqual(expected);

    const work = await rpcGrant(grant.url, 'tools/call', { name: 'work_next', arguments: {} });
    expect(work.status, grant.scope).toBe(200);
    const data = toolData(work.body)!;
    expect(data.status === 'actionable' || data.status === 'idle').toBe(true);
    expect((data.scope as { kind?: string }).kind).toBe('grant');
    expect((data.scope as { projects: string[] }).projects).toEqual(grant.projects);
    // 跨项目不得出现 other
    const queue = (data.queue as Array<{ project?: string }> | undefined) ?? [];
    expect(queue.every((item) => item.project !== 'other')).toBe(true);

    // 隐藏/越权工具：直接调用未注册工具应失败
    const hidden = await rpcGrant(grant.url, 'tools/call', { name: 'task_accept', arguments: { taskId: 'g-ready-ops' } });
    expect(hidden.status === 200 || hidden.status >= 400).toBe(true);
    if (hidden.status === 200) {
      expect((hidden.body.result as { isError?: boolean } | undefined)?.isError === true
        || hidden.body.error !== undefined).toBe(true);
    }
  }

  // 畸形路径 / 附加段 / 未知码 → 401，不重定向
  for (const bad of [
    `${origin}/api/mcp/g/`,
    `${origin}/api/mcp/g/short`,
    `${origin}/api/mcp/g/${'a'.repeat(43)}`,
    `${origin}/api/mcp/g/${issued[0]!.url.split('/').pop()}/extra`,
  ]) {
    const response = await fetch(bad, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }),
      redirect: 'manual',
    });
    expect([401, 404].includes(response.status), redactUrl(bad)).toBe(true);
    expect(response.headers.get('location')).toBeNull();
    const text = await response.text();
    expect(text).not.toMatch(/[A-Za-z0-9_-]{43}/);
  }

  // 撤销后旧 URL 立即 401
  const target = issued[1]!;
  await mcpGrantRevoke(company.db, { id: target.id }, 'owner:test');
  const afterRevoke = await rpcGrant(target.url, 'tools/list');
  expect(afterRevoke.status).toBe(401);
  expect(afterRevoke.headers.get('www-authenticate')).toBeNull();

  // 过期：签发已过期授权（ttl 用 now 回拨写入）
  const expired = await mcpGrantIssue(company.db, {
    label: 'expired', scope: 'product.ops', projects: ['ops'], roles: ['engineering'], origin, ttlSeconds: 60,
  }, 'owner:test', Date.now() - 120_000);
  const expiredHit = await rpcGrant(expired.url, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' },
  });
  expect(expiredHit.status).toBe(401);

  // 原 company.work OAuth 仍可用
  const legacy = await oauthToken('oauth-compat-sub', 'openid company.work');
  // 未登记主体调工具会被拒，但握手/令牌验签应 200 或工具层 forbidden——先登记一个兼容主体。
  const { mcpPrincipalUpsert } = await import('../../src/mcp-principals.ts');
  await mcpPrincipalUpsert(company.db, { sub: 'oauth-compat-sub', providers: ['devin-cloud'], label: 'oauth', enabled: true });
  const legacyList = await rpcOAuth('/api/mcp', legacy, 'tools/list');
  expect(legacyList.status).toBe(200);
  expect(toolNames(legacyList.body)).not.toContain('work_next');
});

run('AC-S1：列表/二次读取不回显完整地址；redactText 命中授权路径', async () => {
  const issued = await mcpGrantIssue(company.db, {
    label: 'secret-check', scope: 'product.ops', projects: ['ops'], roles: [], origin, ttlSeconds: 1800,
  }, 'owner:test');
  const code = issued.url.slice(`${origin}${MCP_GRANT_PATH_PREFIX}`.length);
  const listed = await mcpGrantList(company.db);
  const blob = JSON.stringify(listed);
  expect(blob).not.toContain(code);
  expect(blob).not.toContain(issued.url);
  expect(redactText(issued.url)).toContain('/api/mcp/g/[redacted]');
  expect(redactText(issued.url)).not.toContain(code);

  // 查询串附加必须拒绝
  const withQuery = await fetch(`${issued.url}?x=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    redirect: 'manual',
  });
  expect(withQuery.status).toBe(401);
});
