/**
 * v0.13.148 隔离集成验收：真实公司 DB fork（~/.surrealdb/surreal）+ 合成资料 + 实际 HTTP/MCP/OAuth 验签。
 * 覆盖 AC-D1 三别名 discovery 与精确 audience、AC-A1 可信授权回执正反例与 pending、
 * AC-A2 硬锁/兼容/并发/撤权/旧令牌与无泄漏。只用隔离临时库与合成密钥/令牌；不访问生产。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { CompanyDatabase } from '../../src/database.ts';
import { mcpPrincipalUpsert, mcpPrincipalsOf } from '../../src/mcp-principals.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { MCP_AUTHORIZATION_RECEIPT_TYPE } from '../../src/mcp-authorization.ts';
import { MCP_LEGACY_TOOLS, MCP_SCOPE_TOOLS, mcpMetadataUrlOf } from '../../src/mcp-scopes.ts';
import worker from '../src/worker.ts';
import type { Env } from '../src/env.ts';

const run = test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS !== '1');
const rootPass = 'mcp-authorization-fixture-only';
const ISSUER_PATH = '/issuer';
const OWNER_SUB = 'owner-user';
let surreal: ReturnType<typeof Bun.spawn>, company: CompanyDatabase;
let dir: string, dbPort: number;
let jwksServer: ReturnType<typeof Bun.serve>, httpServer: ReturnType<typeof Bun.serve>;
let jwksPort: number, httpPort: number;
let privateKey: CryptoKey, attackerKey: CryptoKey, kid: string;
let origin: string, resource: string;
let issuer: string;

const ALIASES: Array<[path: string, scope: string]> = [
  ['/api/mcp/self-upgrade', 'company.self_upgrade'],
  ['/api/mcp/product-dev', 'product.iterate'],
  ['/api/mcp/product-ops', 'product.ops'],
];

async function startFork() {
  surreal = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${dbPort}`,
    '--user', 'root', '--pass', rootPass, '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  let ready = false;
  for (let n = 0; n < 200; n++) {
    try { if ((await fetch(`http://127.0.0.1:${dbPort}/health`)).ok) { ready = true; break; } } catch { /* wait fork */ }
    await Bun.sleep(25);
  }
  if (!ready) throw new Error('公司 fork 未就绪');
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${dbPort}/rpc`, rootUser: 'root',
    rootPassword: rootPass, namespace: 'mcp_auth_fixture', database: 'main' });
  await company.connect();
  await company.db.use({ namespace: 'mcp_auth_fixture', database: 'main' });
  await company.bootstrap();
}

function envOf(): Env {
  return {
    ASSETS: { fetch: async () => new Response('asset') },
    IDP_ISSUER: issuer,
    IDP_JWKS_URL: `http://127.0.0.1:${jwksPort}/jwks.json`,
    CONSOLE_CLIENT_ID: 'console-client-id',
    COMPANY_DB_URL: `ws://127.0.0.1:${dbPort}/rpc`,
    COMPANY_NS: 'mcp_auth_fixture',
    COMPANY_DB: 'main',
    DEV_DB_ROOT_USER: 'root',
    DEV_DB_ROOT_PASS: rootPass,
    OWNER_SUBJECTS: OWNER_SUB,
  } as Env;
}

const nowSec = () => Math.floor(Date.now() / 1000);

async function accessToken(input: {
  sub: string; scope: string; audience: string; clientId?: string;
  issuer?: string; expiresIn?: string | number; key?: CryptoKey; extra?: Record<string, unknown>;
}): Promise<string> {
  return new SignJWT({ sub: input.sub, ac: 'agent', scope: input.scope,
    ...(input.clientId ? { client_id: input.clientId } : {}), ...(input.extra ?? {}) })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(input.issuer ?? issuer)
    .setAudience(input.audience)
    .setIssuedAt()
    .setExpirationTime(input.expiresIn ?? '15m')
    .sign(input.key ?? privateKey);
}

async function aliasToken(path: string, sub: string, scope: string, clientId = 'client-a'): Promise<string> {
  return accessToken({ sub, scope: `openid ${scope}`, audience: `${origin}${path}`, clientId });
}

