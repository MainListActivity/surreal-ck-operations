/**
 * 公司 MCP 第一期（只读工具）：验签、主体登记、任务绑定、白名单与审计。
 * 密钥用本地密钥集（注入 keys），库会话用脚本化替身（仿照 gateway 测试），不访问网络、不读环境。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import {
  ISSUER, fakeDb, fakeSessions, keyFixture, signToken, testConfig, testEnv,
  type FakeCall, type KeyFixture,
} from './_support.ts';
import worker from '../src/worker.ts';
import { installLandscapeSource } from '../../src/landscape.ts';
import { installPrivateLandscapeReader } from '../../src/landscape-private-node.ts';
import { handleCompanyMcp, verifyMcpToken, type McpDeps } from '../src/mcp.ts';
import { authenticate } from '../src/auth/caller.ts';
import { HARD_OWNER_ONLY, matchesCommand } from '../../src/command-guard.ts';
import { runOwnerApi } from '../src/commands.ts';
import { InternalDocs, type DocsRepository } from '../src/knowledge/docs-service.ts';

const ORIGIN = 'https://company.test.invalid';
const RESOURCE = `${ORIGIN}/api/mcp`;
const SUB = 'devin-cloud-sub';
const EMPLOYEE = 'eng-1';
const NOW = new Date('2030-01-01T00:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const LEASE = NOW_SECONDS + 3600;

const cfg = testConfig();

/** 登记一条主体：sub + 允许的员工 provider。 */
const PRINCIPAL = { sub: SUB, providers: ['devin-cloud'], label: 'Devin Cloud', enabled: true };

interface DbShape {
  principals?: unknown[];
  task?: Record<string, unknown> | null;
  definition?: Record<string, unknown>;
  routeOpen?: boolean;
  employee?: Record<string, unknown> | null;
  /** query 响应：按 SQL 文本特征匹配。 */
  responses?: Array<[match: string, rows: unknown[]]>;
}

function mcpDb(shape: DbShape) {
  const docsReceipts=new Map<string,unknown>();
  const { db, calls } = fakeDb((sql, vars) => {
    if(sql.startsWith('RETURN [(array::len((SELECT VALUE id FROM route:')) return [shape.routeOpen === true];
    if(sql.startsWith('SELECT * FROM $task WHERE') && sql.includes('dot_offer.nonce')) return shape.routeOpen && shape.task ? [shape.task] : [];
    if(sql.startsWith('CREATE $rid CONTENT $ev')){docsReceipts.set(String(vars.rid),vars.ev);return [];}
    if(sql.includes('summary, reason FROM $rid'))return docsReceipts.has(String(vars.rid))?[docsReceipts.get(String(vars.rid))]:[];
    if (sql.includes('FROM $record') && sql.includes('principals')) return [{ principals: shape.principals ?? [] }];
    if (sql.includes('SET dot_accept = $accept')) {
      if (!shape.task || shape.task.dot_accept) return [];
      shape.task = {...shape.task,dot_accept:vars.accept};
      return [shape.task];
    }
    if (sql.includes('FROM $task')) {
      const t = shape.task;
      return t ? [{ current_employee: t.current_employee ?? null, lease_expires_at: t.lease_expires_at ?? null }] : [];
    }
    if (sql.includes('FROM protected_command')) return [];
    if (sql.includes('FROM agent_policy')) return [];
    if (sql.includes('FROM employee WHERE provider IN')) return shape.employee ? [{ id: { id: EMPLOYEE }, provider: shape.employee.provider }] : [];
    if (sql.includes('FROM task WHERE')) return shape.responses?.find(([m]) => sql.includes(m))?.[1] ?? [];
    if (sql.includes('FROM $job')) return shape.responses?.find(([m]) => sql.includes('FROM $job'))?.[1] ?? [];
    // 预算扣次与写结论的条件 UPDATE：默认视作命中（返回任务行并回写计数/结论）；用例可用
    // 'SET mcp_ops_used' / 'SET mcp_outcome' 响应把它改成未命中（[] → 重试后 conflict/租约已变化）。
    if (sql.includes('SET mcp_ops_used')) {
      const hit = shape.responses?.find(([m]) => sql.includes(m))?.[1] ?? [{ ok: true }];
      // 克隆回写，避免把扣次漏进共享的 LEASED_TASK 夹具。
      if (hit.length && shape.task) shape.task = { ...shape.task, mcp_ops_used: vars.next };
      return hit;
    }
    if (sql.includes('SET mcp_outcome')) {
      if (sql.includes('dot_accept.handle') && shape.task?.mcp_outcome) return [];
      const hit = shape.responses?.find(([m]) => sql.includes(m))?.[1] ?? [{ ok: true }];
      if (hit.length && shape.task) shape.task = { ...shape.task, mcp_outcome: vars.o };
      return hit;
    }
    for (const [match, rows] of shape.responses ?? []) if (sql.includes(match)) return rows;
    return [];
  });
  (db as { select?: unknown }).select = async (id: RecordId) => {
    const tb = String(id).split(':', 1)[0];
    if (tb === 'employee_def') return shape.definition ?? null;
    if (tb === 'task') return shape.task ?? null;
    if (tb === 'employee') return shape.employee ?? null;
    return null;
  };
  return { db, calls };
}

function deps(db: Surreal, extra: Partial<McpDeps> = {}): McpDeps {
  return { cfg, sessions: fakeSessions(db), keys: extra.keys ?? KEY.keys, now: () => NOW, waitMs: 0, ...extra };
}

let KEY: KeyFixture;

/** 有效 MCP 令牌：issuer=测试 IdP、audience=资源地址、scope 含 company.work。 */
async function mcpToken(claims: Record<string, unknown> = {}, audience = RESOURCE): Promise<string> {
  return signToken(KEY, { sub: SUB, ac: 'agent', scope: 'openid company.work', task: 't1', ...claims }, { audience });
}

function rpc(method: string, params?: unknown, id = 1): Request {
  return new Request(`${ORIGIN}/api/mcp`, {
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

async function callTool(token: string, db: Surreal, name: string, args: Record<string, unknown>, extra: Partial<McpDeps> = {}) {
  const response = await handleCompanyMcp(authed(rpc('tools/call', { name, arguments: args }), token), deps(db, extra));
  return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> };
}

/** tools/call 返回的 result 体（结构化错误或成功值）。 */
function resultOf(body: Record<string, unknown>) {
  return (body as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } }).result;
}

