/**
 * v0.13.152 verify_auth_ticket / cloud_diagnose MCP 工具：
 * 场景发现、直调守卫、合成账号签发与只读诊断（合成客户端，不触网）。
 * 自备 installNodeHost：owner-end 无根 bunfig preload，须与 VPS Bun 入口同路径。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import { fakeSessions, keyFixture, signToken, testConfig, type FakeCall, type KeyFixture } from './_support.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { MCP_SCOPE_TOOLS } from '../../src/mcp-scopes.ts';
import { MCP_VERIFY_AUTH_RECORD, SYNTHETIC_ALIAS_PREFIX } from '../../src/mcp-verify-auth-ticket.ts';
import { installNodeHost } from '../../src/host-node.ts';

installNodeHost();

const ORIGIN = 'https://company.test.invalid';
const RESOURCE = `${ORIGIN}/api/mcp`;
const SUB = 'verify-diagnose-sub';
const NOW = new Date('2030-01-01T00:00:00Z');
const cfg = testConfig();
let KEY: KeyFixture;

const PRINCIPAL = { sub: SUB, providers: ['devin-cloud'], label: '验证诊断主体', enabled: true };
const GRANT = {
  subject: SUB, enabled: true, projects: ['ops'], tasks: [],
  roles: ['engineering', 'qa'], codeProjects: ['ops'],
};
const SYNTH_ALIAS = `${SYNTHETIC_ALIAS_PREFIX}VERIFY`;
const TICKET_PLAIN = 'ticket_mcp_test_secret_do_not_audit';
const DIAG_SECRET = 'diag_upstream_secret_token_value';

interface Shape {
  principals?: unknown[];
  grant?: unknown;
  verifyAuth?: Record<string, unknown> | null;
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
        if (String(record) === String(MCP_VERIFY_AUTH_RECORD)) {
          return [shape.verifyAuth ? [shape.verifyAuth] : []];
        }
        return [[]];
      }
      return [[]];
    },
    async select(id: RecordId) {
      // grant: undefined → 默认 GRANT；显式 null → 无授权。
      if (String(id) === String(grantId)) return shape.grant === undefined ? GRANT : shape.grant;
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
  return body.result as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  } | undefined;
}

function errorCode(body: Record<string, unknown>): string | undefined {
  const content = toolResult(body)?.structuredContent as { error?: { code?: string } } | undefined;
  return content?.error?.code;
}

describe('v0.13.152 verify_auth_ticket / cloud_diagnose MCP', () => {
  test('tools/list：三场景都可见两工具；company.work / legacy 不可见', async () => {
    const { db } = fakeDb();
    const deps = (extra: Partial<McpDeps> = {}): McpDeps => ({
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0, ...extra,
    });
    KEY ??= await keyFixture();
    const withoutDocs = (scope: keyof typeof MCP_SCOPE_TOOLS) =>
      MCP_SCOPE_TOOLS[scope].filter((name) => !name.startsWith('docs_')).sort();

    for (const scope of ['company.self_upgrade', 'product.iterate', 'product.ops'] as const) {
      const value = await token(scope);
      const response = await handleCompanyMcp(authed(rpc('tools/list'), value), deps());
      const body = await response.json() as Record<string, unknown>;
      expect(toolNames(body)).toEqual(withoutDocs(scope));
      expect(toolNames(body)).toContain('verify_auth_ticket');
      expect(toolNames(body)).toContain('cloud_diagnose');
    }

    for (const scope of ['company.work'] as const) {
      const value = await token(scope);
      const response = await handleCompanyMcp(authed(rpc('tools/list'), value), deps());
      const body = await response.json() as Record<string, unknown>;
      expect(toolNames(body)).not.toContain('verify_auth_ticket');
      expect(toolNames(body)).not.toContain('cloud_diagnose');
    }
  });

  test('直调：legacy 拒绝；无 grant / 跨项目 / 自报 email|password|username|alias 拒绝', async () => {
    KEY ??= await keyFixture();
    const { db } = fakeDb({
      verifyAuth: { projects: { ops: { alias: SYNTH_ALIAS } } },
    });
    const deps: McpDeps = {
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0,
      verifyAuthTicket: {
        async issue() {
          return {
            env: 'production',
            username: 'mcp-synth-verify@synth.test',
            expiresAt: '2030-01-01T01:00:00.000Z',
            ticket: TICKET_PLAIN,
            accountResult: 'exists',
          };
        },
      },
      cloudDiagnose: {
        async run() {
          return { env: 'production', summary: { ok: true }, status: 'ok' };
        },
      },
    };

    for (const tool of ['verify_auth_ticket', 'cloud_diagnose'] as const) {
      const args = tool === 'cloud_diagnose'
        ? { project: 'ops', action: 'health' }
        : { project: 'ops' };
      const response = await handleCompanyMcp(authed(rpc('tools/call', {
        name: tool, arguments: args,
      }), await token('company.work')), deps);
      const body = await response.json() as Record<string, unknown>;
      expect(toolResult(body)?.isError === true || body.error !== undefined).toBe(true);
    }

    // 无 grant
    const noGrant = fakeDb({ grant: null, verifyAuth: { projects: { ops: { alias: SYNTH_ALIAS } } } });
    for (const tool of ['verify_auth_ticket', 'cloud_diagnose'] as const) {
      const args = tool === 'cloud_diagnose'
        ? { project: 'ops', action: 'health' }
        : { project: 'ops' };
      const denied = await handleCompanyMcp(authed(rpc('tools/call', {
        name: tool, arguments: args,
      }), await token('product.iterate')), {
        cfg, sessions: fakeSessions(noGrant.db), keys: KEY.keys, now: () => NOW, waitMs: 0,
        verifyAuthTicket: deps.verifyAuthTicket,
        cloudDiagnose: deps.cloudDiagnose,
      });
      const deniedBody = await denied.json() as Record<string, unknown>;
      expect(toolResult(deniedBody)?.isError).toBe(true);
      expect(errorCode(deniedBody)).toBe('forbidden');
    }

    // 跨项目
    const cross = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'verify_auth_ticket', arguments: { project: 'other' },
    }), await token('product.ops')), deps);
    const crossBody = await cross.json() as Record<string, unknown>;
    expect(toolResult(crossBody)?.isError).toBe(true);
    expect(errorCode(crossBody)).toBe('forbidden');

    // 自报身份/凭据
    for (const banned of [
      { email: 'user@example.invalid' },
      { password: 'secret' },
      { username: 'real-user' },
      { alias: 'REAL_CUSTOMER' },
    ]) {
      const bad = await handleCompanyMcp(authed(rpc('tools/call', {
        name: 'verify_auth_ticket', arguments: { project: 'ops', ...banned },
      }), await token('product.iterate')), deps);
      const badBody = await bad.json() as Record<string, unknown>;
      expect(toolResult(badBody)?.isError, JSON.stringify(banned)).toBe(true);
    }
  });

  test('verify_auth_ticket：缺配置 → not_configured；有 MCP_SYNTH_ 映射 + 注入 runner → 成功且审计无 ticket 明文', async () => {
    KEY ??= await keyFixture();

    // 缺 company_meta 配置
    const missing = fakeDb({ verifyAuth: null });
    const missingResp = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'verify_auth_ticket', arguments: { project: 'ops' },
    }), await token('company.self_upgrade')), {
      cfg, sessions: fakeSessions(missing.db), keys: KEY.keys, now: () => NOW, waitMs: 0,
      verifyAuthTicket: {
        async issue() {
          return {
            env: 'production', username: 'x', expiresAt: '2030-01-01T01:00:00.000Z', ticket: TICKET_PLAIN,
          };
        },
      },
    });
    const missingBody = await missingResp.json() as Record<string, unknown>;
    expect(toolResult(missingBody)?.isError).toBe(true);
    expect(errorCode(missingBody)).toBe('not_configured');

    // 缺 runner
    const noRunner = fakeDb({ verifyAuth: { projects: { ops: { alias: SYNTH_ALIAS } } } });
    const noRunnerResp = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'verify_auth_ticket', arguments: { project: 'ops' },
    }), await token('product.iterate')), {
      cfg, sessions: fakeSessions(noRunner.db), keys: KEY.keys, now: () => NOW, waitMs: 0,
    });
    const noRunnerBody = await noRunnerResp.json() as Record<string, unknown>;
    expect(toolResult(noRunnerBody)?.isError).toBe(true);
    expect(errorCode(noRunnerBody)).toBe('not_configured');

    // 成功签发
    const { db, audits } = fakeDb({
      verifyAuth: { projects: { ops: { alias: SYNTH_ALIAS, env: 'production' } } },
    });
    audits.length = 0;
    const ok = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'verify_auth_ticket', arguments: { project: 'ops' },
    }), await token('product.ops')), {
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0,
      verifyAuthTicket: {
        async issue(input) {
          expect(input.alias).toBe(SYNTH_ALIAS);
          expect(input.project).toBe('ops');
          return {
            env: 'production',
            username: 'mcp-synth-verify@synth.test',
            expiresAt: '2030-01-01T01:00:00.000Z',
            ticket: TICKET_PLAIN,
            accountResult: 'exists' as const,
          };
        },
      },
    });
    const okBody = await ok.json() as Record<string, unknown>;
    const result = toolResult(okBody);
    expect(result?.isError).not.toBe(true);
    const content = result?.structuredContent as Record<string, unknown>;
    expect(content.ticket).toBe(TICKET_PLAIN);
    expect(content.alias).toBe(SYNTH_ALIAS);
    expect(content.project).toBe('ops');
    expect(content.kind).toBe('customer');

    const dumped = JSON.stringify(audits);
    expect(dumped).not.toContain(TICKET_PLAIN);
    expect(dumped).toContain('mcp.verify_auth_ticket');
    expect(audits.some((row) => typeof row.resultDigest === 'string')).toBe(true);
  });

  test('cloud_diagnose：未知 action / host 参数拒绝；注入 runner 成功；审计无 secret', async () => {
    KEY ??= await keyFixture();
    const { db, audits } = fakeDb();
    const deps: McpDeps = {
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0,
      cloudDiagnose: {
        async run(input) {
          expect(input.action).toBe('health');
          expect(input.opsTool).toBe('ops_health');
          expect(input.project).toBe('ops');
          return {
            env: 'production',
            summary: { status: 'ok', token: DIAG_SECRET },
            status: 'ok',
          };
        },
      },
    };

    const unknownAction = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'cloud_diagnose', arguments: { project: 'ops', action: 'shell_exec' },
    }), await token('product.ops')), deps);
    const unknownBody = await unknownAction.json() as Record<string, unknown>;
    expect(toolResult(unknownBody)?.isError === true || unknownBody.error !== undefined).toBe(true);

    const hostBanned = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'cloud_diagnose', arguments: { project: 'ops', action: 'health', host: '1.2.3.4' },
    }), await token('product.iterate')), deps);
    const hostBody = await hostBanned.json() as Record<string, unknown>;
    expect(toolResult(hostBody)?.isError === true || hostBody.error !== undefined).toBe(true);

    // 缺 runner → not_configured
    const noRunner = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'cloud_diagnose', arguments: { project: 'ops', action: 'origin_status' },
    }), await token('company.self_upgrade')), {
      cfg, sessions: fakeSessions(db), keys: KEY.keys, now: () => NOW, waitMs: 0,
    });
    const noRunnerBody = await noRunner.json() as Record<string, unknown>;
    expect(toolResult(noRunnerBody)?.isError).toBe(true);
    expect(errorCode(noRunnerBody)).toBe('not_configured');

    audits.length = 0;
    const ok = await handleCompanyMcp(authed(rpc('tools/call', {
      name: 'cloud_diagnose', arguments: { project: 'ops', action: 'health' },
    }), await token('product.ops')), deps);
    const okBody = await ok.json() as Record<string, unknown>;
    const result = toolResult(okBody);
    expect(result?.isError).not.toBe(true);
    const content = result?.structuredContent as Record<string, unknown>;
    expect(content.action).toBe('health');
    expect(content.opsTool).toBe('ops_health');
    expect(content.status).toBe('ok');
    expect(content.project).toBe('ops');

    const dumped = JSON.stringify(audits);
    expect(dumped).not.toContain(DIAG_SECRET);
    expect(dumped).toContain('mcp.cloud_diagnose');
    expect(audits.some((row) => typeof row.resultDigest === 'string')).toBe(true);
  });
});
