/**
 * v0.13.147 隔离集成验收：真实公司 DB fork（~/.surrealdb/surreal）+ 合成资料 + 实际 HTTP/JSON-RPC MCP 服务。
 * 覆盖三场景 scope、三薄路径别名、旧 company.work 兼容、work_next 各优先级/脱敏裁决/冻结矩阵/租约保护/只读与 claim 拒绝。
 * 只用隔离临时库与合成令牌；不访问生产、不读取真实凭证。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { CompanyDatabase } from '../../src/database.ts';
import { mcpPrincipalUpsert } from '../../src/mcp-principals.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { MCP_LEGACY_TOOLS, MCP_SCOPE_TOOLS } from '../../src/mcp-scopes.ts';
import worker from '../src/worker.ts';
import type { Env } from '../src/env.ts';

const run = test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS !== '1');
const rootPass = 'mcp-scopes-fixture-only';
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
    try { if ((await fetch(`http://127.0.0.1:${dbPort}/health`)).ok) { ready = true; break; } } catch { /* wait fork */ }
    await Bun.sleep(25);
  }
  if (!ready) throw new Error('公司 fork 未就绪');
  company = new CompanyDatabase({ url: `ws://127.0.0.1:${dbPort}/rpc`, rootUser: 'root',
    rootPassword: rootPass, namespace: 'mcp_scopes_fixture', database: 'main' });
  await company.connect();
  await company.db.use({ namespace: 'mcp_scopes_fixture', database: 'main' });
  await company.bootstrap();
}

function envOf(): Env {
  return {
    ASSETS: { fetch: async () => new Response('asset') },
    IDP_ISSUER: `http://127.0.0.1:${jwksPort}${ISSUER_PATH}`,
    IDP_JWKS_URL: `http://127.0.0.1:${jwksPort}/jwks.json`,
    CONSOLE_CLIENT_ID: 'console-client-id',
    COMPANY_DB_URL: `ws://127.0.0.1:${dbPort}/rpc`,
    COMPANY_NS: 'mcp_scopes_fixture',
    COMPANY_DB: 'main',
    DEV_DB_ROOT_USER: 'root',
    DEV_DB_ROOT_PASS: rootPass,
    OWNER_SUBJECTS: 'owner-user',
  } as Env;
}

async function tokenFor(sub: string, scope: string, audience = resource, extra: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ sub, ac: 'agent', scope, ...extra })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(`http://127.0.0.1:${jwksPort}${ISSUER_PATH}`)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

/** 别名是独立资源：令牌 audience 必须精确等于该别名 URI。 */
async function tokenForPath(path: string, sub: string, scope: string, extra: Record<string, unknown> = {}): Promise<string> {
  return tokenFor(sub, scope, path === '/api/mcp' ? resource : `${origin}${path}`, extra);
}

async function rpcHttp(path: string, token: string | undefined, method: string, params?: unknown, id = 1) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
  return { status: response.status, headers: response.headers, body };
}