interface ReceiptInput {
  sub: string; clientId: string; scope: string; audience: string;
  jti?: string; projects?: string[]; tasks?: string[]; roles?: string[];
  providers?: string[]; codeProjects?: string[]; approvedBy?: string; approvalRef?: string;
  iat?: number; exp?: number; nbf?: number; issuer?: string; key?: CryptoKey;
  omit?: string[]; extra?: Record<string, unknown>;
}

async function receiptToken(input: ReceiptInput): Promise<string> {
  const iat = input.iat ?? nowSec();
  const exp = input.exp ?? iat + 300;
  const claims: Record<string, unknown> = {
    receipt_type: MCP_AUTHORIZATION_RECEIPT_TYPE,
    sub: input.sub, client_id: input.clientId, scope: input.scope, aud: input.audience,
    jti: input.jti ?? `jti-${crypto.randomUUID()}`,
    approved_by: input.approvedBy ?? OWNER_SUB,
    approval_ref: input.approvalRef ?? `consent:${crypto.randomUUID()}`,
    providers: input.providers ?? ['company-coordinator'],
    projects: input.projects ?? ['alpha_proj'],
    tasks: input.tasks ?? [],
    roles: input.roles ?? ['engineering', 'qa'],
    iat, exp,
    ...(input.codeProjects ? { codeProjects: input.codeProjects } : {}),
    ...(input.extra ?? {}),
  };
  for (const key of input.omit ?? []) delete claims[key];
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(input.issuer ?? issuer)
    .setAudience(input.audience);
  if (input.nbf !== undefined) jwt.setNotBefore(input.nbf);
  return jwt.sign(input.key ?? privateKey);
}

async function authorizeRequest(token: string | undefined, body: unknown) {
  const response = await fetch(`${origin}/api/mcp/authorization`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = { raw: text }; }
  return { status: response.status, headers: response.headers, body: json, text };
}

async function rpcHttp(path: string, token: string | undefined, method: string, params?: unknown, id = 1) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
  return { status: response.status, headers: response.headers, body };
}