const LEASED_TASK = {
  title: '修理公司 MCP', state: 'doing', project: { id: 'ops' },
  discipline: 'backend', executor_role: 'engineering',
  requirement: '把公司 MCP 跑通', acceptance_text: '工具可查询',
  worktree: { branch: 'task/t1-mcp', path: '/home/secret/worktree' },
  current_employee: EMPLOYEE, lease_expires_at: LEASE,
  delivery_id: 'del-1', fence: 3,
};

const DENIED_AUDITS = (calls: FakeCall[]) =>
  calls.filter((call) => call.sql.includes('CREATE ops_audit') && call.vars.outcome === 'denied');

describe('公司 MCP 验签与元数据', () => {
  test('无 Bearer / 签名错 / issuer 错 / 控制台 audience / 缺 company.work / 过期 → 401 且带挑战头', async () => {
    KEY = await keyFixture();
    const { db } = mcpDb({});

    const unauthenticated = await handleCompanyMcp(rpc('tools/list'), deps(db));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/api/mcp/.well-known/oauth-protected-resource"`);

    const attacker = await keyFixture('other');
    const wrongKey = await signToken(attacker, { sub: SUB, scope: 'openid company.work' }, { audience: RESOURCE });
    const wrongIssuer = await signToken(KEY, { sub: SUB, scope: 'openid company.work' }, { issuer: 'https://evil.test', audience: RESOURCE });
    const consoleAudience = await mcpToken({}, cfg.idp.audience);
    const noScope = await mcpToken({ scope: 'openid' });
    const expired = await signToken(KEY, { sub: SUB, scope: 'openid company.work' }, { audience: RESOURCE, expiresIn: Math.floor(Date.now() / 1000) - 60 });

    for (const token of [wrongKey, wrongIssuer, consoleAudience, noScope, expired]) {
      const response = await handleCompanyMcp(authed(rpc('tools/list'), token), deps(db));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    }
  });

  test('verifyMcpToken 返回 sub、scopes、exp', async () => {
    const token = await mcpToken();
    const verified = await verifyMcpToken(token, cfg, RESOURCE, KEY.keys);
    expect(verified.sub).toBe(SUB);
    expect(verified.scopes).toContain('company.work');
    expect(verified.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    await expect(verifyMcpToken(token, cfg, 'https://other.test/api/mcp', KEY.keys)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  test('metadata 端点返回正确 resource 与 scopes', async () => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/mcp/.well-known/oauth-protected-resource`), testEnv());
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.scopes_supported).toEqual(['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops']);
    expect(body.bearer_methods_supported).toEqual(['header']);
  });

  test('MCP 令牌打 /api/cmd 的鉴权路径（authenticate）被拒', async () => {
    const token = await mcpToken();
    await expect(authenticate(new Request(`${ORIGIN}/api/cmd`, { headers: { authorization: `Bearer ${token}` } }), cfg, KEY.keys))
      .rejects.toMatchObject({ code: 'unauthorized' });
  });

  test('mcp.principal.* 在 HARD_OWNER_ONLY：员工与 agent 令牌永远不能改登记', () => {
    expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, 'mcp.principal.set'))).toBe(true);
    expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, 'mcp.principal.list'))).toBe(true);
  });
});

describe('公司 MCP 工具', () => {
  const boundDb = (overrides: Partial<DbShape> = {}) => mcpDb({
    principals: [PRINCIPAL],
    task: LEASED_TASK,
    employee: { provider: 'devin-cloud' },
    ...overrides,
  });

  test('tools/list 公开工具清单（含仅 Dot 可调用的 task_accept）', async () => {
    const token = await mcpToken();
    const { db } = boundDb();
    const response = await handleCompanyMcp(authed(rpc('tools/list'), token), deps(db));
    expect(response.status).toBe(200);
    const body = await response.json() as { result?: { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }> } };
    const create = body.result?.tools?.find(tool => tool.name === 'coordination_create')?.inputSchema;
    expect(create?.properties?.code).toMatchObject({ type: 'boolean' });
    expect(create?.required ?? []).not.toContain('code');
    expect(create?.properties?.codeRepoPath).toBeUndefined();
    expect(body.result?.tools?.map((tool) => tool.name).sort()).toEqual(
      ['company_job', 'company_landscape', 'company_ops', 'task_accept', 'task_block', 'task_context', 'task_current', 'task_review', 'task_submit',
        'coordination_progress', 'coordination_seat', 'coordination_takeover', 'coordination_unblock', 'coordination_resolutions',
        'coordination_create', 'coordination_dispatch', 'coordination_return', 'coordination_task'].sort());
  });

  test('协调席工具按人展示已观测与未知，不能把无观测当停工或把提交当质量', async () => {
    KEY ??= await keyFixture();
    const grant = { subject: SUB, enabled: true, projects: ['ops'], tasks: [], roles: ['engineering'] };
    const syntheticRows = [
      { id: 'task:work-a', state: 'doing', version: 1, current_employee: 'worker-a', lease_expires_at: 4_000_000_000, events: [], live: [] },
      { id: 'task:work-b', state: 'doing', version: 1, current_employee: 'worker-b', lease_expires_at: 4_000_000_000, events: [],
        live: [{ id: 'agent_activity:live-b', employee: 'worker-b', last_at: 1_800_000_000_000, state: 'running' }] },
      { id: 'task:review-a', state: 'review', version: 1, submitted_by: 'worker-a', events: [], live: [] },
      { id: 'task:waiting', state: 'ready', version: 1, events: [], live: [] },
    ];
    const { db } = mcpDb({ principals: [{ ...PRINCIPAL, providers: ['company-coordinator'] }],
      responses: [['FROM task WHERE state', syntheticRows]] });
    const select = db.select.bind(db);
    const grantId = new RecordId('company_meta', 'coordination:grant:' + SUB);
    (db as {select: (id: RecordId) => Promise<unknown>}).select = async (id) =>
      String(id) === String(grantId) ? grant : select(id);
    const reply = await callTool(await mcpToken(), db, 'coordination_progress', {});
    expect(reply.status).toBe(200);
    expect(resultOf(reply.body)?.isError).not.toBe(true);
    expect(resultOf(reply.body)?.structuredContent?.workforce).toMatchObject({
      basis: 'visible_tasks_only', efficiency: 'not_assessed', quality: 'not_assessed',
      people: [
        { employee: 'worker-a', held: 1, observed: 0, observationUnknown: 1, submittedAwaitingReview: 1,
          independentlyAccepted: 0, lastActivity: null },
        { employee: 'worker-b', held: 1, observed: 1, observationUnknown: 0, submittedAwaitingReview: 0,
          lastActivity: { taskId: 'work-b', eventId: 'agent_activity:live-b' } },
      ],
      openWithoutHolder: { none: 2, expired: 0, unknown: 0 },
    });
  });

  test('task_context 返回投影：分支/仓库/需求，不含本机路径与 secrets', async () => {
    const token = await mcpToken();
    const { db, calls } = boundDb({
      responses: [
        ['action IN $actions', [{ evidence: '提交说明', action: 'submit', at: 'x' }]],
        ['FROM project_env', []],
        ['FROM env_secret', []],
      ],
    });
    const { status, body } = await callTool(token, db, 'task_context', { taskId: 't1' });
    expect(status).toBe(200);
    const result = resultOf(body);
    expect(result?.isError).toBeFalsy();
    const value = result?.structuredContent as Record<string, unknown>;
    expect(value.taskId).toBe('t1');
    expect(value.branch).toBe('task/t1-mcp');
    expect(value.title).toBe('修理公司 MCP');
    expect(JSON.stringify(value)).not.toContain('/home/secret');
    expect(DENIED_AUDITS(calls)).toHaveLength(0);
    expect(calls.some((call) => call.sql.includes('CREATE ops_audit') && call.vars.outcome === 'ok' && call.vars.actor === EMPLOYEE)).toBe(true);
  });

  test('task_current 只列本身份任务', async () => {
    const token = await mcpToken();
    const { db } = boundDb({
      responses: [[
        'FROM task WHERE',
        [
          { id: { id: 't1' }, title: '我的', state: 'in_progress', project: { id: 'ops' }, current_employee: EMPLOYEE, lease_expires_at: LEASE },
          { id: { id: 't2' }, title: '别人的', state: 'in_progress', current_employee: 'eng-9', lease_expires_at: LEASE },
        ],
      ]],
    });
    const { body } = await callTool(token, db, 'task_current', {});
    const value = resultOf(body)?.structuredContent as { tasks: Array<{ taskId: string; leaseExpiresAt: number }> };
    expect(value.tasks.map((task) => task.taskId)).toEqual(['t1']);
    expect(value.tasks[0]?.leaseExpiresAt).toBe(LEASE);
  });

  test('company_landscape 结果与 landscape.get 一致', async () => {
    installLandscapeSource(() => ({ version: 1, updatedAt: 'synthetic', rules: [],
      hosts: [{id:'sample',kind:'vps',baselineUnits:[]}],
      repos: [{id:'sample',github:'example/demo',purpose:'test',status:'active'}],
      services: [{id:'a',repo:'sample',host:'sample',kind:'systemd',unit:'example.service',deploy:'sample',rollback:'sample',status:'active'}] }));
    try {
      const token = await mcpToken();
      const { db } = boundDb();
      const { body } = await callTool(token, db, 'company_landscape', {});
      const value = resultOf(body)?.structuredContent as { landscape: { hosts: unknown[] }; observations: unknown[] };
      expect(value.landscape.hosts.length).toBeGreaterThan(0);
      expect(value.observations).toEqual([]);
    } finally { installPrivateLandscapeReader(); }
  });

  test('company_ops 白名单工具入队：actor=current_employee、task 正确，超时 pending', async () => {
    const token = await mcpToken();
    const { db, calls } = boundDb();
    const { body } = await callTool(token, db, 'company_ops', { taskId: 't1', tool: 'ops_origin_status', args: {} });
    const value = resultOf(body)?.structuredContent as { pending?: boolean; jobId?: string };
    expect(value.pending).toBe(true);
    expect(value.jobId).toBeTypeOf('string');
    const enqueue = calls.find((call) => call.sql.includes('CREATE $job'));
    expect(enqueue).toBeDefined();
    expect(enqueue?.vars.content).toMatchObject({ command: 'ops_origin_status', actor_kind: 'agent', actor: EMPLOYEE });
  });

  test('company_ops 白名单扩展：ops_origin_logs、ops_health 与 ops_oci 可入队作业', async () => {
    const token = await mcpToken();
    for (const tool of ['ops_origin_logs', 'ops_origin_backup_summary', 'ops_health', 'ops_oci']) {
      const { db, calls } = boundDb();
      const args = tool === 'ops_oci' ? { argv: ['os', 'ns', 'get'] } : {};
      const { body } = await callTool(token, db, 'company_ops', { taskId: 't1', tool, args });
      const value = resultOf(body)?.structuredContent as { pending?: boolean; jobId?: string };
      expect(value.pending, tool).toBe(true);
      const enqueue = calls.find((call) => call.sql.includes('CREATE $job'));
      expect(enqueue?.vars.content).toMatchObject({ command: tool, actor_kind: 'agent', actor: EMPLOYEE });
    }
  });

  test('未登记 sub 与 enabled=false → forbidden（令牌有效）', async () => {
    const token = await mcpToken();
    for (const principals of [[], [{ ...PRINCIPAL, enabled: false }]]) {
      const { db, calls } = boundDb({ principals });
      const { body } = await callTool(token, db, 'task_context', { taskId: 't1' });
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
      expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
    }
  });

  test('任务无租约 / 租约过期 / 持有者 provider 不在主体 providers → forbidden', async () => {
    const token = await mcpToken();
    const cases: Array<Partial<DbShape>> = [
      { task: { ...LEASED_TASK, current_employee: null } },
      { task: { ...LEASED_TASK, lease_expires_at: NOW_SECONDS - 1 } },
      { employee: { provider: 'grok-bot' } },
      { employee: null },
      { task: null },
    ];
    for (const shape of cases) {
      const { db, calls } = boundDb(shape);
      const { body } = await callTool(token, db, 'task_context', { taskId: 't1' });
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
      expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
    }
  });

  test('company_ops 非白名单工具 → forbidden 且不入队', async () => {
    const token = await mcpToken();
    for (const tool of ['ops_test_fixture_ready', 'host.exec']) {
      const { db, calls } = boundDb();
      const { body } = await callTool(token, db, 'company_ops', { taskId: 't1', tool });
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
      expect(calls.some((call) => call.sql.includes('CREATE $job'))).toBe(false);
      expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
    }
  });

  test('company_job 查别的 provider 员工的作业 → forbidden', async () => {
    const token = await mcpToken();
    const { db, calls } = boundDb({
      employee: { provider: 'grok-bot' },
      responses: [['FROM $job', [{ actor_kind: 'agent', actor: 'eng-9', command: 'ops_origin_status', state: 'done' }]]],
    });
    const { body } = await callTool(token, db, 'company_job', { jobId: 'job-1' });
    const result = resultOf(body);
    expect(result?.isError).toBe(true);
    expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
    expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
  });

  test('company_job 别 provider 员工即使持有有效租约 → 仍 forbidden 且写 denied 审计', async () => {
    const token = await mcpToken();
    const { db, calls } = boundDb({
      employee: { provider: 'grok-bot' },
      responses: [
        ['FROM $job', [{ id: 'job-1', actor_kind: 'agent', actor: 'eng-9', command: 'ops_origin_status', state: 'done' }]],
        // 若回落到“任意持租约员工”判定，这一行会放行；现在只认 provider，必须仍拒绝。
        ['current_employee FROM task', [{ current_employee: 'eng-9' }]],
      ],
    });
    const { body } = await callTool(token, db, 'company_job', { jobId: 'job-1' });
    const result = resultOf(body);
    expect(result?.isError).toBe(true);
    expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
    expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
  });

  test('company_job 查本身份员工的作业 → 只返回投影字段', async () => {
    const token = await mcpToken();
    const { db } = boundDb({
      responses: [['FROM $job', [{
        id: 'job-1', actor_kind: 'agent', actor: EMPLOYEE, command: 'ops_origin_status', state: 'done',
        result: '{"ok":true}', input: '{"secret":1}', runner: 'vps-1',
        task: new RecordId('task', 't1'), created_at: '2030-01-01T00:00:00Z', finished_at: '2030-01-01T00:01:00Z',
      }]]],
    });
    const { body } = await callTool(token, db, 'company_job', { jobId: 'job-1' });
    const value = resultOf(body)?.structuredContent as Record<string, unknown>;
    expect(Object.keys(value).sort()).toEqual(['command', 'created_at', 'finished_at', 'id', 'result', 'state', 'task'].sort());
    expect(value.command).toBe('ops_origin_status');
    expect(value.task).toBe('task:t1');
    expect(value.actor).toBeUndefined();
    expect(value.input).toBeUndefined();
    expect(value.runner).toBeUndefined();
  });

  describe('写工具（task_submit / task_review / task_block）', () => {
    const setClauseOf = (sql: string) => sql.slice(sql.indexOf(' SET ') + 5, sql.indexOf(' WHERE '));

    test('task_submit 写入 mcp_outcome 且只写这一个字段', async () => {
      const token = await mcpToken();
      const { db, calls } = boundDb();
      const { body } = await callTool(token, db, 'task_submit', {
        taskId: 't1', summary: '完成了公司 MCP 第二期写工具与预算的实现', pr: 'https://github.com/o/r/pull/12', sha: 'ABCDEF1234',
      });
      const value = resultOf(body)?.structuredContent as { recorded?: boolean; kind?: string };
      expect(value).toEqual({ recorded: true, kind: 'submit' });
      const update = calls.find((call) => call.sql.includes('SET mcp_outcome'))!;
      // 只写 mcp_outcome（含其 at），不碰 version/fence/state/current_employee/delivery_id。
      const set = setClauseOf(update.sql);
      expect(set).toContain('mcp_outcome');
      for (const field of ['version', 'fence', 'state', 'current_employee', 'delivery_id']) expect(set).not.toContain(field);
      const outcome = update.vars.o as Record<string, unknown>;
      expect(outcome.kind).toBe('submit');
      expect(outcome.employee).toBe(EMPLOYEE);
      expect(outcome.delivery).toBe('del-1');
      expect(outcome.fence).toBe(3);
      expect(outcome.sub).toBe(SUB);
      expect(outcome.pr).toBe('https://github.com/o/r/pull/12');
      expect(outcome.sha).toBe('abcdef1234'); // 小写化
      expect(calls.some((call) => call.sql.includes('CREATE ops_audit') && call.vars.outcome === 'ok' && call.vars.actor === EMPLOYEE)).toBe(true);
    });

    test('task_submit 在复核任务上 → invalid「复核阶段请用 task_review」', async () => {
      const token = await mcpToken();
      const { db } = boundDb({ task: { ...LEASED_TASK, state: 'review' } });
      const { body } = await callTool(token, db, 'task_submit', { taskId: 't1', summary: '完成了公司 MCP 第二期写工具与预算的实现' });
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('invalid');
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.message).toContain('task_review');
    });

    test('task_review 在执行任务上 → invalid；复核任务上正例写 verdict', async () => {
      const token = await mcpToken();
      const { db: doingDb } = boundDb();
      const wrongRes = await callTool(token, doingDb, 'task_review', { taskId: 't1', verdict: 'pass', findings: '复核结论与逐条证据都在这里，足够长，足够长' });
      const wrong = resultOf(wrongRes.body);
      expect(wrong?.isError).toBe(true);
      expect((wrong?.structuredContent as { error: { message: string } }).error.message).toContain('task_submit');

      const { db } = boundDb({ task: { ...LEASED_TASK, state: 'review' } });
      const { body } = await callTool(token, db, 'task_review', { taskId: 't1', verdict: 'return', findings: '退回：第三条验收没有给出证据，需要补上再交' });
      const value = resultOf(body)?.structuredContent as { recorded?: boolean; kind?: string };
      expect(value).toEqual({ recorded: true, kind: 'review' });
    });

    test('task_block 写 kind=block 的结论', async () => {
      const token = await mcpToken();
      const { db, calls } = boundDb();
      const { body } = await callTool(token, db, 'task_block', { taskId: 't1', reason: '供应商测试环境不可用，无法验证，需要等恢复' });
      const value = resultOf(body)?.structuredContent as { recorded?: boolean; kind?: string };
      expect(value).toEqual({ recorded: true, kind: 'block' });
      const outcome = calls.find((call) => call.sql.includes('SET mcp_outcome'))!.vars.o as Record<string, unknown>;
      expect(outcome.kind).toBe('block');
      expect(outcome.text).toContain('测试环境不可用');
    });

    test('写工具：租约过期与别 provider → forbidden 且写 denied 审计；读后租约变化 → 任务租约已变化', async () => {
      const token = await mcpToken();
      for (const task of [
        { ...LEASED_TASK, lease_expires_at: 1 },
        { ...LEASED_TASK },
      ]) {
        const other = task.lease_expires_at === 1
          ? boundDb({ task })
          : boundDb({ task, employee: { provider: 'grok-bot' } });
        const { body } = await callTool(token, other.db, 'task_submit', { taskId: 't1', summary: '完成了公司 MCP 第二期写工具与预算的实现' });
        const result = resultOf(body);
        expect(result?.isError).toBe(true);
        expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('forbidden');
        expect(DENIED_AUDITS(other.calls).length).toBeGreaterThan(0);
      }
      const { db } = boundDb({ responses: [['SET mcp_outcome', []]] });
      const { body } = await callTool(token, db, 'task_submit', { taskId: 't1', summary: '完成了公司 MCP 第二期写工具与预算的实现' });
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('forbidden');
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.message).toContain('任务租约已变化');
    });
  });

  describe('company_ops 次数预算', () => {
    const opsCall = (token: string, db: Surreal) => callTool(token, db, 'company_ops', { taskId: 't1', tool: 'ops_origin_status', args: {} });
    const enqueued = (calls: FakeCall[]) => calls.filter((call) => call.sql.includes('CREATE $job'));

    test('默认预算 3：已用 3 次再调 → forbidden 且不入队', async () => {
      const token = await mcpToken();
      const { db, calls } = boundDb({
        task: { ...LEASED_TASK, mcp_ops_used: { delivery: 'del-1', counts: { ops_origin_status: 3 } } },
      });
      const { body } = await opsCall(token, db);
      const result = resultOf(body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('forbidden');
      expect((result?.structuredContent as { error: { code: string; message: string } }).error.message).toContain('3/3');
      expect(enqueued(calls)).toHaveLength(0);
      expect(DENIED_AUDITS(calls).length).toBeGreaterThan(0);
    });

    test('覆盖预算 1 与 0：用完即拒；新 delivery 视为 0', async () => {
      const token = await mcpToken();
      const over1 = boundDb({
        task: { ...LEASED_TASK, mcp_budget: { ops_origin_status: 1 }, mcp_ops_used: { delivery: 'del-1', counts: { ops_origin_status: 1 } } },
      });
      const r1 = resultOf((await opsCall(token, over1.db)).body);
      expect((r1?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('forbidden');
      expect((r1?.structuredContent as { error: { code: string; message: string } }).error.message).toContain('1/1');

      const over0 = boundDb({ task: { ...LEASED_TASK, mcp_budget: { ops_origin_status: 0 } } });
      const r0 = resultOf((await opsCall(token, over0.db)).body);
      expect((r0?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('forbidden');
      expect(enqueued(over0.calls)).toHaveLength(0);

      // 旧 delivery 的计数在新租约下重置：正常扣次并入队。
      const fresh = boundDb({
        task: { ...LEASED_TASK, mcp_ops_used: { delivery: 'old-delivery', counts: { ops_origin_status: 3 } } },
      });
      const { body } = await opsCall(token, fresh.db);
      const value = resultOf(body)?.structuredContent as { pending?: boolean };
      expect(value.pending).toBe(true);
      const spend = fresh.calls.find((call) => call.sql.includes('SET mcp_ops_used'))!;
      expect((spend.vars.next as { counts: Record<string, number> }).counts.ops_origin_status).toBe(1);
      expect((spend.vars.next as { delivery: string }).delivery).toBe('del-1');
    });

    test('新白名单工具受预算约束：ops_origin_logs 预算 1，第二次调用 forbidden 且不入队', async () => {
      const token = await mcpToken();
      const { db, calls } = boundDb({
        task: { ...LEASED_TASK, mcp_budget: { ops_origin_logs: 1 } },
      });
      const first = resultOf((await callTool(token, db, 'company_ops', { taskId: 't1', tool: 'ops_origin_logs', args: {} })).body);
      expect((first?.structuredContent as { pending?: boolean }).pending).toBe(true);
      const second = resultOf((await callTool(token, db, 'company_ops', { taskId: 't1', tool: 'ops_origin_logs', args: {} })).body);
      expect(second?.isError).toBe(true);
      expect((second?.structuredContent as { error: { code: string; message: string } }).error.code).toBe('forbidden');
      expect((second?.structuredContent as { error: { code: string; message: string } }).error.message).toContain('1/1');
      // 只有第一次入了队。
      expect(calls.filter((call) => call.sql.includes('CREATE $job'))).toHaveLength(1);
    });

    test('扣次条件 UPDATE 连续未命中 → conflict；命中即计次（含 pending）', async () => {
      const token = await mcpToken();
      const { db } = boundDb({ responses: [['SET mcp_ops_used', []]] });
      const result = resultOf((await opsCall(token, db)).body);
      expect(result?.isError).toBe(true);
      expect((result?.structuredContent as { error: { code: string } }).error.code).toBe('conflict');

      const ok = boundDb();
      const { body } = await opsCall(token, ok.db);
      const value = resultOf(body)?.structuredContent as { pending?: boolean };
      expect(value.pending).toBe(true);
      expect((ok.calls.find((call) => call.sql.includes('SET mcp_ops_used'))!.vars.next as { counts: Record<string, number> }).counts.ops_origin_status).toBe(1);
    });
  });

  describe('老板命令 mcp.budget.set 与 mcp.principal.pending', () => {
    test('mcp.budget.set 非白名单工具拒绝；合法值落库；空对象清除', async () => {
      const { db } = boundDb();
      await expect(runOwnerApi(db, 'mcp.budget.set', { taskId: 't1', budget: { host_exec: 2 } }, 'test'))
        .rejects.toMatchObject({ code: 'invalid' });
      const { db: okDb } = boundDb({ responses: [['UPDATE $task SET mcp_budget', [{ id: 't1' }]]] });
      const set = await runOwnerApi(okDb, 'mcp.budget.set', { taskId: 't1', budget: { ops_origin_status: 5 } }, 'test') as { taskId: string; budget: Record<string, number> };
      expect(set.taskId).toBe('t1');
      expect(set.budget).toEqual({ ops_origin_status: 5 });
      const cleared = await runOwnerApi(okDb, 'mcp.budget.set', { taskId: 't1', budget: {} }, 'test') as { budget: unknown };
      expect(cleared.budget).toBeNull();
    });

    test('mcp.principal.pending 聚合近 7 天未登记尝试，排除已登记主体', async () => {
      const { db } = boundDb({
        responses: [['FROM ops_audit', [
          { actor: 'mcp:new-sub', at: '2030-01-01T00:00:00Z', command: 'task_context' },
          { actor: 'mcp:new-sub', at: '2030-01-01T00:01:00Z', command: 'company_ops' },
          { actor: 'mcp:other-sub', at: '2030-01-01T00:02:00Z', command: 'task_current' },
          { actor: `mcp:${SUB}`, at: '2030-01-01T00:03:00Z', command: 'task_context' },
        ]]],
      });
      const out = await runOwnerApi(db, 'mcp.principal.pending', {}, 'test') as { pending: Array<{ sub: string; attempts: number; lastAt: unknown; lastCommand: string }> };
      expect(out.pending).toEqual([
        { sub: 'new-sub', attempts: 2, lastAt: '2030-01-01T00:00:00Z', lastCommand: 'task_context' },
        { sub: 'other-sub', attempts: 1, lastAt: '2030-01-01T00:02:00Z', lastCommand: 'task_current' },
      ]);
    });

    test('员工/自动化不能调 mcp.*（HARD_OWNER_ONLY 命中 mcp.budget.set 与 mcp.principal.*）', () => {
      for (const command of ['mcp.budget.set', 'mcp.principal.set', 'mcp.principal.pending', 'mcp.principal.list']) {
        expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, command))).toBe(true);
      }
      expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, 'mcp_tool.task_submit'))).toBe(false);
    });
  });
});

describe('D64 专属主体与接单屏障',()=>{
  const prov='chatgpt-dot', type='ops-origin-backup-summary', offer=crypto.randomUUID();
  const principal={...PRINCIPAL,providers:[prov]};
  const definition={provider:prov,enabled:true,max_instances:1};
  const employee={provider:prov,def:{id:'chatgpt-dot-backup-summary'}};
  const task={...LEASED_TASK,project:{id:'surreal_ck'},type,dot_offer:{nonce:offer,employee:EMPLOYEE,delivery:'del-1',fence:3,expires_at:LEASE}};
  const summary='核对本轮生产备份回执并记录原文，未经任何更改。';
  test('未接单无上下文、作业、交卷；跨 provider 双向拒；混合主体与重复登记拒',async()=>{
    const token=await mcpToken();
    for (const shape of [
      {principals:[principal],employee}, {principals:[principal],employee:{provider:'devin-cloud'}},
      {principals:[PRINCIPAL],employee}, {principals:[{...principal,providers:[prov,'devin-cloud']}],employee},
      {principals:[principal,{...principal,sub:'another-machine'}],employee},
    ]) {
      const {db,calls}=mcpDb({...shape,definition,task,routeOpen:true});
      const res=await callTool(token,db,'task_context',{taskId:'t1'});
      expect(resultOf(res.body)?.isError).toBe(true);
      expect(calls.some(c=>c.sql.includes('FROM audit WHERE'))).toBe(false);
    }
    const {db,calls}=mcpDb({principals:[principal],employee,definition,task,routeOpen:true});
    for (const [tool,args] of [['company_ops',{taskId:'t1',tool:'ops_origin_backup_summary'}],['task_submit',{taskId:'t1',summary}],['company_landscape',{}],['company_job',{taskId:'t1',jobId:'unrelated'}]] as const) {
      expect(resultOf((await callTool(token,db,tool,args)).body)?.isError).toBe(true);
    }
    expect(calls.some(c=>c.sql.includes('CREATE $job') || c.sql.includes('SET mcp_outcome'))).toBe(false);
  });
  test('默认关闭无单；开启后只展示 offer；同轮接单重试、旧轮拒、交卷不重复写，不泄漏句柄到审计',async()=>{
    const token=await mcpToken();
    const shape:DbShape={principals:[principal],employee,definition:{...definition,enabled:false},task:{...task},
      responses:[['FROM task WHERE',[{...task,id:{id:'t1'}}]]]};
    const {db,calls}=mcpDb(shape);
    const tool=async(name:string,args:Record<string,unknown>={})=>resultOf((await callTool(token,db,name,args)).body);
    expect((await tool('task_current'))?.structuredContent?.tasks).toEqual([]);
    shape.definition=definition;
    expect((await tool('task_current'))?.structuredContent?.tasks).toEqual([]);
    shape.routeOpen=true;
    const list=(await tool('task_current'))?.structuredContent?.tasks as Array<Record<string,unknown>>;
    expect(list[0]?.offer).toBe(offer);
    expect(list[0]?.title).toBeUndefined();
    const accept=async()=> (await tool('task_accept',{taskId:'t1',offer}))?.structuredContent;
    const ack=await accept();
    expect(ack?.accepted).toBe(true); expect(await accept()).toEqual(ack);
    const roundHandle=ack!.roundHandle;
    shape.routeOpen=false;
    expect((await tool('task_current'))?.structuredContent?.tasks).toEqual([]);
    expect((await tool('task_context',{taskId:'t1',roundHandle}))?.isError).toBe(true);
    shape.routeOpen=true;
    expect((await tool('task_context',{taskId:'t1',roundHandle}))?.structuredContent?.tool).toBe('ops_origin_backup_summary');
    for(const [name,args] of [['company_ops',{tool:'ops_origin_logs'}],['task_review',{verdict:'pass',findings:summary}]] as const){
      expect((await tool(name,{taskId:'t1',roundHandle,...args}))?.isError).toBe(true);
    }
    const submit=()=>tool('task_submit',{taskId:'t1',roundHandle,summary});
    const first=await submit();expect(first?.structuredContent?.recorded).toBe(true);
    const terminal=shape.task?.mcp_outcome;
    expect((await submit())?.structuredContent).toEqual(first?.structuredContent);
    expect(shape.task?.mcp_outcome).toBe(terminal);
    expect((await tool('task_block',{taskId:'t1',roundHandle,reason:summary}))?.isError).toBe(true);
    shape.task={...task,delivery_id:'new-delivery',fence:4,dot_offer:{...task.dot_offer,nonce:crypto.randomUUID(),delivery:'new-delivery',fence:4}};
    expect((await submit())?.isError).toBe(true);
    expect((await tool('task_accept',{taskId:'t1',offer}))?.isError).toBe(true);
    const audits=JSON.stringify(calls.filter(c=>c.sql.includes('CREATE ops_audit')));
    expect(audits).not.toContain(offer);expect(audits).not.toContain(String(roundHandle));
  });
});

test('dormant docs tools require a grant and live subject, not a task lease; private text never reaches audit', async () => {
  const fixture = await keyFixture();
  const key = await signToken(fixture, { sub: SUB, ac: 'agent', scope: 'openid company.work' }, { audience: RESOURCE });
  const { db, calls } = mcpDb({ principals: [PRINCIPAL] });
  const seen: unknown[] = [];
  const query = 'synthetic-query-sentinel';
  const title = 'synthetic-result-sentinel';
  const docs = {
    search: async (principal: unknown, args: unknown) => { seen.push([principal, args]); return { hits: [{ title }] }; },
    get: async () => ({ body: 'synthetic-body-sentinel' }),
    put: async () => { throw new Error('synthetic-raw-error-sentinel'); },
  } as unknown as NonNullable<McpDeps['docs']>;
  const noGrant = resultOf((await callTool(key, db, 'docs_search', { query }, { docs, keys: fixture.keys })).body);
  expect(noGrant?.isError).toBe(true);
  expect(seen).toHaveLength(0);
  const allowed = { ...cfg, docsGrants: [{ sub: SUB, provider: PRINCIPAL.providers[0]! }] };
  const search = await callTool(key, db, 'docs_search', { query }, { docs, cfg: allowed, keys: fixture.keys });
  expect(search.headers.get('cache-control')).toBe('no-store');
  expect(search.headers.get('etag')).toBeNull();
  expect(resultOf(search.body)?.structuredContent).toEqual({ hits: [{ title }] });
  const get = await callTool(key, db, 'docs_get', { docId: 'synthetic-id' }, { docs, cfg: allowed, keys: fixture.keys });
  expect(get.headers.get('cache-control')).toBe('no-store');
  expect(resultOf(get.body)?.structuredContent).toEqual({ body: 'synthetic-body-sentinel' });
  expect(seen).toHaveLength(1);
  const missing = mcpDb({ principals: [] });
  const denied = resultOf((await callTool(key, missing.db, 'docs_search', { query }, { docs, cfg: allowed, keys: fixture.keys })).body);
  expect(denied?.structuredContent).toMatchObject({ error: { code: 'forbidden' } });
  const failed = resultOf((await callTool(key, db, 'docs_put', { body: 'synthetic-draft-sentinel' }, { docs, cfg: allowed, keys: fixture.keys })).body);
  expect(failed?.structuredContent).toMatchObject({ error: { code: 'unavailable' } });
  expect(calls.some(c => c.sql.includes('CREATE $rid CONTENT $ev') && String(c.vars.rid).startsWith('ops_audit:'))).toBe(true);
  for (const marker of [query, title, 'synthetic-body-sentinel', 'synthetic-draft-sentinel', 'synthetic-raw-error-sentinel', key]) {
    expect(JSON.stringify([calls, missing.calls])).not.toContain(marker);
  }
});

test('docs tools/list advertises required, typed and bounded document fields', async () => {
  const fixture = await keyFixture();
  const key = await signToken(fixture, { sub: SUB, ac: 'agent', scope: 'openid company.work' }, { audience: RESOURCE });
  const { db } = mcpDb({ principals: [PRINCIPAL] });
  const docs = new InternalDocs({} as DocsRepository);
  const allowed = { ...cfg, docsGrants: [{ sub: SUB, provider: PRINCIPAL.providers[0]! }] };
  const response = await handleCompanyMcp(authed(rpc('tools/list'), key), deps(db, { docs, cfg: allowed, keys: fixture.keys }));
  expect(response.status).toBe(200);
  const body = await response.json() as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } }> } };
  const schemaOf = (name: string) => body.result.tools.find(tool => tool.name === name)!.inputSchema;
  const put = schemaOf('docs_put'), search = schemaOf('docs_search'), get = schemaOf('docs_get');
  expect((put.required ?? []).slice().sort()).toEqual(['baseVersion', 'body', 'ledger', 'requestKey', 'title']);
  expect(put.additionalProperties).toBe(false);
  expect(put.properties.ledger).toMatchObject({ type: 'string', enum: ['decision', 'dispatch'] });
  expect(put.properties.baseVersion).toMatchObject({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 });
  expect(JSON.stringify(put.properties.baseVersion)).toContain('新建传 0');
  expect(put.properties.requestKey).toMatchObject({ type: 'string', minLength: 36, maxLength: 36 });
  const uuidPattern = new RegExp((put.properties.requestKey as { pattern: string }).pattern);
  expect(uuidPattern.test('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(true);
  expect(uuidPattern.test('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA')).toBe(false);
  expect(put.properties.docId).toMatchObject({ type: 'string', minLength: 36, maxLength: 36 });
  expect(put.properties.title).toMatchObject({ type: 'string', maxLength: 240, 'x-maxUtf8Bytes': 240 });
  expect(put.properties.body).toMatchObject({ type: 'string', maxLength: 65536, 'x-maxUtf8Bytes': 65536 });
  expect(search.required).toEqual(['query']);
  expect(search.additionalProperties).toBe(false);
  expect(search.properties.query).toMatchObject({ type: 'string', maxLength: 512, 'x-maxUtf8Bytes': 512 });
  expect(search.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 5 });
  expect(get.required).toEqual(['docId']);
  expect(get.additionalProperties).toBe(false);
});

test('docs MCP returns bounded field labels and generic safety category, never input or raw diagnostics', async () => {
  const fixture = await keyFixture();
  const key = await signToken(fixture, { sub: SUB, ac: 'agent', scope: 'openid company.work' }, { audience: RESOURCE });
  const { db, calls } = mcpDb({ principals: [PRINCIPAL] });
  const allowed = { ...cfg, docsGrants: [{ sub: SUB, provider: PRINCIPAL.providers[0]! }] };
  const marker = 'synthetic-opaque-private-marker';
  const rejectedContent = '客户资料：合成样例'; // same benign denial fixture as docs-service.test.ts
  let io = 0, admissions = 0;
  const repo = new Proxy({} as DocsRepository, { get() { io++; throw new Error(marker); } });
  const docs = new InternalDocs(repo, { enabled: () => true, admit: async () => { admissions++; return 'deny'; } });
  const input = () => ({ title: '示例决策', body: '普通测试说明', ledger: 'decision', requestKey: crypto.randomUUID(), baseVersion: 0 });
  const missingFields: Array<[string, Record<string, unknown>, string]> = ['ledger', 'baseVersion', 'title', 'body', 'requestKey'].map(field => {
    const args: Record<string, unknown> = input(); delete args[field]; return ['docs_put', args, field];
  });
  const checks: Array<[string, Record<string, unknown>, string]> = [
    ...missingFields,
    ['docs_put', { ...input(), ledger: marker }, 'ledger'],
    ['docs_put', { ...input(), baseVersion: 1 }, 'baseVersion'],
    ['docs_put', { ...input(), baseVersion: Number.MAX_SAFE_INTEGER }, 'baseVersion'],
    ['docs_put', { ...input(), requestKey: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA' }, 'requestKey'],
    ['docs_put', { ...input(), docId: marker }, 'docId'],
    ['docs_put', { ...input(), title: '字'.repeat(81) }, 'title'],
    ['docs_put', { ...input(), body: 'x'.repeat(65537) }, 'body'],
    ['docs_put', { ...input(), body: '字'.repeat(21846) }, 'body'],
    ['docs_put', { ...input(), [marker]: marker }, 'arguments'],
    ['docs_get', { docId: marker }, 'docId'],
    ['docs_search', {}, 'query'],
    ['docs_search', { query: { value: marker } }, 'query'],
    ['docs_search', { query: 'alpha beta '.repeat(26) }, 'query'],
    ['docs_search', { query: '字'.repeat(171) }, 'query'],
    ['docs_search', { query: '普通', limit: 6 }, 'limit'],
  ];
  for (const [name, args] of [['docs_put', { ...input(), body: rejectedContent }], ['docs_search', { query: rejectedContent }], ['docs_put', input()]] as const) {
    const output = (await callTool(key, db, name, args, { docs, cfg: allowed, keys: fixture.keys })).body;
    expect(resultOf(output)?.isError).toBe(true);
    expect(resultOf(output)?.structuredContent).toEqual({ error: { code: 'invalid', category: 'content_denied', message: '内容被拒' } });
    expect(JSON.stringify(output)).not.toContain(rejectedContent);
  }
  for (const [name, args, field] of checks) {
    const output = (await callTool(key, db, name, args, { docs, cfg: allowed, keys: fixture.keys })).body;
    expect(resultOf(output)?.isError).toBe(true);
    expect(resultOf(output)?.structuredContent).toMatchObject({ error: { code: 'invalid', category: 'invalid_field', field } });
    expect(JSON.stringify(output)).not.toContain(marker);
  }
  const missing = mcpDb({ principals: [] });
  const unauthorized = resultOf((await callTool(key, missing.db, 'docs_put', { ledger: marker }, { docs, cfg: allowed, keys: fixture.keys })).body);
  expect(unauthorized?.structuredContent).toMatchObject({ error: { code: 'forbidden' } });
  expect(JSON.stringify(unauthorized)).not.toContain(marker);
  expect(io).toBe(0);
  expect(admissions).toBe(1);
  for (const raw of [marker, rejectedContent, key]) {
    expect(JSON.stringify([calls, missing.calls])).not.toContain(raw);
  }
});

test('docs MCP keeps existing UTF-8 exact limits and normalization semantics', async () => {
  const fixture = await keyFixture();
  const key = await signToken(fixture, { sub: SUB, ac: 'agent', scope: 'openid company.work' }, { audience: RESOURCE });
  const { db } = mcpDb({ principals: [PRINCIPAL] });
  const allowed = { ...cfg, docsGrants: [{ sub: SUB, provider: PRINCIPAL.providers[0]! }] };
  const admitted: Array<{ title: string; body: string }> = [];
  const searches: Array<{ terms: readonly string[]; limit: number }> = [];
  const unexpected = async (): Promise<never> => { throw new Error('unexpected repository operation'); };
  const repo: DocsRepository = {
    async searchPublished(terms, limit) { searches.push({ terms, limit }); return []; },
    transaction: unexpected, getPublished: unexpected, listDrafts: unexpected, getDraft: unexpected,
  };
  const docs = new InternalDocs(repo, { enabled: () => true, admit: async ({ title, body }) => { admitted.push({ title, body }); return 'deny'; } });
  const input = (title: string, body: string) => ({ title, body, ledger: 'dispatch', requestKey: crypto.randomUUID(), baseVersion: 0 });
  for (const args of [input('字'.repeat(80), '字'.repeat(21845) + 'x'), input(' \tＡ合成标题 \r\n', ' 普通合成说明\r\n ')]) {
    const r = resultOf((await callTool(key, db, 'docs_put', args, { docs, cfg: allowed, keys: fixture.keys })).body);
    expect(r?.structuredContent).toEqual({ error: { code: 'invalid', category: 'content_denied', message: '内容被拒' } });
  }
  expect(admitted).toHaveLength(2);
  expect(Buffer.byteLength(admitted[0]!.title)).toBe(240);
  expect(Buffer.byteLength(admitted[0]!.body)).toBe(65536);
  expect(admitted[1]).toEqual({ title: 'A合成标题', body: '普通合成说明' });
  for (const query of ['字'.repeat(170) + 'aa', ' '.repeat(250) + '普通' + ' '.repeat(250)]) {
    const r = resultOf((await callTool(key, db, 'docs_search', { query }, { docs, cfg: allowed, keys: fixture.keys })).body);
    expect(r?.structuredContent).toEqual({ hits: [] });
  }
  expect(searches).toEqual([{ terms: ['字字', 'aa'], limit: 5 }, { terms: ['普通'], limit: 5 }]);
});