function toolNames(body: Record<string, unknown>): string[] {
  return ((body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((tool) => tool.name).sort();
}

function toolResult(body: Record<string, unknown>) {
  return body.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
}

function rejected(body: Record<string, unknown>): boolean {
  return body.error !== undefined || toolResult(body)?.isError === true;
}

async function callTool(path: string, token: string, name: string, args: Record<string, unknown> = {}) {
  return rpcHttp(path, token, 'tools/call', { name, arguments: args });
}

async function workNext(path: string, token: string, args: Record<string, unknown> = {}) {
  const { status, body } = await callTool(path, token, 'work_next', args);
  return { status, body, result: toolResult(body), data: toolResult(body)?.structuredContent as Record<string, unknown> | undefined };
}

async function seedProject(id: string, repoPath = `fixture/${id}`) {
  await company.db.query("UPSERT ONLY $p CONTENT { name: $id, repo_path: $repo, default_branch: 'main', release: 'fixture', rollback: 'fixture', red_lines: [], runbooks: [] };",
    { p: new RecordId('project', id), id, repo: repoPath });
}

async function seedEmployee(id: string, provider: string, role: 'engineering' | 'qa') {
  await company.db.query('CREATE $e CONTENT $row;', {
    e: new RecordId('employee', id),
    row: { provider, role, capabilities: ['execute', 'review'], revoked: false, retired: false, active_task: null },
  });
}

interface SeedTask {
  id: string; project: string; state?: string; version?: number; executor?: string; reviewer?: string;
  submitted_by?: string | null; accepted_by?: string | null; current_employee?: string | null; lease_expires_at?: number | null;
  dispatch_attempt?: unknown; work_intent?: unknown; acceptance_text?: string | null; acceptance_criteria?: unknown;
  acceptance_head?: string | null; acceptance_attempt?: number | null;
}

async function seedTask(input: SeedTask) {
  const content: Record<string, unknown> = {
    title: `合成工单 ${input.id}`, state: input.state ?? 'ready', version: input.version ?? 1, fence: 0,
    kind: 'task', project: new RecordId('project', input.project), executor_role: input.executor ?? 'engineering',
    reviewer_role: input.reviewer ?? 'qa',
  };
  const optional: Array<[string, unknown]> = [
    ['current_employee', input.current_employee], ['lease_expires_at', input.lease_expires_at],
    ['submitted_by', input.submitted_by], ['accepted_by', input.accepted_by], ['work_intent', input.work_intent],
    ['acceptance_text', input.acceptance_text], ['acceptance_criteria', input.acceptance_criteria],
    ['acceptance_head', input.acceptance_head], ['acceptance_attempt', input.acceptance_attempt],
    ['dispatch_attempt', input.dispatch_attempt],
  ];
  for (const [key, value] of optional) if (value !== undefined && value !== null) content[key] = value;
  await company.db.query('CREATE $task CONTENT $content;', { task: new RecordId('task', input.id), content });
}

async function seedAudit(id: string, task: string, action: string, actor: string, version: number, evidence: string) {
  await company.db.query('CREATE $audit CONTENT $content;', {
    audit: new RecordId('audit', id),
    content: { task: new RecordId('task', task), action, actor: new RecordId('employee', actor), version, evidence, at: new Date().toISOString() },
  });
}

const future = () => Math.floor(Date.now() / 1000) + 3600;
const SUB_SELF = 'coord-self-fixture';
const SUB_PROD = 'coord-prod-fixture';
const SUB_EMPTY = 'coord-empty-fixture';
const SUB_DEV = 'dev-prod-fixture';
const SUB_DISABLED = 'disabled-fixture';

async function seedFixtures() {
  await seedProject('self_proj');
  await seedProject('prod_proj');
  await seedProject('other_proj');
  await seedProject('empty_proj');
  await seedEmployee('emp-eng', 'devin-cloud', 'engineering');
  await seedEmployee('emp-qa', 'devin-cloud', 'qa');
  await seedEmployee('emp-other', 'other-provider', 'engineering');

  await mcpPrincipalUpsert(company.db, { sub: SUB_SELF, providers: ['company-coordinator'], label: '自升级协调', enabled: true },
    { subject: SUB_SELF, enabled: true, projects: ['self_proj', 'prod_proj'], tasks: [], roles: ['engineering', 'qa'], codeProjects: ['self_proj'] });
  await mcpPrincipalUpsert(company.db, { sub: SUB_PROD, providers: ['company-coordinator'], label: '产品协调', enabled: true },
    { subject: SUB_PROD, enabled: true, projects: ['prod_proj'], tasks: [], roles: ['engineering', 'qa'] });
  await mcpPrincipalUpsert(company.db, { sub: SUB_EMPTY, providers: ['company-coordinator'], label: '空项目协调', enabled: true },
    { subject: SUB_EMPTY, enabled: true, projects: ['empty_proj'], tasks: [], roles: ['engineering'] });
  await mcpPrincipalUpsert(company.db, { sub: SUB_DEV, providers: ['devin-cloud'], label: '产品开发', enabled: true });
  await mcpPrincipalUpsert(company.db, { sub: SUB_DISABLED, providers: ['devin-cloud'], label: '已停用', enabled: false });

  // 待合并（prod_proj）：done + 当前版本独立 QA 通过 + 代码工单。
  await seedTask({ id: 'w-merge', project: 'prod_proj', state: 'done', version: 5, submitted_by: 'emp-eng', accepted_by: 'emp-qa',
    work_intent: { kind: 'code' }, acceptance_text: '合并后上线验证；记录实际合并提交', acceptance_head: 'abc1234', acceptance_attempt: 2 });
  await seedAudit('a-merge-accept', 'w-merge', 'accept', 'emp-qa', 5, '独立 QA 通过，允许合并');
  await company.db.query(`CREATE acceptance_evidence CONTENT {
    task: $task, ac_id: 'AC-1', kind: 'machine', sha: 'abc1234', attempt: 2, evidence_type: 'ci-run',
    source: { provider: 'github-actions' }, verified: true, verifier: 'github-actions', actor: 'emp-eng',
    at: time::now(), criteria_version: 2, task_version: 4, digest: 'digest-current' };
    CREATE acceptance_evidence CONTENT {
    task: $task, ac_id: 'AC-1', kind: 'machine', sha: 'old0000', attempt: 1, evidence_type: 'ci-run',
    source: { provider: 'github-actions' }, verified: true, verifier: 'github-actions', actor: 'emp-eng',
    at: time::now() - 1h, criteria_version: 2, task_version: 3, digest: 'digest-old' };`, { task: new RecordId('task', 'w-merge') });

  // 待验证（prod_proj）：review + 结构化与原文冻结验收事实 + 历史退回。
  await seedTask({ id: 'w-review', project: 'prod_proj', state: 'review', version: 4, submitted_by: 'emp-eng', accepted_by: 'emp-qa',
    acceptance_head: 'def5678', acceptance_attempt: 1,
    acceptance_criteria: [{ id: 'AC-1', kind: 'machine', required: true, layer: 'ci', evidence: 'ci-run', verify: 'ci', description: 'PR head 的 CI 成功' }],
    acceptance_text: '冻结验收标准原文；独立复核通过' });
  await seedAudit('a-review-old', 'w-review', 'return', 'emp-qa', 2, '历史退回正文');

  // QA 退回裁决（prod_proj）：ready + 当前版本独立 QA 退回 + 敏感形状正文（必须脱敏）。
  await seedTask({ id: 'w-qa-return', project: 'prod_proj', state: 'ready', version: 6, submitted_by: 'emp-eng', accepted_by: 'emp-qa',
    acceptance_text: '退回后补充回归证据；不得代替独立 QA 通过' });
  await seedAudit('a-qa-return', 'w-qa-return', 'return', 'emp-qa', 6,
    '退回：缺少回归证据 Bearer abc.def-ghi sk-1234567890 https://user:password@example.invalid/x');

  // ready 队列（prod_proj）：现有冻结验收矩阵。
  await seedTask({ id: 'w-ready', project: 'prod_proj', state: 'ready', version: 2,
    acceptance_text: 'AC-T1 第一项冻结标准；AC-T2 第二项冻结标准' });

  // 在途租约与派工锁：不得当作可抢任务。
  await seedTask({ id: 'w-leased', project: 'prod_proj', state: 'ready', version: 1, current_employee: 'emp-eng', lease_expires_at: future() });
  await seedTask({ id: 'w-dispatching', project: 'prod_proj', state: 'ready', version: 1, dispatch_attempt: new RecordId('dispatch_attempt', 'disp-1') });

  // 其他项目（other_proj / self_proj）：不得跨 grant 泄露。
  await seedTask({ id: 'w-other', project: 'other_proj', state: 'ready', version: 1, acceptance_text: '其他项目机密验收' });
  await seedTask({ id: 'w-self', project: 'self_proj', state: 'ready', version: 3, acceptance_text: '自升级项目冻结标准' });

  // dev-prod 主体自己的租约任务（用于跨项目/岗位/任务绑定正负例）。
  await seedTask({ id: 't-dev', project: 'prod_proj', state: 'doing', version: 2, current_employee: 'emp-eng',
    lease_expires_at: future(), submitted_by: 'emp-eng' });
  await seedTask({ id: 't-other', project: 'other_proj', state: 'doing', version: 2, current_employee: 'emp-other',
    lease_expires_at: future(), submitted_by: 'emp-other' });
  await company.db.query("UPDATE $t SET delivery_id = 'del-fixture', fence = 1;", { t: new RecordId('task', 't-dev') });
  await company.db.query("UPDATE $t SET delivery_id = 'del-other', fence = 1;", { t: new RecordId('task', 't-other') });
}

async function tableCounts(): Promise<Record<string, number>> {
  const tables = ['task', 'audit', 'acceptance_evidence', 'company_meta', 'ops_audit', 'dispatch_attempt'];
  const out: Record<string, number> = {};
  for (const table of tables) {
    const [rows] = await company.db.query<[Array<{ n?: number }>]>(`SELECT count() AS n FROM ${table} GROUP ALL;`, {});
    out[table] = rows?.[0]?.n ?? 0;
  }
  return out;
}

beforeAll(async () => {
  if (process.env.RUN_COORDINATION_FORK_TESTS !== '1') return;
  installNodeHost();
  const { publicKey, privateKey: secret } = await generateKeyPair('RS256', { extractable: true });
  privateKey = secret; kid = 'mcp-scopes-fixture';
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  jwksServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ keys: [jwk] }) });
  jwksPort = jwksServer.port!;
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
  dbPort = probe.port!; probe.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'mcp-scopes-fork-'));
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