const toolNames = (body: Record<string, unknown>): string[] =>
  ((body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((tool) => tool.name).sort();

const toolResult = (body: Record<string, unknown>) =>
  body.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;

const rejected = (body: Record<string, unknown>): boolean =>
  body.error !== undefined || toolResult(body)?.isError === true;

async function callTool(path: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpcHttp(path, token, 'tools/call', { name, arguments: args });
  return { status, body, result: toolResult(body), data: toolResult(body)?.structuredContent as Record<string, unknown> | undefined };
}

async function seedProject(id: string) {
  await company.db.query("UPSERT ONLY $p CONTENT { name: $id, repo_path: $repo, default_branch: 'main', release: 'fixture', rollback: 'fixture', red_lines: [], runbooks: [] };",
    { p: new RecordId('project', id), id, repo: `fixture/${id}` });
}

async function seedTask(id: string, project: string) {
  await company.db.query('CREATE $task CONTENT $content;', {
    task: new RecordId('task', id),
    content: {
      title: `合成工单 ${id}`, state: 'ready', version: 1, fence: 0, kind: 'task',
      project: new RecordId('project', project), executor_role: 'engineering', reviewer_role: 'qa',
      acceptance_text: `冻结验收标准 ${id}`,
    },
  });
}

async function seedFixtures() {
  await seedProject('alpha_proj');
  await seedProject('beta_proj');
  await seedProject('gamma_proj');
  await seedTask('t-alpha', 'alpha_proj');
  await seedTask('t-beta', 'beta_proj');

  // 既有停用主体（硬锁）。
  await mcpPrincipalUpsert(company.db,
    { sub: 'disabled-sub', providers: ['company-coordinator'], label: '已停用', enabled: false },
    { subject: 'disabled-sub', enabled: false, projects: ['alpha_proj'], tasks: [], roles: ['engineering'] });
  // 既有启用但范围有限的 grant（不得被回执覆盖/扩大）。
  await mcpPrincipalUpsert(company.db,
    { sub: 'limited-sub', providers: ['company-coordinator'], label: '有限授权', enabled: true },
    { subject: 'limited-sub', enabled: true, projects: ['alpha_proj'], tasks: [], roles: ['engineering'] });
  // 仅有已撤销 grant 记录、没有主体：必须按硬锁拒绝，不复活。
  await company.db.query('UPSERT ONLY $grant CONTENT $row;', {
    grant: new RecordId('company_meta', 'coordination:grant:revoked-grant-sub'),
    row: { subject: 'revoked-grant-sub', enabled: false, projects: ['alpha_proj'], tasks: [], roles: ['engineering'], issuedBy: 'owner', issuedAt: new Date().toISOString() },
  });
  // 既有旧 company.work 主体（兼容：令牌与登记保持原样）。
  await mcpPrincipalUpsert(company.db,
    { sub: 'legacy-sub', providers: ['devin-cloud'], label: '旧主体', enabled: true });
}

async function principalOf(sub: string) {
  return (await mcpPrincipalsOf(company.db)).find((item) => item.sub === sub);
}

async function grantOf(sub: string): Promise<Record<string, unknown> | null> {
  return (await company.db.select<Record<string, unknown>>(new RecordId('company_meta', `coordination:grant:${sub}`))) ?? null;
}

async function receiptsOf(sub: string): Promise<Array<Record<string, unknown>>> {
  const [rows] = await company.db.query<[Array<{ receipts?: unknown }>]>(
    'SELECT receipts FROM $record;', { record: new RecordId('company_meta', 'mcp_principals') });
  const list = Array.isArray(rows?.[0]?.receipts) ? rows![0]!.receipts as Array<Record<string, unknown>> : [];
  return list.filter((item) => item.sub === sub);
}

async function authorizationAudit(): Promise<Array<Record<string, unknown>>> {
  const [rows] = await company.db.query<[Array<Record<string, unknown>>]>(
    "SELECT actor, command, outcome, reason, summary FROM ops_audit WHERE command = 'mcp.authorization' ORDER BY at DESC LIMIT 100;", {});
  return rows ?? [];
}

beforeAll(async () => {
  if (process.env.RUN_COORDINATION_FORK_TESTS !== '1') return;
  installNodeHost();
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey; kid = 'mcp-auth-fixture';
  const attacker = await generateKeyPair('RS256', { extractable: true });
  attackerKey = attacker.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid, alg: 'RS256', use: 'sig' };
  jwksServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ keys: [jwk] }) });
  jwksPort = jwksServer.port!;
  issuer = `http://127.0.0.1:${jwksPort}${ISSUER_PATH}`;
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
  dbPort = probe.port!; probe.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'mcp-authorization-fork-'));
  await startFork();
  await seedFixtures();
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

