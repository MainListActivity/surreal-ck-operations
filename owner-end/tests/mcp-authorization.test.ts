/**
 * v0.13.148 一次授权回执合同单测：纯范围校验、pending 无写入、令牌/回执绑定与不泄露。
 * 真实公司 DB fork + 实际 HTTP/MCP/OAuth 验签集成见 mcp-authorization.fork.test.ts。
 */
import { describe, expect, test } from 'bun:test';
import { SignJWT } from 'jose';
import { ISSUER, fakeSessions, keyFixture, signToken, testConfig, type KeyFixture } from './_support.ts';
import { handleMcpAuthorization } from '../src/mcp-authorization.ts';
import {
  MCP_AUTHORIZATION_RECEIPT_TYPE, parseAuthorizationReceiptGrant, receiptScenarioScopes, receiptScopeMatches,
} from '../../src/mcp-authorization.ts';

const ORIGIN = 'https://company.test.invalid';
const CANONICAL = `${ORIGIN}/api/mcp`;
const ALIAS = `${ORIGIN}/api/mcp/product-dev`;
const NOW = new Date('2030-01-01T00:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const cfg = testConfig();
let KEY: KeyFixture;

const baseGrant = {
  providers: ['company-coordinator'], projects: ['alpha_proj'], tasks: [], roles: ['engineering', 'qa'],
};

describe('v0.13.148 回执范围纯校验', () => {
  test('合法范围、显式 codeProjects 子集通过；保留/未知/越界项拒绝', () => {
    expect(parseAuthorizationReceiptGrant(baseGrant)).toMatchObject({ ok: true });
    expect(parseAuthorizationReceiptGrant({ ...baseGrant, codeProjects: ['alpha_proj'] })).toMatchObject({ ok: true });
    const bad: Array<Record<string, unknown>> = [
      { ...baseGrant, providers: ['owner'] },
      { ...baseGrant, providers: ['admin'] },
      { ...baseGrant, providers: ['chatgpt-dot'] },
      { ...baseGrant, providers: ['company-coordinator', 'devin-cloud'] },
      { ...baseGrant, providers: [] },
      { ...baseGrant, roles: ['owner'] },
      { ...baseGrant, roles: ['unknown-role'] },
      { ...baseGrant, roles: [] },
      { ...baseGrant, projects: [], tasks: [] },
      { ...baseGrant, projects: ['bad project'] },
      { ...baseGrant, codeProjects: ['beta_proj'] },
      { ...baseGrant, roles: ['engineering'], codeProjects: ['alpha_proj'] },
      { ...baseGrant, label: 'x'.repeat(81) },
    ];
    for (const claims of bad) expect(parseAuthorizationReceiptGrant(claims).ok, JSON.stringify(claims)).toBe(false);
  });

  test('回执 scope 只允许 openid + 场景 scope，且必须与令牌场景集合完全相等', () => {
    expect(receiptScenarioScopes('openid product.iterate')).toEqual({ ok: true, value: ['product.iterate'] });
    expect(receiptScenarioScopes('product.iterate unknown.scope').ok).toBe(false);
    expect(receiptScenarioScopes('openid').ok).toBe(false);
    expect(receiptScenarioScopes(undefined).ok).toBe(false);
    expect(receiptScopeMatches(['product.iterate'], ['product.iterate'])).toBe(true);
    expect(receiptScopeMatches(['product.iterate'], ['product.iterate', 'product.ops'])).toBe(false);
    expect(receiptScopeMatches(['product.iterate', 'product.ops'], ['product.ops', 'product.iterate'])).toBe(true);
  });
});

function request(token: string | undefined, body: unknown): Request {
  return new Request(`${ORIGIN}/api/mcp/authorization`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function token(claims: Record<string, unknown> = {}, audience = ALIAS): Promise<string> {
  KEY ??= await keyFixture();
  return signToken(KEY, { sub: 'auth-sub', ac: 'agent', scope: 'openid product.iterate', client_id: 'client-a', ...claims }, { audience });
}

async function receipt(claims: Record<string, unknown> = {}): Promise<string> {
  KEY ??= await keyFixture();
  return new SignJWT({
    receipt_type: MCP_AUTHORIZATION_RECEIPT_TYPE, sub: 'auth-sub', client_id: 'client-a',
    scope: 'product.iterate', aud: ALIAS, jti: 'jti-fixture-1', approved_by: 'owner-user',
    approval_ref: 'consent:fixture-1', ...baseGrant, iat: NOW_SECONDS, exp: NOW_SECONDS + 300, ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KEY.kid })
    .setIssuer(typeof claims.iss === 'string' ? claims.iss : ISSUER)
    .setAudience(String(claims.aud ?? ALIAS))
    .sign(KEY.privateKey);
}

describe('v0.13.148 授权入口边界（不依赖数据库的拒绝/pending）', () => {
  test('无令牌/错 aud 令牌 → 401 带挑战头；旧 company.work 令牌 → 403；均不打开数据库', async () => {
    let gatewayCalls = 0;
    KEY ??= await keyFixture();
    const sessions = { ...fakeSessions({} as never), gateway: async () => { gatewayCalls++; throw new Error('db must not open'); } };
    const deps = { cfg, sessions, keys: KEY.keys, now: () => NOW };
    const none = await handleMcpAuthorization(request(undefined, {}), deps);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`);
    const wrongAud = await handleMcpAuthorization(request(await token({}, `${ORIGIN}/api/mcp/not-an-alias`), {}), deps);
    expect(wrongAud.status).toBe(401);
    const legacy = await handleMcpAuthorization(request(await token({ scope: 'openid company.work' }), {}), deps);
    expect(legacy.status).toBe(403);
    // 规范端点场景令牌（精确 aud=/api/mcp）可用于该入口，无回执仍 pending。
    const canonicalScenario = await handleMcpAuthorization(request(await token({}, CANONICAL), {}), deps);
    expect(canonicalScenario.status).toBe(202);
    expect(gatewayCalls).toBe(0);
  });

  test('无回执/空回执 → 202 pending 且不打开数据库、不返回范围', async () => {
    let gatewayCalls = 0;
    KEY ??= await keyFixture();
    const sessions = { ...fakeSessions({} as never), gateway: async () => { gatewayCalls++; throw new Error('db must not open'); } };
    const deps = { cfg, sessions, keys: KEY.keys, now: () => NOW };
    const value = await token();
    for (const body of [{}, { receipt: '' }, { requestedProjects: ['beta_proj'] }]) {
      const response = await handleMcpAuthorization(request(value, body), deps);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ status: 'pending', reason: 'authorization_receipt_required' });
    }
    expect(gatewayCalls).toBe(0);
  });

  test('假签名/错 issuer/过期/错 scope/错 client 回执 → 403，且不打开数据库', async () => {
    let gatewayCalls = 0;
    KEY ??= await keyFixture();
    const sessions = { ...fakeSessions({} as never), gateway: async () => { gatewayCalls++; throw new Error('db must not open'); } };
    const attacker = await keyFixture('other');
    const deps = { cfg, sessions, keys: KEY.keys, now: () => NOW };
    const value = await token();
    const forged = await new SignJWT({
      receipt_type: MCP_AUTHORIZATION_RECEIPT_TYPE, sub: 'auth-sub', client_id: 'client-a', scope: 'product.iterate', aud: ALIAS,
      jti: 'jti-forged', approved_by: 'owner-user', approval_ref: 'consent:forged', ...baseGrant,
      iat: NOW_SECONDS, exp: NOW_SECONDS + 300,
    }).setProtectedHeader({ alg: 'RS256', kid: attacker.kid }).setIssuer(ISSUER).setAudience(ALIAS).sign(attacker.privateKey);
    const cases = [
      forged,
      await receipt({ iss: 'https://evil.invalid' }),
      await receipt({ iat: NOW_SECONDS - 600, exp: NOW_SECONDS - 10 }),
      await receipt({ scope: 'product.ops' }),
      await receipt({ client_id: 'client-b' }),
      await receipt({ sub: 'other-sub' }),
      await receipt({ approved_by: 'not-owner' }),
      await receipt({ aud: CANONICAL }),
    ];
    for (const valueOfReceipt of cases) {
      const response = await handleMcpAuthorization(request(value, { receipt: valueOfReceipt }), deps);
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(text).not.toContain(valueOfReceipt);
      expect(text).not.toContain(value);
    }
    expect(gatewayCalls).toBe(0);
  });
});