run('真实 HTTP/JSON-RPC handshake、三 alias 与三 scope tools/list 裁剪、旧 company.work 兼容', async () => {
  const selfToken = await tokenFor(SUB_SELF, 'openid company.self_upgrade');
  const iterateToken = await tokenFor(SUB_SELF, 'openid product.iterate');
  const opsToken = await tokenFor(SUB_SELF, 'openid product.ops');
  const legacyToken = await tokenFor(SUB_SELF, 'openid company.work');
  const selfAliasToken = await tokenForPath('/api/mcp/self-upgrade', SUB_SELF, 'openid company.self_upgrade');
  const iterateAliasToken = await tokenForPath('/api/mcp/product-dev', SUB_SELF, 'openid product.iterate');
  const opsAliasToken = await tokenForPath('/api/mcp/product-ops', SUB_SELF, 'openid product.ops');

  for (const [path, token, scope] of [
    ['/api/mcp', selfToken, 'company.self_upgrade'],
    ['/api/mcp/self-upgrade', selfAliasToken, 'company.self_upgrade'],
    ['/api/mcp', iterateToken, 'product.iterate'],
    ['/api/mcp/product-dev', iterateAliasToken, 'product.iterate'],
    ['/api/mcp', opsToken, 'product.ops'],
    ['/api/mcp/product-ops', opsAliasToken, 'product.ops'],
  ] as const) {
    const init = await rpcHttp(path, token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    expect(init.status, path).toBe(200);
    expect((init.body.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo?.name).toBe('sck-company');
    const list = await rpcHttp(path, token, 'tools/list');
    expect(list.status, path).toBe(200);
    const names = toolNames(list.body);
    const expected = MCP_SCOPE_TOOLS[scope].filter((name) => !name.startsWith('docs_')).sort();
    expect(names, `${path} ${scope}`).toEqual(expected);
  }
  // 旧端点 company.work 工具清单保持 18 个旧工具，不含 work_next。
  const legacyList = await rpcHttp('/api/mcp', legacyToken, 'tools/list');
  expect(legacyList.status).toBe(200);
  expect(toolNames(legacyList.body)).toEqual(MCP_LEGACY_TOOLS.filter((name) => !name.startsWith('docs_')).sort());
  expect(toolNames(legacyList.body)).not.toContain('work_next');

  // 别名/scope 不匹配、精确 audience 与未知/无授权：显式、保守。
  for (const [path, token, status] of [
    ['/api/mcp/product-ops', await tokenForPath('/api/mcp/product-ops', SUB_SELF, 'openid product.iterate'), 403],
    ['/api/mcp/product-dev', await tokenForPath('/api/mcp/product-dev', SUB_SELF, 'openid product.ops'), 403],
    ['/api/mcp/self-upgrade', await tokenForPath('/api/mcp/self-upgrade', SUB_SELF, 'openid product.iterate'), 403],
    ['/api/mcp/product-ops', legacyToken, 401],
    ['/api/mcp/product-dev', legacyToken, 401],
    ['/api/mcp/product-ops', await tokenForPath('/api/mcp/product-ops', SUB_SELF, 'openid company.work'), 403],
    ['/api/mcp/product-dev', await tokenForPath('/api/mcp/product-dev', SUB_SELF, 'openid company.work'), 403],
    // 规范 aud 令牌不能用于别名；别名 aud 令牌不能用于规范端点（不宽泛接受）。
    ['/api/mcp/product-dev', iterateToken, 401],
    ['/api/mcp/product-ops', opsToken, 401],
    ['/api/mcp/self-upgrade', selfToken, 401],
    ['/api/mcp', iterateAliasToken, 401],
    ['/api/mcp', opsAliasToken, 401],
    ['/api/mcp', await tokenFor(SUB_SELF, 'openid'), 401],
    ['/api/mcp', await tokenFor(SUB_SELF, 'openid unknown.scope'), 401],
    ['/api/mcp', await tokenFor(SUB_SELF, 'product.ops', `${origin}/api/mcp/product-ops`), 401],
    ['/api/mcp/product-ops', undefined, 401],
  ] as const) {
    const result = await rpcHttp(path, token, 'tools/list');
    expect(result.status, `${path} ${token ? 'token' : 'none'}`).toBe(status);
  }
});

run('直接调用未列出工具被拒绝；旧端点行为与既有权限仍执行', async () => {
  const selfToken = await tokenFor(SUB_SELF, 'company.self_upgrade');
  const iterateToken = await tokenFor(SUB_SELF, 'product.iterate');
  const opsToken = await tokenFor(SUB_SELF, 'product.ops');
  const legacyToken = await tokenFor(SUB_SELF, 'company.work');
  const selfAliasToken = await tokenForPath('/api/mcp/self-upgrade', SUB_SELF, 'company.self_upgrade');
  const iterateAliasToken = await tokenForPath('/api/mcp/product-dev', SUB_SELF, 'product.iterate');
  const opsAliasToken = await tokenForPath('/api/mcp/product-ops', SUB_SELF, 'product.ops');
  const cases: Array<[string, string, string, Record<string, unknown>]> = [
    ['/api/mcp/product-ops', opsAliasToken, 'task_submit', { taskId: 't-dev', summary: 'x'.repeat(30) }],
    ['/api/mcp/product-ops', opsAliasToken, 'coordination_progress', {}],
    ['/api/mcp/product-ops', opsAliasToken, 'docs_put', {}],
    ['/api/mcp/product-dev', iterateAliasToken, 'company_ops', { taskId: 't-dev', tool: 'ops_origin_status', args: {} }],
    ['/api/mcp/product-dev', iterateAliasToken, 'coordination_create', {}],
    ['/api/mcp/product-dev', iterateAliasToken, 'task_accept', { taskId: 't-dev', offer: crypto.randomUUID() }],
    ['/api/mcp/self-upgrade', selfAliasToken, 'task_accept', { taskId: 't-dev', offer: crypto.randomUUID() }],
    ['/api/mcp', legacyToken, 'work_next', {}],
  ];
  for (const [path, token, name, args] of cases) {
    const { status, body } = await callTool(path, token, name, args);
    expect(status, `${path} ${name}`).toBe(200);
    expect(rejected(body), `${path} ${name}`).toBe(true);
  }
  // 停用主体即使 tools/list 可见，调用仍被拒绝。
  const disabled = await tokenFor(SUB_DISABLED, 'product.iterate');
  expect(rejected((await callTool('/api/mcp', disabled, 'work_next')).body)).toBe(true);
  expect(rejected((await callTool('/api/mcp', disabled, 'task_current')).body)).toBe(true);
});

run('项目/岗位/任务/代码权越权仍按既有 grant 与任务绑定拒绝，alias 不能绕过', async () => {
  const selfAliasToken = await tokenForPath('/api/mcp/self-upgrade', SUB_SELF, 'company.self_upgrade');
  // 自升级主体在 prod_proj 无 codeProjects（codeProjects 仅 self_proj）→ 代码工单越权拒绝。
  const codeDenied = await callTool('/api/mcp/self-upgrade', selfAliasToken, 'coordination_create', {
    project: 'prod_proj', title: '越权代码工单', context: '合成越权测试', executorRole: 'engineering', reviewerRole: 'qa',
    requirement: '范围', acceptanceText: '自测标准', code: true, requestKey: crypto.randomUUID(),
  });
  expect(rejected(codeDenied.body)).toBe(true);
  // 岗位越权：grant 不含 product → 拒绝。
  const roleDenied = await callTool('/api/mcp/self-upgrade', selfAliasToken, 'coordination_create', {
    project: 'self_proj', title: '越权岗位工单', context: '合成岗位测试', executorRole: 'product', reviewerRole: 'qa', requestKey: crypto.randomUUID(),
  });
  expect(rejected(roleDenied.body)).toBe(true);
  // 项目越权：other_proj 不在 grant → 拒绝。
  const projectDenied = await callTool('/api/mcp/self-upgrade', selfAliasToken, 'coordination_create', {
    project: 'other_proj', title: '越权项目工单', context: '合成项目测试', executorRole: 'engineering', reviewerRole: 'qa', requestKey: crypto.randomUUID(),
  });
  expect(rejected(projectDenied.body)).toBe(true);

  // 任务绑定：dev-prod 只允许本身份 provider 的租约任务；换 alias 不改变结果。
  const devToken = await tokenFor(SUB_DEV, 'product.iterate');
  const devAliasToken = await tokenForPath('/api/mcp/product-dev', SUB_DEV, 'product.iterate');
  for (const [path, token] of [['/api/mcp', devToken], ['/api/mcp/product-dev', devAliasToken]] as const) {
    const own = await callTool(path, token, 'task_context', { taskId: 't-dev' });
    expect(toolResult(own.body)?.isError, `${path} own`).not.toBe(true);
    expect(JSON.stringify(toolResult(own.body)?.structuredContent)).not.toContain('/home/');
    const other = await callTool(path, token, 'task_context', { taskId: 't-other' });
    expect(rejected(other.body), `${path} other`).toBe(true);
  }
  // 无 grant 的 iterate 主体不能借 work_next 读任何项目任务。
  const devNext = await workNext('/api/mcp/product-dev', devAliasToken);
  expect(devNext.data?.status).toBe('idle');
  expect(devNext.data?.unknowns).toContain('project_grant_unknown');
  expect(JSON.stringify(devNext.data)).not.toContain('w-other');
});

run('work_next：优先级、QA 退回脱敏裁决正文、证据当前/历史、冻结矩阵、租约保护、跨项目隔离', async () => {
  const token = await tokenFor(SUB_PROD, 'product.iterate');
  const aliasToken = await tokenForPath('/api/mcp/product-dev', SUB_PROD, 'product.iterate');
  const viaBase = await workNext('/api/mcp', token);
  const viaAlias = await workNext('/api/mcp/product-dev', aliasToken);
  expect(viaBase.status).toBe(200);
  expect(toolResult(viaBase.body)?.isError).not.toBe(true);
  expect(viaAlias.data).toEqual(viaBase.data);
  const data = viaBase.data!;
  expect(data.status).toBe('actionable');
  const queue = data.queue as Array<Record<string, unknown>>;
  expect(queue.map((item) => [item.taskId, item.priority])).toEqual([
    ['w-merge', 'merge_pending'],
    ['w-review', 'verification_pending'],
    ['w-qa-return', 'qa_return_adjudication'],
    ['w-ready', 'ready_task'],
  ]);
  expect((data.next as Record<string, unknown>).taskId).toBe('w-merge');
  // 待合并：合并状态 unknown，证据当前/历史按 attempt/sha 分列，裁决正文已脱敏。
  const merge = queue[0]!;
  expect(merge.mergeStatus).toMatchObject({ status: 'unknown' });
  expect(merge.evidence).toMatchObject({ status: 'available', currentCount: 1, historicalCount: 1 });
  expect(String(merge.prompt)).toContain('待合并');
  expect(String(merge.prompt)).toContain('合并状态 unknown');
  // 待验证：结构化 + 原文冻结验收矩阵；历史退回保留 current=false。
  const review = queue[1]!;
  expect((review.acceptanceMatrix as Record<string, unknown>).status).toBe('available');
  expect(JSON.stringify(review.acceptanceMatrix)).toContain('AC-1');
  expect(JSON.stringify(review.acceptanceMatrix)).toContain('AC-T1');
  const reviewDecisions = review.decisions as Array<Record<string, unknown>>;
  expect(reviewDecisions[0]).toMatchObject({ verdict: 'qa_return', current: false, textStatus: 'available' });
  // QA 退回裁决：独立 QA 来源、current、正文脱敏。
  const returned = queue[2]!;
  const decisions = returned.decisions as Array<Record<string, unknown>>;
  expect(decisions[0]).toMatchObject({ verdict: 'qa_return', source: 'independent_qa', independentQa: true, current: true, textStatus: 'available' });
  expect(String(decisions[0]!.text)).toContain('缺少回归证据');
  const returnedJson = JSON.stringify(returned);
  expect(returnedJson).not.toContain('abc.def-ghi');
  expect(returnedJson).not.toContain('sk-1234567890');
  expect(returnedJson).not.toContain('password');
  expect(returnedJson).toContain('https://[redacted]@example.invalid/x');
  expect(String(returned.prompt)).toContain('QA 退回');
  // ready 队列：现有冻结验收矩阵（原文条目），不凭空生成。
  const ready = queue[3]!;
  expect((ready.acceptanceMatrix as Record<string, unknown>).status).toBe('available');
  expect(JSON.stringify(ready.acceptanceMatrix)).toContain('AC-T1 第一项冻结标准');
  expect(JSON.stringify(ready.acceptanceMatrix)).toContain('AC-T2 第二项冻结标准');
  expect(String(ready.prompt)).toContain('ready 队列');
  // 在途租约/派工锁不作为可抢项；跨项目任务不出现。
  expect(data.excluded).toEqual([
    { taskId: 'w-dispatching', reason: 'dispatch_attempt_pending' },
    { taskId: 'w-leased', reason: 'active_employee_lease' },
  ]);
  expect(returnedJson).not.toContain('w-other');
  expect(returnedJson).not.toContain('w-self');
  expect(JSON.stringify(data)).not.toContain('其他项目机密验收');
  expect(JSON.stringify(data)).not.toContain('自升级项目冻结标准');

  // 另一 grant 主体（self_proj + prod_proj）可见两个项目，但 codeProjects 仅 self_proj 仍执行。
  const selfAliasToken = await tokenForPath('/api/mcp/self-upgrade', SUB_SELF, 'company.self_upgrade');
  const selfNext = await workNext('/api/mcp/self-upgrade', selfAliasToken);
  const selfQueue = selfNext.data!.queue as Array<{ taskId: string }>;
  expect(selfQueue.map((item) => item.taskId)).toContain('w-self');
  expect(selfQueue.map((item) => item.taskId)).not.toContain('w-other');
  expect(JSON.stringify(selfNext.data)).not.toContain('其他项目机密验收');

  // 空项目 grant → idle；无任务不编造。
  const emptyToken = await tokenForPath('/api/mcp/product-ops', SUB_EMPTY, 'product.ops');
  const empty = await workNext('/api/mcp/product-ops', emptyToken);
  expect(empty.data?.status).toBe('idle');
  expect(empty.data?.next).toBeNull();
  expect(empty.data?.queue).toEqual([]);
});

run('work_next 默认只读：相同快照重复读取结果一致且不改任务/审计/证据/company_meta；claim=true 拒绝且无业务写入', async () => {
  const token = await tokenForPath('/api/mcp/product-ops', SUB_PROD, 'product.ops');
  const before = await tableCounts();
  const first = await workNext('/api/mcp/product-ops', token);
  const second = await workNext('/api/mcp/product-ops', token);
  expect(first.data).toEqual(second.data);
  expect(first.data?.claim).toMatchObject({ supported: false, requested: false, applied: false });
  const afterRead = await tableCounts();
  expect(afterRead.task).toBe(before.task);
  expect(afterRead.audit).toBe(before.audit);
  expect(afterRead.acceptance_evidence).toBe(before.acceptance_evidence);
  expect(afterRead.company_meta).toBe(before.company_meta);
  expect(afterRead.dispatch_attempt).toBe(before.dispatch_attempt);
  // 仅沿用既有每调用 ops_audit 审计（两次成功读取各一条）。
  expect(afterRead.ops_audit).toBe(before.ops_audit + 2);

  const claimed = await workNext('/api/mcp/product-ops', token, { claim: true });
  expect(claimed.result?.isError).toBe(true);
  expect(JSON.stringify(claimed.body)).toContain('claim');
  const afterClaim = await tableCounts();
  expect(afterClaim.task).toBe(before.task);
  expect(afterClaim.audit).toBe(before.audit);
  expect(afterClaim.acceptance_evidence).toBe(before.acceptance_evidence);
  expect(afterClaim.company_meta).toBe(before.company_meta);
  expect(afterClaim.dispatch_attempt).toBe(before.dispatch_attempt);
  expect(afterClaim.ops_audit).toBe(before.ops_audit + 3);

  // 任务/租约字段逐项未变。
  const [leased] = await company.db.query<[Array<Record<string, unknown>>]>('SELECT state, version, current_employee, lease_expires_at, delivery_id, fence FROM $t;',
    { t: new RecordId('task', 'w-leased') });
  expect(leased?.[0]).toMatchObject({ state: 'ready', version: 1, current_employee: 'emp-eng', fence: 0 });
  expect(leased?.[0]?.delivery_id ?? null).toBeNull();
  expect(Number(leased?.[0]?.lease_expires_at)).toBeGreaterThan(Math.floor(Date.now() / 1000));
});