run('AC-D1 三别名 discovery：401 挑战头、标准 metadata URI 可达、精确单值 scope、规范端点与旧令牌兼容', async () => {
  const canonical = await fetch(`${origin}/api/mcp`, { method: 'POST' });
  expect(canonical.status).toBe(401);
  expect(canonical.headers.get('www-authenticate')).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`);
  const canonicalMetadata = await fetch(`${origin}/api/mcp/.well-known/oauth-protected-resource`);
  expect(canonicalMetadata.status).toBe(200);
  expect(await canonicalMetadata.json()).toEqual({
    resource, authorization_servers: [issuer], scopes_supported: ['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops'], bearer_methods_supported: ['header'],
  });
  const standardCanonical = await fetch(`${origin}/.well-known/oauth-protected-resource/api/mcp`);
  expect(standardCanonical.status).toBe(200);
  expect(await standardCanonical.json()).toEqual({
    resource, authorization_servers: [issuer], scopes_supported: ['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops'], bearer_methods_supported: ['header'],
  });

  for (const [path, scope] of ALIASES) {
    const challenge = await fetch(`${origin}${path}`, { method: 'POST' });
    expect(challenge.status, path).toBe(401);
    const metadataUri = mcpMetadataUrlOf(`${origin}${path}`);
    expect(metadataUri).toBe(`${origin}/.well-known/oauth-protected-resource${path}`);
    expect(challenge.headers.get('www-authenticate'), path).toContain(`resource_metadata="${metadataUri}"`);
    const metadata = await fetch(metadataUri);
    expect(metadata.status, metadataUri).toBe(200);
    expect(await metadata.json(), metadataUri).toEqual({
      resource: `${origin}${path}`, issuer, authorization_servers: [issuer],
      scopes_supported: [scope], bearer_methods_supported: ['header'],
    });
    const nested = await fetch(`${origin}${path}/.well-known/oauth-protected-resource`);
    expect(nested.status, path).toBe(200);
    expect(await nested.json()).toEqual(await (await fetch(metadataUri)).json());
  }
  expect((await fetch(`${origin}/.well-known/oauth-protected-resource/api/mcp/not-an-alias`)).status).toBe(404);

  // 别名精确 audience 与 scope：合法/错 scope/旧 token 均按契约。
  for (const [path, scope] of ALIASES) {
    const good = await aliasToken(path, 'legacy-sub', scope, 'client-alias');
    const list = await rpcHttp(path, good, 'tools/list');
    expect(list.status, path).toBe(200);
    expect(toolNames(list.body)).toEqual(MCP_SCOPE_TOOLS[scope as keyof typeof MCP_SCOPE_TOOLS].filter((name) => !name.startsWith('docs_')).sort());
    // 规范 aud 的令牌不能用于别名；别名 aud 的令牌不能用于规范端点。
    const canonicalAud = await accessToken({ sub: 'legacy-sub', scope: `openid ${scope}`, audience: resource, clientId: 'client-alias' });
    expect((await rpcHttp(path, canonicalAud, 'tools/list')).status, path).toBe(401);
    expect((await rpcHttp('/api/mcp', good, 'tools/list')).status, path).toBe(401);
  }
  // 旧 company.work 令牌在规范端点持续可用，不强制重新授权。
  const legacy = await accessToken({ sub: 'legacy-sub', scope: 'openid company.work', audience: resource });
  const legacyList = await rpcHttp('/api/mcp', legacy, 'tools/list');
  expect(legacyList.status).toBe(200);
  expect(toolNames(legacyList.body)).toEqual(MCP_LEGACY_TOOLS.filter((name) => !name.startsWith('docs_')).sort());
  expect(toolNames(legacyList.body)).not.toContain('work_next');
  // 旧 token 不能从别名获得新 scope。
  expect((await rpcHttp('/api/mcp/product-ops', legacy, 'tools/list')).status).toBe(401);
  const legacyAliasAud = await accessToken({ sub: 'legacy-sub', scope: 'openid company.work', audience: `${origin}/api/mcp/product-ops` });
  expect((await rpcHttp('/api/mcp/product-ops', legacyAliasAud, 'tools/list')).status).toBe(403);
});

run('AC-A1 无回执 pending 与自报项目不生效；不创建主体/授权、不返回有效授权', async () => {
  const token = await aliasToken('/api/mcp/product-dev', 'pending-sub', 'product.iterate', 'client-a');
  for (const body of [{}, { receipt: '' }, { requestedProjects: ['beta_proj'], projects: ['beta_proj'], scope: 'product.iterate' }]) {
    const result = await authorizeRequest(token, body);
    expect(result.status).toBe(202);
    expect(result.body).toEqual({ status: 'pending', reason: 'authorization_receipt_required' });
    expect(result.text).not.toContain('pending-sub');
    expect(result.text).not.toContain('beta_proj');
  }
  expect(await principalOf('pending-sub')).toBeUndefined();
  expect(await grantOf('pending-sub')).toBeNull();
  // 未登记主体不能调用工具。
  const denied = await callTool('/api/mcp/product-dev', token, 'work_next');
  expect(rejected(denied.body)).toBe(true);
  // 无令牌 / 非法令牌 / 旧 company.work 令牌：401/403，不返回授权。
  expect((await authorizeRequest(undefined, {})).status).toBe(401);
  expect((await authorizeRequest(undefined, {})).headers.get('www-authenticate')).toContain('resource_metadata=');
  const legacy = await accessToken({ sub: 'legacy-sub', scope: 'openid company.work', audience: resource });
  expect((await authorizeRequest(legacy, {})).status).toBe(403);
  expect((await authorizeRequest('not-a-jwt', {})).status).toBe(401);
});

run('AC-A1 可信签名回执正例：一次登记生效、忽略请求自报项目、回执重放/重复授权拒绝且无秘密泄漏', async () => {
  const sub = 'auth-sub-a';
  const clientId = 'client-a';
  const token = await aliasToken('/api/mcp/product-dev', sub, 'product.iterate', clientId);
  const jti = `jti-${crypto.randomUUID()}`;
  const receipt = await receiptToken({
    sub, clientId, scope: 'product.iterate', audience: `${origin}/api/mcp/product-dev`, jti,
    projects: ['alpha_proj'], tasks: [], roles: ['engineering', 'qa'],
  });
  const result = await authorizeRequest(token, { receipt, requestedProjects: ['beta_proj'], projects: ['beta_proj'] });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    status: 'authorized', registered: true, sub, resource: `${origin}/api/mcp/product-dev`,
    providers: ['company-coordinator'], scope: { projects: ['alpha_proj'], tasks: [], roles: ['engineering', 'qa'] },
  });
  expect((result.body.scope as Record<string, unknown>).codeProjects).toBeUndefined();
  expect(result.text).not.toContain(receipt);
  expect(result.text).not.toContain(token);
  expect(result.text).not.toContain('beta_proj');
  const principal = await principalOf(sub);
  expect(principal).toMatchObject({ sub, providers: ['company-coordinator'], enabled: true });
  const grant = await grantOf(sub);
  expect(grant).toMatchObject({ subject: sub, enabled: true, projects: ['alpha_proj'], tasks: [], roles: ['engineering', 'qa'] });
  expect((grant as Record<string, unknown>).codeProjects).toBeUndefined();
  const receipts = await receiptsOf(sub);
  expect(receipts.map((item) => item.jti)).toEqual([jti]);
  // 存储里不含回执原文/令牌原文。
  const [raw] = await company.db.query<[Array<Record<string, unknown>>]>(
    'SELECT principals, receipts FROM $record;', { record: new RecordId('company_meta', 'mcp_principals') });
  expect(JSON.stringify(raw?.[0])).not.toContain(receipt);
  expect(JSON.stringify(raw?.[0])).not.toContain(token);

  // 登记后同一令牌立即生效：work_next 只读授权项目，不跨项目泄露。
  const next = await callTool('/api/mcp/product-dev', token, 'work_next');
  expect(next.result?.isError).not.toBe(true);
  expect(next.data?.scope).toMatchObject({ kind: 'grant', projects: ['alpha_proj'], roles: ['engineering', 'qa'] });
  expect(JSON.stringify(next.data)).not.toContain('t-beta');
  expect(JSON.stringify(next.data)).toContain('t-alpha');

  // 同一回执重放 → 409，不重复登记。
  const replay = await authorizeRequest(token, { receipt });
  expect(replay.status).toBe(409);
  expect(replay.body.error).toMatchObject({ code: 'conflict' });
  expect(replay.text).not.toContain(receipt);
  expect((await receiptsOf(sub)).length).toBe(1);
  expect(await principalOf(sub)).toMatchObject({ enabled: true });

  // 新回执想扩大项目/角色 → 409，既有 grant 范围保持不变。
  const expand = await receiptToken({
    sub, clientId, scope: 'product.iterate', audience: `${origin}/api/mcp/product-dev`,
    projects: ['alpha_proj', 'beta_proj'], roles: ['engineering', 'qa', 'product'],
  });
  const expanded = await authorizeRequest(token, { receipt: expand });
  expect(expanded.status).toBe(409);
  expect(await grantOf(sub)).toMatchObject({ projects: ['alpha_proj'], roles: ['engineering', 'qa'] });
  expect((await receiptsOf(sub)).map((item) => item.jti)).toEqual([jti]);

  // 审计不含回执/令牌/项目内容。
  const auditRows = await authorizationAudit();
  const auditText = JSON.stringify(auditRows);
  expect(auditText).not.toContain(receipt);
  expect(auditText).not.toContain(token);
  expect(auditText).not.toContain('beta_proj');
  expect(auditRows.some((row) => row.actor === `mcp:${sub}` && row.outcome === 'ok')).toBe(true);
});

run('AC-A1 合成签名回执反例：跨主体/跨client/错aud/issuer/过期/错scope/假签名/自报项目/范围扩大全部拒绝', async () => {
  const sub = 'neg-sub';
  const clientId = 'client-neg';
  const token = await aliasToken('/api/mcp/product-dev', sub, 'product.iterate', clientId);
  const audience = `${origin}/api/mcp/product-dev`;
  const base: ReceiptInput = { sub, clientId, scope: 'product.iterate', audience, projects: ['alpha_proj'] };
  const now = nowSec();
  const cases: Array<[string, ReceiptInput, string?]> = [
    ['假签名', { ...base, key: attackerKey }],
    ['错 issuer', { ...base, issuer: 'https://evil.invalid/issuer' }],
    ['错 aud', { ...base, audience: `${origin}/api/mcp/product-ops` }],
    ['过期', { ...base, iat: now - 600, exp: now - 10 }],
    ['nbf 未来', { ...base, nbf: now + 600 }],
    ['错 sub', { ...base, sub: 'other-sub' }],
    ['错 client', { ...base, clientId: 'client-other' }],
    ['错 scope', { ...base, scope: 'product.ops' }],
    ['未知 scope', { ...base, scope: 'product.iterate unknown.scope' }],
    ['缺 receipt_type', { ...base, omit: ['receipt_type'] }],
    ['缺 jti', { ...base, omit: ['jti'] }],
    ['缺 approval_ref', { ...base, omit: ['approval_ref'] }],
    ['非老板 approved_by', { ...base, approvedBy: 'not-owner' }],
    ['缺 providers', { ...base, omit: ['providers'] }],
    ['保留 provider owner', { ...base, providers: ['owner'] }],
    ['混合协调 provider', { ...base, providers: ['company-coordinator', 'devin-cloud'] }],
    ['未知岗位', { ...base, roles: ['owner'] }],
    ['codeProjects 非子集', { ...base, codeProjects: ['beta_proj'] }],
    ['项目不存在', { ...base, projects: ['missing_proj'] }],
  ];
  for (const [name, input, bodyOverride] of cases) {
    const receipt = await receiptToken(input);
    const result = await authorizeRequest(token, bodyOverride ?? { receipt });
    expect(result.status, name).toBe(403);
    expect(result.body.error, name).toMatchObject({ code: 'forbidden' });
    expect(result.text, name).not.toContain(receipt);
    expect(result.text, name).not.toContain(token);
  }
  // 超过最大寿命的回执。
  const longLived = await receiptToken({ ...base, iat: now, exp: now + 7200 });
  expect((await authorizeRequest(token, { receipt: longLived })).status).toBe(403);
  // 无回执但自报项目：pending。
  expect((await authorizeRequest(token, { requestedProjects: ['beta_proj'] })).status).toBe(202);
  expect(await principalOf(sub)).toBeUndefined();
  expect(await grantOf(sub)).toBeNull();

  // 两主体 / 两 client：交叉回执均拒绝；各自匹配的正例成功且互不越界。
  const tokenA = await aliasToken('/api/mcp/product-dev', 'two-a', 'product.iterate', 'client-1');
  const tokenB = await aliasToken('/api/mcp/product-dev', 'two-b', 'product.iterate', 'client-2');
  const crossSub = await receiptToken({ sub: 'two-b', clientId: 'client-1', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  expect((await authorizeRequest(tokenA, { receipt: crossSub })).status).toBe(403);
  const crossClient = await receiptToken({ sub: 'two-a', clientId: 'client-2', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  expect((await authorizeRequest(tokenA, { receipt: crossClient })).status).toBe(403);
  expect(await principalOf('two-a')).toBeUndefined();
  expect(await principalOf('two-b')).toBeUndefined();
  const okA = await authorizeRequest(tokenA, { receipt: await receiptToken({ sub: 'two-a', clientId: 'client-1', scope: 'product.iterate', audience, projects: ['alpha_proj'] }) });
  const okB = await authorizeRequest(tokenB, { receipt: await receiptToken({ sub: 'two-b', clientId: 'client-2', scope: 'product.iterate', audience, projects: ['beta_proj'] }) });
  expect(okA.status).toBe(200);
  expect(okB.status).toBe(200);
  const nextA = await callTool('/api/mcp/product-dev', tokenA, 'work_next');
  const nextB = await callTool('/api/mcp/product-dev', tokenB, 'work_next');
  expect(JSON.stringify(nextA.data)).toContain('t-alpha');
  expect(JSON.stringify(nextA.data)).not.toContain('t-beta');
  expect(JSON.stringify(nextB.data)).toContain('t-beta');
  expect(JSON.stringify(nextB.data)).not.toContain('t-alpha');

  // 显式受信 codeProjects（子集且显式 engineering+qa）才登记；不会从 scope 推导。
  const codeToken = await aliasToken('/api/mcp/product-dev', 'code-sub', 'product.iterate', 'client-code');
  const codeReceipt = await receiptToken({ sub: 'code-sub', clientId: 'client-code', scope: 'product.iterate', audience,
    projects: ['alpha_proj'], roles: ['engineering', 'qa'], codeProjects: ['alpha_proj'] });
  expect((await authorizeRequest(codeToken, { receipt: codeReceipt })).status).toBe(200);
  expect(await grantOf('code-sub')).toMatchObject({ projects: ['alpha_proj'], codeProjects: ['alpha_proj'] });
});

run('AC-A2 硬锁与兼容：停用/撤权优先、有限 grant 不覆盖、旧回执不复活、并发唯一、旧令牌持续可用', async () => {
  const audience = `${origin}/api/mcp/product-dev`;

  // 既有停用主体：任何回执都被硬锁拒绝，不复活、不覆盖。
  const disabledToken = await aliasToken('/api/mcp/product-dev', 'disabled-sub', 'product.iterate', 'client-a');
  const disabledReceipt = await receiptToken({ sub: 'disabled-sub', clientId: 'client-a', scope: 'product.iterate', audience, projects: ['beta_proj'] });
  const disabledResult = await authorizeRequest(disabledToken, { receipt: disabledReceipt });
  expect(disabledResult.status).toBe(403);
  expect(await principalOf('disabled-sub')).toMatchObject({ enabled: false });
  expect(await grantOf('disabled-sub')).toMatchObject({ enabled: false, projects: ['alpha_proj'] });
  expect(await receiptsOf('disabled-sub')).toEqual([]);

  // 仅有已撤销 grant 记录、无主体：硬锁拒绝，不自动建主体。
  const revokedToken = await aliasToken('/api/mcp/product-dev', 'revoked-grant-sub', 'product.iterate', 'client-a');
  const revokedReceipt = await receiptToken({ sub: 'revoked-grant-sub', clientId: 'client-a', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  expect((await authorizeRequest(revokedToken, { receipt: revokedReceipt })).status).toBe(403);
  expect(await principalOf('revoked-grant-sub')).toBeUndefined();
  expect(await grantOf('revoked-grant-sub')).toMatchObject({ enabled: false });

  // 既有启用但范围有限的主体：重复授权/扩大范围都拒绝，原范围不动。
  const limitedToken = await aliasToken('/api/mcp/product-dev', 'limited-sub', 'product.iterate', 'client-a');
  const limitedExpand = await receiptToken({ sub: 'limited-sub', clientId: 'client-a', scope: 'product.iterate', audience,
    projects: ['alpha_proj', 'beta_proj'], roles: ['engineering', 'qa'] });
  expect((await authorizeRequest(limitedToken, { receipt: limitedExpand })).status).toBe(409);
  expect(await principalOf('limited-sub')).toMatchObject({ enabled: true, providers: ['company-coordinator'] });
  expect(await grantOf('limited-sub')).toMatchObject({ enabled: true, projects: ['alpha_proj'], roles: ['engineering'] });
  expect(await receiptsOf('limited-sub')).toEqual([]);

  // 生命周期：一次授权成功 → 老板停用 → 旧回执重放与新回执都不能复活。
  const lifecycleToken = await aliasToken('/api/mcp/product-dev', 'lifecycle-sub', 'product.iterate', 'client-life');
  const lifecycleReceipt = await receiptToken({ sub: 'lifecycle-sub', clientId: 'client-life', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  expect((await authorizeRequest(lifecycleToken, { receipt: lifecycleReceipt })).status).toBe(200);
  expect(await principalOf('lifecycle-sub')).toMatchObject({ enabled: true });
  await mcpPrincipalUpsert(company.db,
    { sub: 'lifecycle-sub', providers: ['company-coordinator'], label: '已停用', enabled: false },
    { subject: 'lifecycle-sub', enabled: false, projects: ['alpha_proj'], tasks: [], roles: ['engineering', 'qa'] });
  const replayAfterDisable = await authorizeRequest(lifecycleToken, { receipt: lifecycleReceipt });
  expect(replayAfterDisable.status).toBe(403);
  const newAfterDisable = await authorizeRequest(lifecycleToken, {
    receipt: await receiptToken({ sub: 'lifecycle-sub', clientId: 'client-life', scope: 'product.iterate', audience, projects: ['alpha_proj'] }),
  });
  expect(newAfterDisable.status).toBe(403);
  expect(await principalOf('lifecycle-sub')).toMatchObject({ enabled: false });
  expect(await grantOf('lifecycle-sub')).toMatchObject({ enabled: false });
  expect(rejected((await callTool('/api/mcp/product-dev', lifecycleToken, 'work_next')).body)).toBe(true);

  // 并发：同一新主体两份不同回执同时提交，仅一个成功，另一个冲突；不合并范围。
  const raceToken = await aliasToken('/api/mcp/product-dev', 'race-sub', 'product.iterate', 'client-race');
  const raceReceiptA = await receiptToken({ sub: 'race-sub', clientId: 'client-race', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  const raceReceiptB = await receiptToken({ sub: 'race-sub', clientId: 'client-race', scope: 'product.iterate', audience, projects: ['beta_proj'] });
  const race = await Promise.all([
    authorizeRequest(raceToken, { receipt: raceReceiptA }),
    authorizeRequest(raceToken, { receipt: raceReceiptB }),
  ]);
  expect(race.map((item) => item.status).sort()).toEqual([200, 409]);
  const racePrincipal = (await mcpPrincipalsOf(company.db)).filter((item) => item.sub === 'race-sub');
  expect(racePrincipal).toHaveLength(1);
  const raceGrant = await grantOf('race-sub');
  expect(Array.isArray(raceGrant?.projects)).toBe(true);
  expect((raceGrant?.projects as string[]).length).toBe(1);
  expect(await receiptsOf('race-sub')).toHaveLength(1);

  // 同一回执并发：仅一次成功，另一冲突，回执只消费一次。
  const sameToken = await aliasToken('/api/mcp/product-dev', 'race-same-sub', 'product.iterate', 'client-same');
  const sameReceipt = await receiptToken({ sub: 'race-same-sub', clientId: 'client-same', scope: 'product.iterate', audience, projects: ['alpha_proj'] });
  const sameRace = await Promise.all([
    authorizeRequest(sameToken, { receipt: sameReceipt }),
    authorizeRequest(sameToken, { receipt: sameReceipt }),
  ]);
  expect(sameRace.map((item) => item.status).sort()).toEqual([200, 409]);
  expect((await mcpPrincipalsOf(company.db)).filter((item) => item.sub === 'race-same-sub')).toHaveLength(1);
  expect(await receiptsOf('race-same-sub')).toHaveLength(1);

  // 旧 company.work 令牌与既有主体保持原样，不被强制重新授权。
  const legacy = await accessToken({ sub: 'legacy-sub', scope: 'openid company.work', audience: resource });
  const legacyList = await rpcHttp('/api/mcp', legacy, 'tools/list');
  expect(legacyList.status).toBe(200);
  expect(toolNames(legacyList.body)).toEqual(MCP_LEGACY_TOOLS.filter((name) => !name.startsWith('docs_')).sort());
  expect(await principalOf('legacy-sub')).toMatchObject({ enabled: true, providers: ['devin-cloud'] });
});
