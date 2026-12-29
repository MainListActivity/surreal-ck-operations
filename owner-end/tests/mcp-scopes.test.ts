/**
 * v0.13.147 单 MCP 三场景 scope / 三薄路径别名 / work_next 的隔离单测：
 * 脚本化数据库替身（仿照 company-mcp.test.ts），不访问网络、不读环境。
 * 真实公司 DB fork + 实际 HTTP/MCP 服务见 owner-end/tests/mcp-scopes.fork.test.ts。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import { fakeSessions, keyFixture, signToken, testConfig, type FakeCall, type KeyFixture } from './_support.ts';
import worker from '../src/worker.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { MCP_LEGACY_TOOLS, MCP_SCOPE_TOOLS, resolveMcpAccess } from '../../src/mcp-scopes.ts';
// v0.13.150：repo_access 仅 self_upgrade/iterate；v0.13.152：verify_auth_ticket/cloud_diagnose 进三场景。

const ORIGIN = 'https://company.test.invalid';
const RESOURCE = `${ORIGIN}/api/mcp`;
const SUB = 'scope-sub';
const NOW = new Date('2030-01-01T00:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const LEASE = NOW_SECONDS + 3600;
const cfg = testConfig();
let KEY: KeyFixture;

const PRINCIPAL = { sub: SUB, providers: ['devin-cloud'], label: '场景主体', enabled: true };
const GRANT = { subject: SUB, enabled: true, projects: ['ops'], tasks: [], roles: ['engineering'], codeProjects: [] };

interface Shape {
  principals?: unknown[];
  grant?: unknown;
  tasks?: Array<Record<string, unknown>>;
  decisions?: Array<Record<string, unknown>>;
  evidence?: Array<Record<string, unknown>>;
}

function scopeDb(shape: Shape = {}) {
  const { db, calls } = fakeDbFor(shape);
  return { db, calls };
}

function fakeDbFor(shape: Shape) {
  const calls: FakeCall[] = [];
  const grantId = new RecordId('company_meta', `coordination:grant:${SUB}`);
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      calls.push({ sql, vars });
      if (sql.includes('FROM $record') && sql.includes('principals')) return [[{ principals: shape.principals ?? [] }]];
      if (sql.includes('FROM task WHERE state')) return [shape.tasks ?? []];
      if (sql.includes('FROM audit WHERE task IN')) return [shape.decisions ?? []];
      if (sql.includes('FROM acceptance_evidence WHERE task IN')) return [shape.evidence ?? []];
      return [[]];
    },
    async select(id: RecordId) {
      if (String(id) === String(grantId)) return shape.grant ?? null;
      return null;
    },
    async close() { return undefined; },
  };
  return { db: db as unknown as Surreal, calls };
}

function deps(db: Surreal): McpDeps {
  return { cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0 };
}

async function token(scope: string, audience = RESOURCE, claims: Record<string, unknown> = {}): Promise<string> {
  KEY ??= await keyFixture();
  return signToken(KEY, { sub: SUB, ac: 'agent', scope, ...claims }, { audience });
}

function rpc(path: string, method: string, params?: unknown, id = 1): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
}

function authed(request: Request, token: string): Request {
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${token}`);
  return new Request(request, { headers });
}

async function rpcCall(path: string, tokenValue: string, method: string, params?: unknown, db?: Surreal, shape?: Shape) {
  const store = db ?? scopeDb(shape).db;
  const response = await handleCompanyMcp(authed(rpc(path, method, params), tokenValue), deps(store));
  const body = await response.json() as Record<string, unknown>;
    return { status: response.status, body };
}

function toolNames(body: Record<string, unknown>): string[] {
  return ((body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((tool) => tool.name).sort();
}

function toolResult(body: Record<string, unknown>) {
  return body.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> } | undefined;
}

function rejected(body: Record<string, unknown>): boolean {
  if (body.error !== undefined) return true;
  const result = toolResult(body);
  return result?.isError === true;
}

describe('v0.13.147 Scope → 工具清单矩阵与解析规则', () => {
  test('纯解析：旧 company.work 保持旧全量且不含 work_next；场景取交集不并集', () => {
    const legacy = resolveMcpAccess(['openid', 'company.work'], '/api/mcp');
    expect(legacy.mode).toBe('legacy');
    expect(legacy.allowedTools).toBeUndefined();

    const iterate = resolveMcpAccess(['openid', 'product.iterate'], '/api/mcp');
    expect(iterate.mode).toBe('scenario');
    expect([...iterate.allowedTools!].sort()).toEqual([...MCP_SCOPE_TOOLS['product.iterate']].sort());
    expect(iterate.allowedTools!.has('work_next')).toBe(true);
    expect(iterate.allowedTools!.has('repo_access')).toBe(true);
    expect(iterate.allowedTools!.has('verify_auth_ticket')).toBe(true);
    expect(iterate.allowedTools!.has('cloud_diagnose')).toBe(true);
    expect(iterate.allowedTools!.has('company_ops')).toBe(false);
    expect(iterate.allowedTools!.has('coordination_create')).toBe(false);

    const selfUpgrade = resolveMcpAccess(['company.self_upgrade'], '/api/mcp');
    expect(selfUpgrade.allowedTools!.has('repo_access')).toBe(true);
    expect(selfUpgrade.allowedTools!.has('verify_auth_ticket')).toBe(true);
    expect(selfUpgrade.allowedTools!.has('cloud_diagnose')).toBe(true);

    const ops = resolveMcpAccess(['product.ops'], '/api/mcp');
    expect(ops.allowedTools!.has('work_next')).toBe(true);
    expect(ops.allowedTools!.has('company_ops')).toBe(true);
    expect(ops.allowedTools!.has('task_submit')).toBe(false);
    expect(ops.allowedTools!.has('docs_put')).toBe(false);
    expect(ops.allowedTools!.has('repo_access')).toBe(false);
    expect(ops.allowedTools!.has('verify_auth_ticket')).toBe(true);
    expect(ops.allowedTools!.has('cloud_diagnose')).toBe(true);

    const both = resolveMcpAccess(['product.iterate', 'product.ops'], '/api/mcp');
    expect([...both.allowedTools!].sort()).toEqual([
      'cloud_diagnose', 'company_job', 'company_landscape', 'device_verify', 'docs_get', 'docs_search',
      'task_context', 'task_current', 'verify_auth_ticket', 'work_next',
    ]);
    expect(both.allowedTools!.has('repo_access')).toBe(false);

    const mixedLegacy = resolveMcpAccess(['company.work', 'product.ops'], '/api/mcp');
    expect(mixedLegacy.mode).toBe('scenario');
    expect(mixedLegacy.allowedTools!.has('work_next')).toBe(true);
    expect(mixedLegacy.allowedTools!.has('company_ops')).toBe(true);
    expect(mixedLegacy.allowedTools!.has('task_accept')).toBe(false);
    expect(mixedLegacy.allowedTools!.has('repo_access')).toBe(false);
    expect(mixedLegacy.allowedTools!.has('verify_auth_ticket')).toBe(true);
    expect(mixedLegacy.allowedTools!.has('cloud_diagnose')).toBe(true);

    const legacyOnly = resolveMcpAccess(['company.work'], '/api/mcp');
    expect(legacyOnly.mode).toBe('legacy');
    expect(MCP_LEGACY_TOOLS.includes('repo_access')).toBe(false);
    expect(MCP_LEGACY_TOOLS.includes('verify_auth_ticket')).toBe(false);
    expect(MCP_LEGACY_TOOLS.includes('cloud_diagnose')).toBe(false);
  });

  test('路径别名各自独立资源标识与精确 audience；scope/路径不匹配保守拒绝', async () => {
    const iterateAlias = await token('openid product.iterate', `${ORIGIN}/api/mcp/product-dev`);
    const opsAlias = await token('openid product.ops', `${ORIGIN}/api/mcp/product-ops`);
    const selfAlias = await token('openid company.self_upgrade', `${ORIGIN}/api/mcp/self-upgrade`);
    const iterateBase = await token('openid product.iterate');
    const opsBase = await token('openid product.ops');
    const legacy = await token('openid company.work');
    const store = scopeDb({ principals: [PRINCIPAL], grant: GRANT }).db;
    expect((await rpcCall('/api/mcp/product-dev', iterateAlias, 'tools/list', undefined, store)).status).toBe(200);
    expect((await rpcCall('/api/mcp/product-ops', opsAlias, 'tools/list', undefined, store)).status).toBe(200);
    expect((await rpcCall('/api/mcp/self-upgrade', selfAlias, 'tools/list', undefined, store)).status).toBe(200);
    // 显式 scope/路径不匹配 → 403，保守拒绝。
    expect((await rpcCall('/api/mcp/product-ops', await token('openid product.iterate', `${ORIGIN}/api/mcp/product-ops`), 'tools/list', undefined, store)).status).toBe(403);
    expect((await rpcCall('/api/mcp/product-dev', await token('openid product.ops', `${ORIGIN}/api/mcp/product-dev`), 'tools/list', undefined, store)).status).toBe(403);
    expect((await rpcCall('/api/mcp/self-upgrade', await token('openid product.iterate', `${ORIGIN}/api/mcp/self-upgrade`), 'tools/list', undefined, store)).status).toBe(403);
    // 精确 audience：规范 aud 令牌不能用于别名，别名 aud 令牌不能用于规范端点（不宽泛接受多受众）。
    expect((await rpcCall('/api/mcp/product-dev', iterateBase, 'tools/list', undefined, store)).status).toBe(401);
    expect((await rpcCall('/api/mcp/product-ops', opsBase, 'tools/list', undefined, store)).status).toBe(401);
    expect((await rpcCall('/api/mcp', iterateAlias, 'tools/list', undefined, store)).status).toBe(401);
    expect((await rpcCall('/api/mcp', opsAlias, 'tools/list', undefined, store)).status).toBe(401);
    // 旧 company.work 令牌不能借别名扩权：规范 aud 被精确 audience 拒绝；别名 aud + 旧 scope 403。
    expect((await rpcCall('/api/mcp/product-ops', legacy, 'tools/list', undefined, store)).status).toBe(401);
    const legacyAliasAud = await token('openid company.work', `${ORIGIN}/api/mcp/product-ops`);
    expect((await rpcCall('/api/mcp/product-ops', legacyAliasAud, 'tools/list', undefined, store)).status).toBe(403);
    // 规范端点存量场景令牌（aud 仍是 /api/mcp）保持可用。
    expect((await rpcCall('/api/mcp', await token('product.ops'), 'tools/list', undefined, store)).status).toBe(200);
  });

  test('无 scope / 未知 scope 仍 401；旧 company.work tools/list 保持 18 个旧工具（不含 work_next）', async () => {
    const store = scopeDb({ principals: [PRINCIPAL] }).db;
    for (const scope of ['openid', 'openid unknown.scope', 'company.self_upgrade_v2']) {
      const bad = await token(scope);
      expect((await rpcCall('/api/mcp', bad, 'tools/list', undefined, store)).status).toBe(401);
    }
    const legacy = await token('openid company.work');
    const { status, body } = await rpcCall('/api/mcp', legacy, 'tools/list', undefined, store);
    expect(status).toBe(200);
    const names = toolNames(body);
    expect(names).toEqual([
      'company_job', 'company_landscape', 'company_ops', 'task_accept', 'task_block', 'task_context', 'task_current', 'task_review', 'task_submit',
      'coordination_progress', 'coordination_seat', 'coordination_takeover', 'coordination_unblock', 'coordination_resolutions',
      'coordination_create', 'coordination_dispatch', 'coordination_return', 'coordination_task',
    ].sort());
    expect(names).toEqual(MCP_LEGACY_TOOLS.filter((name) => !name.startsWith('docs_')).sort());
    expect(names).not.toContain('work_next');
    expect(names).not.toContain('verify_auth_ticket');
    expect(names).not.toContain('cloud_diagnose');
  });

  test('三场景 tools/list 各自裁剪；组合多 scope 取交集', async () => {
    const store = scopeDb({ principals: [PRINCIPAL] }).db;
    const selfUpgrade = await token('company.self_upgrade');
    const iterate = await token('product.iterate');
    const ops = await token('product.ops');
    const combined = await token('product.iterate product.ops');
    const withoutDocs = (scope: keyof typeof MCP_SCOPE_TOOLS) => MCP_SCOPE_TOOLS[scope].filter((name) => !name.startsWith('docs_')).sort();
    expect(toolNames((await rpcCall('/api/mcp', selfUpgrade, 'tools/list', undefined, store)).body))
      .toEqual(withoutDocs('company.self_upgrade'));
    expect(toolNames((await rpcCall('/api/mcp', iterate, 'tools/list', undefined, store)).body))
      .toEqual(withoutDocs('product.iterate'));
    expect(toolNames((await rpcCall('/api/mcp', ops, 'tools/list', undefined, store)).body))
      .toEqual(withoutDocs('product.ops'));
    expect(toolNames((await rpcCall('/api/mcp', combined, 'tools/list', undefined, store)).body))
      .toEqual(['cloud_diagnose', 'company_job', 'company_landscape', 'device_verify', 'task_context', 'task_current', 'verify_auth_ticket', 'work_next']);
    // 别名同样裁剪默认场景，且不并集（别名使用各自精确 audience）。
    expect(toolNames((await rpcCall('/api/mcp/product-dev',
      await token('product.iterate', `${ORIGIN}/api/mcp/product-dev`), 'tools/list', undefined, store)).body))
      .toEqual(withoutDocs('product.iterate'));
    expect(toolNames((await rpcCall('/api/mcp/self-upgrade',
      await token('company.self_upgrade', `${ORIGIN}/api/mcp/self-upgrade`), 'tools/list', undefined, store)).body))
      .toEqual(withoutDocs('company.self_upgrade'));
  });

  test('直接调用未列出的工具也被拒绝（不只是隐藏 tools/list）', async () => {
    const store = scopeDb({ principals: [PRINCIPAL], grant: GRANT }).db;
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['product.ops', 'task_submit', { taskId: 't1', summary: 'x'.repeat(30) }],
      ['product.ops', 'coordination_progress', {}],
      ['product.ops', 'repo_access', { project: 'ops' }],
      ['product.iterate', 'company_ops', { taskId: 't1', tool: 'ops_origin_status', args: {} }],
      ['product.iterate', 'coordination_create', {}],
      ['product.iterate', 'task_accept', { taskId: 't1', offer: crypto.randomUUID() }],
      ['company.self_upgrade', 'task_accept', { taskId: 't1', offer: crypto.randomUUID() }],
      ['company.work', 'work_next', {}],
      ['company.work', 'repo_access', { project: 'ops' }],
      ['company.work', 'verify_auth_ticket', { project: 'ops' }],
      ['company.work', 'cloud_diagnose', { project: 'ops', action: 'health' }],
    ];
    for (const [scope, tool, args] of cases) {
      const value = await token(scope);
      const { status, body } = await rpcCall('/api/mcp', value, 'tools/call', { name: tool, arguments: args }, store);
      expect(status).toBe(200);
      expect(rejected(body), `${scope} → ${tool}`).toBe(true);
    }
  });

  test('实际 HTTP 路由：三个别名 discovery 原样；规范端点标准 401 头与兼容 metadata URI 可达', async () => {
    const env = testEnvForWorker() as never;
    const aliases: Array<[string, string]> = [
      ['/api/mcp/self-upgrade', 'company.self_upgrade'],
      ['/api/mcp/product-dev', 'product.iterate'],
      ['/api/mcp/product-ops', 'product.ops'],
    ];
    const canonicalResponse = await worker.fetch(new Request(`${ORIGIN}/api/mcp`, { method: 'POST' }), env);
    expect(canonicalResponse.status).toBe(401);
    expect(canonicalResponse.headers.get('www-authenticate'))
      .toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`);
    const canonicalMetadata = await worker.fetch(new Request(`${ORIGIN}/api/mcp/.well-known/oauth-protected-resource`), env);
    expect(canonicalMetadata.status).toBe(200);
    expect(await canonicalMetadata.json()).toEqual({
      resource: `${ORIGIN}/api/mcp`,
      authorization_servers: ['https://o.test.invalid/t/company'],
      scopes_supported: ['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops'],
      bearer_methods_supported: ['header'],
    });
    const standardCanonical = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`), env);
    expect(standardCanonical.status).toBe(200);
    expect(await standardCanonical.json()).toEqual(await (await worker.fetch(
      new Request(`${ORIGIN}/api/mcp/.well-known/oauth-protected-resource`), env)).json());

    const rootCanonical = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`), env);
    expect(rootCanonical.status).toBe(200);
    expect(await rootCanonical.json()).toEqual(await (await worker.fetch(new Request(`${ORIGIN}/api/mcp/.well-known/oauth-protected-resource`), env)).json());

    for (const [path, scope] of aliases) {
      const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method: 'POST' }), env);
      expect(response.status, path).toBe(401);
      const metadataUri = `${ORIGIN}/.well-known/oauth-protected-resource${path}`;
      expect(response.headers.get('www-authenticate'), path).toContain(`resource_metadata="${metadataUri}"`);
      const metadata = await worker.fetch(new Request(metadataUri), env);
      expect(metadata.status, metadataUri).toBe(200);
      const metadataBody = await metadata.json();
      expect(metadataBody, metadataUri).toEqual({
        resource: `${ORIGIN}${path}`,
        issuer: 'https://o.test.invalid/t/company',
        authorization_servers: ['https://o.test.invalid/t/company'],
        scopes_supported: [scope],
        bearer_methods_supported: ['header'],
      });
      // 兼容嵌套写法也可达（不对外宣告）。
      const nested = await worker.fetch(new Request(`${ORIGIN}${path}/.well-known/oauth-protected-resource`), env);
      expect(nested.status, path).toBe(200);
      expect(await nested.json()).toEqual(metadataBody);
    }
    const missing = await worker.fetch(new Request(`${ORIGIN}/api/mcp/not-an-alias`, { method: 'POST' }), env);
    expect(missing.status).toBe(404);
    for (const path of ['/.well-known/oauth-protected-resource/api/mcp/not-an-alias', '/.well-known/oauth-authorization-server', '/.well-known/other']) {
      const unknownMetadata = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { accept: 'text/html' } }), env);
      expect(unknownMetadata.status).toBe(404);
      expect(unknownMetadata.headers.get('content-type')).toContain('application/json');
      expect(await unknownMetadata.json()).toEqual({ error: 'Not Found' });
    }
  });
});

function testEnvForWorker() {
  return {
    ASSETS: { fetch: async () => new Response('asset') },
    IDP_ISSUER: 'https://o.test.invalid/t/company',
    IDP_JWKS_URL: 'https://o.test.invalid/t/company/jwks.json',
    CONSOLE_CLIENT_ID: 'console-client-id',
    COMPANY_DB_URL: 'wss://db.test.invalid/rpc',
    COMPANY_NS: 'company',
    COMPANY_DB: 'main',
    OWNER_SUBJECTS: 'owner-user',
  };
}

describe('v0.13.147 work_next 只读排序与事实边界', () => {
  const taskRow = (id: string, more: Record<string, unknown> = {}) => ({
    id: { id }, title: `工单 ${id}`, state: 'ready', version: 2, project: { id: 'ops' },
    executor_role: 'engineering', reviewer_role: 'qa', current_employee: null, lease_expires_at: null,
    dispatch_attempt: null, submitted_by: null, accepted_by: null, acceptance_head: null, acceptance_attempt: null,
    work_intent: null, acceptance_criteria: null, acceptance_text: null, ...more,
  });
  const auditRow = (id: string, task: string, action: string, version: number, evidence = '', actor = 'qa', at = '2030-01-01T00:00:00.000Z') => ({
    id: `audit:${id}`, task: new RecordId('task', task), action, actor: new RecordId('employee', actor), version, at, evidence,
  });

  test('优先级：待合并 → 待验证 → QA 退回裁决 → ready；每项带脱敏裁决正文、证据当前/历史与冻结矩阵', async () => {
    const shape: Shape = {
      principals: [PRINCIPAL], grant: GRANT,
      tasks: [
        taskRow('ready-1', { version: 3, acceptance_text: 'AC1 必须通过；AC2 必须可复跑' }),
        taskRow('qa-return', { version: 5, submitted_by: 'eng', acceptance_text: '冻结验收标准' }),
        taskRow('review-1', { version: 4, state: 'review', submitted_by: 'eng', accepted_by: 'qa', acceptance_head: 'abc1234', acceptance_attempt: 2,
          acceptance_criteria: [{ id: 'AC-1', kind: 'machine', required: true, layer: 'ci', evidence: 'ci-run', verify: 'ci', description: 'PR head 的 CI 成功' }] }),
        taskRow('merge-1', { version: 7, state: 'done', submitted_by: 'eng', accepted_by: 'qa', acceptance_head: 'abc1234', acceptance_attempt: 2,
          work_intent: { kind: 'code' }, acceptance_text: '合并后上线' }),
      ],
      decisions: [
        auditRow('ret', 'qa-return', 'return', 5, '退回：缺少回归证据，凭据 Bearer abc.def-ghi 与 sk-1234567890 已脱敏'),
        auditRow('acc', 'merge-1', 'accept', 7, '独立 QA 通过，可合并'),
        auditRow('old', 'review-1', 'return', 2, '旧版本退回（历史）'),
      ],
      evidence: [
        { id: 'acceptance_evidence:cur', task: new RecordId('task', 'review-1'), ac_id: 'AC-1', kind: 'machine', sha: 'abc1234', attempt: 2,
          evidence_type: 'ci-run', verified: true, verifier: 'github-actions', actor: 'eng', at: '2030-01-01T00:00:00Z', criteria_version: 2, task_version: 3, digest: 'd1' },
        { id: 'acceptance_evidence:old', task: new RecordId('task', 'review-1'), ac_id: 'AC-1', kind: 'machine', sha: 'old0000', attempt: 1,
          evidence_type: 'ci-run', verified: true, verifier: 'github-actions', actor: 'eng', at: '2029-12-31T00:00:00Z', criteria_version: 2, task_version: 2, digest: 'd2' },
      ],
    };
    const { db } = scopeDb(shape);
    const value = await token('product.iterate');
    const { status, body } = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    expect(status).toBe(200);
    const result = toolResult(body);
    expect(result?.isError).not.toBe(true);
    const data = result?.structuredContent as Record<string, unknown>;
    expect(data.status).toBe('actionable');
    expect((data.next as Record<string, unknown>).taskId).toBe('merge-1');
    expect((data.next as Record<string, unknown>).priority).toBe('merge_pending');
    expect((data.queue as Array<{ taskId: string; priority: string }>).map((item) => [item.taskId, item.priority])).toEqual([
      ['merge-1', 'merge_pending'], ['review-1', 'verification_pending'], ['qa-return', 'qa_return_adjudication'], ['ready-1', 'ready_task'],
    ]);
    // 待合并：合并状态 unknown，不编造；裁决正文已脱敏。
    expect((data.next as Record<string, unknown>).mergeStatus).toMatchObject({ status: 'unknown' });
    const mergePrompt = String((data.next as Record<string, unknown>).prompt);
    expect(mergePrompt).toContain('待合并');
    expect(mergePrompt).toContain('合并状态 unknown');
    // 待验证：证据当前/历史分列。
    const review = (data.queue as Array<Record<string, unknown>>)[1]!;
    expect(review.evidence).toMatchObject({ status: 'available', currentCount: 1, historicalCount: 1 });
    expect((review.acceptanceMatrix as Record<string, unknown>).status).toBe('available');
    expect(JSON.stringify(review.acceptanceMatrix)).toContain('AC-1');
    // QA 退回裁决：带脱敏正文（无原始凭据）与来源/当前状态。
    const returned = (data.queue as Array<Record<string, unknown>>)[2]!;
    expect(returned.priority).toBe('qa_return_adjudication');
    expect(JSON.stringify(returned)).not.toContain('abc.def-ghi');
    expect(JSON.stringify(returned)).not.toContain('sk-1234567890');
    const decisions = returned.decisions as Array<Record<string, unknown>>;
    expect(decisions[0]).toMatchObject({ verdict: 'qa_return', current: true, textStatus: 'available' });
    expect(String(decisions[0]!.text)).toContain('缺少回归证据');
    expect(String(returned.prompt)).toContain('QA 退回');
    // ready 队列：现有冻结矩阵条目，不凭空生成。
    const ready = (data.queue as Array<Record<string, unknown>>)[3]!;
    expect((ready.acceptanceMatrix as Record<string, unknown>).status).toBe('available');
    expect(JSON.stringify(ready.acceptanceMatrix)).toContain('AC-T1');
    expect(String(ready.prompt)).toContain('验收矩阵');
    // 默认不 claim、只读。
    expect(data.claim).toMatchObject({ supported: false, requested: false, applied: false });
  });

  test('在途租约与派工锁不作为可抢任务；仅这类任务时返回 idle', async () => {
    const shape: Shape = {
      principals: [PRINCIPAL], grant: GRANT,
      tasks: [
        taskRow('leased', { current_employee: 'eng-1', lease_expires_at: LEASE }),
        taskRow('dispatching', { dispatch_attempt: { id: 'dispatch_attempt:x' } }),
        taskRow('done-noncode', { state: 'done', version: 1 }),
      ],
    };
    const { db } = scopeDb(shape);
    const value = await token('product.ops', `${ORIGIN}/api/mcp/product-ops`);
    const { body } = await rpcCall('/api/mcp/product-ops', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    const data = toolResult(body)?.structuredContent as Record<string, unknown>;
    expect(data.status).toBe('idle');
    expect(data.next).toBeNull();
    expect(data.queue).toEqual([]);
    expect(data.excluded).toEqual([
      { taskId: 'dispatching', reason: 'dispatch_attempt_pending' },
      { taskId: 'leased', reason: 'active_employee_lease' },
    ]);
  });

  test('无 grant 返回 idle + project_grant_unknown，不查询任务也不猜项目', async () => {
    const { db, calls } = scopeDb({ principals: [PRINCIPAL], grant: null, tasks: [taskRow('secret-other')] });
    const value = await token('product.iterate');
    const { body } = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    const data = toolResult(body)?.structuredContent as Record<string, unknown>;
    expect(data.status).toBe('idle');
    expect(data.next).toBeNull();
    expect(data.scope).toMatchObject({ kind: 'none' });
    expect(data.unknowns).toContain('project_grant_unknown');
    expect(calls.some((call) => call.sql.includes('FROM task WHERE state'))).toBe(false);
    expect(JSON.stringify(data)).not.toContain('secret-other');
  });

  test('未登记/停用主体拒绝；范围由 grant 的 projects/tasks/roles 过滤条件限定', async () => {
    const { db, calls } = scopeDb({ principals: [{ ...PRINCIPAL, enabled: false }], grant: GRANT });
    const value = await token('product.ops');
    const denied = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    expect(rejected(denied.body)).toBe(true);
    expect(calls.some((call) => call.sql.includes('FROM task WHERE state'))).toBe(false);

    const allowed = scopeDb({ principals: [PRINCIPAL], grant: { ...GRANT, tasks: ['t-special'], codeProjects: ['ops'] }, tasks: [] });
    const ok = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, allowed.db);
    expect(toolResult(ok.body)?.isError).not.toBe(true);
    const query = allowed.calls.find((call) => call.sql.includes('FROM task WHERE state'));
    expect(query?.vars).toMatchObject({ roles: ['engineering'], tasks: ['t-special'] });
    expect((query?.vars.projects as RecordId[]).map(String)).toEqual(['project:ops']);
  });

  test('claim=true 显式不支持并拒绝，无任务/claim 写入；重复只读读取不写业务状态', async () => {
    const shape: Shape = { principals: [PRINCIPAL], grant: GRANT, tasks: [taskRow('ready-1')] };
    const { db, calls } = scopeDb(shape);
    const value = await token('product.ops');
    const claimed = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: { claim: true } }, db);
    expect(rejected(claimed.body)).toBe(true);
    expect(JSON.stringify(claimed.body)).toContain('claim');
    const writes = () => calls.filter((call) => /\b(UPDATE|DELETE|INSERT|UPSERT|REMOVE)\b/i.test(call.sql) ||
      (/\bCREATE\b/i.test(call.sql) && !call.sql.includes('CREATE ops_audit')));
    expect(writes()).toEqual([]);

    const first = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    const second = await rpcCall('/api/mcp', value, 'tools/call', { name: 'work_next', arguments: {} }, db);
    const a = toolResult(first.body)?.structuredContent as Record<string, unknown>;
    const b = toolResult(second.body)?.structuredContent as Record<string, unknown>;
    expect(a).toEqual(b);
    expect(writes()).toEqual([]);
    expect(calls.filter((call) => call.sql.includes('CREATE ops_audit')).length).toBeGreaterThanOrEqual(2);
  });
});
