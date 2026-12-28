/**
 * 公司 MCP 一次授权回执后端合同（v0.13.148）。
 *
 * POST /api/mcp/authorization：客户端携带现有公司 MCP Bearer 访问令牌与同一可信发行方签名的
 * 项目授权回执（JSON body { "receipt": "<JWT>" }）。服务端逐项校验访问令牌（JWT 验签、issuer、
 * 精确 aud、exp/nbf、client_id、sub、scope）与回执（同 issuer/JWKS 验签、精确 aud、sub、
 * client_id、scope、时效、jti、approved_by ∈ 配置老板名单、显式项目/岗位/任务范围），再以既有
 * company_meta 原子事务登记主体与协调 grant；无回执返回 pending，不创建任何授权。
 *
 * 硬锁：已停用/撤销的既有主体或 grant 优先于任何新令牌或回执，永不自动复活或覆盖；既有启用中的
 * 主体/grant 保持原范围，回执不能重复授权或扩大范围。任何响应与审计都不含令牌、回执原文或跨项目内容。
 */
import { decodeJwt, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { RecordId, type Surreal } from 'surrealdb';
import { audit } from '../../src/command-guard.ts';
import { CompanyError } from '../../src/core-errors.ts';
import { coordinationRecord } from '../../src/coordination.ts';
import { mcpIntrospection, mcpAgentSessionAllowed } from '../../src/mcp-agent-access.ts';
import { MCP_PRINCIPALS_RECORD, mcpPrincipalsOf, type McpPrincipal } from '../../src/mcp-principals.ts';
import {
  MCP_AUTHORIZATION_RECEIPT_TYPE, MCP_RECEIPT_CLOCK_SKEW_SECONDS, MCP_RECEIPT_MAX_STORED,
  MCP_RECEIPT_MAX_TTL_SECONDS, isValidApprovalRef, isValidReceiptJti, parseAuthorizationReceiptGrant,
  receiptScenarioScopes, receiptScopeMatches, type McpAuthorizationGrant,
} from '../../src/mcp-authorization.ts';
import {
  McpScopeError, mcpResourceBinding, mcpResourceForPath, mcpSupportedResources, resolveMcpAccess,
  type McpAccess,
} from '../../src/mcp-scopes.ts';
import { ALGORITHMS, jwksFor } from './auth/jwt.ts';
import type { Sessions } from './db.ts';
import type { Config } from './env.ts';
import { unauthorized, verifyMcpToken, type McpToken } from './mcp.ts';

const MAX_BODY_BYTES = 32 * 1024;
const MAX_RECEIPT_CHARS = 16 * 1024;
const BEARER = /^Bearer\s+(\S+)$/i;

export interface McpAuthorizationDeps {
  cfg: Config;
  sessions: Sessions;
  keys?: JWTVerifyGetKey;
  now?: () => Date;
  fetch?: typeof fetch;
}

export interface VerifiedAuthorizationReceipt {
  jti: string;
  sub: string;
  clientId: string;
  resource: string;
  scopes: string[];
  exp: number;
  iat: number;
  approvedBy: string;
  approvalRef: string;
  grant: McpAuthorizationGrant;
}

export interface AuthorizedRegistration {
  status: 'authorized';
  principal: McpPrincipal;
  grant: McpAuthorizationGrant;
}

export interface RejectedRegistration {
  status: 'rejected';
  httpStatus: 403 | 409;
  code: 'forbidden' | 'conflict';
  reason: string;
}

export type RegistrationOutcome = AuthorizedRegistration | RejectedRegistration;

class AuthorizationFailure extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409,
    readonly code: 'invalid' | 'unauthorized' | 'forbidden' | 'conflict',
    message: string,
    readonly challengeResource?: string,
  ) {
    super(message);
    this.name = 'AuthorizationFailure';
  }
}

const forbidden = (message = '授权回执无效或不被接受') => new AuthorizationFailure(403, 'forbidden', message);
const conflict = (message: string) => new AuthorizationFailure(409, 'conflict', message);
const invalid = (message: string) => new AuthorizationFailure(400, 'invalid', message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const keyOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.id === 'string') return value.id;
  return String(value ?? '').replace(/^project:/, '');
};

/** 校验同一可信发行方签名的项目授权回执；不信任任何请求参数或未签名内容。 */
export async function verifyAuthorizationReceipt(
  receipt: string,
  expected: { sub: string; clientId: string; resource: string; scopes: readonly string[] },
  cfg: Config,
  keys: JWTVerifyGetKey,
  nowSeconds: number,
): Promise<VerifiedAuthorizationReceipt> {
  if (typeof receipt !== 'string' || receipt.length === 0 || receipt.length > MAX_RECEIPT_CHARS) {
    throw forbidden();
  }
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(receipt, keys, {
      issuer: cfg.idp.issuer,
      audience: expected.resource,
      algorithms: ALGORITHMS,
      currentDate: new Date(nowSeconds * 1000),
    });
    payload = verified.payload;
  } catch {
    throw forbidden();
  }
  if (payload.receipt_type !== MCP_AUTHORIZATION_RECEIPT_TYPE) throw forbidden();
  if (typeof payload.aud !== 'string' || payload.aud !== expected.resource) throw forbidden();
  if (payload.sub !== expected.sub) throw forbidden();
  if (payload.client_id !== expected.clientId) throw forbidden();
  if (typeof payload.exp !== 'number' || !Number.isInteger(payload.exp) || payload.exp <= nowSeconds) throw forbidden();
  if (typeof payload.iat !== 'number' || !Number.isInteger(payload.iat) || payload.iat > nowSeconds + MCP_RECEIPT_CLOCK_SKEW_SECONDS) {
    throw forbidden();
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds)) throw forbidden();
  const ttl = payload.exp - payload.iat;
  if (ttl <= 0 || ttl > MCP_RECEIPT_MAX_TTL_SECONDS) throw forbidden();
  if (!isValidReceiptJti(payload.jti)) throw forbidden();
  if (!isValidApprovalRef(payload.approval_ref)) throw forbidden();
  if (typeof payload.approved_by !== 'string' || !cfg.ownerSubjects.includes(payload.approved_by)) throw forbidden();
  const receiptScopes = receiptScenarioScopes(payload.scope);
  if (!receiptScopes.ok || !receiptScopeMatches(receiptScopes.value, expected.scopes)) throw forbidden();
  const grant = parseAuthorizationReceiptGrant(payload);
  if (!grant.ok) throw forbidden();
  return {
    jti: payload.jti, sub: payload.sub, clientId: payload.client_id,
    resource: expected.resource, scopes: receiptScopes.value,
    exp: payload.exp, iat: payload.iat,
    approvedBy: payload.approved_by, approvalRef: payload.approval_ref,
    grant: grant.value,
  };
}

/** 校验请求 Bearer 令牌并返回其精确资源、场景 scope 与 client_id 绑定。 */
async function authorizeRequestToken(
  request: Request, cfg: Config, keys: JWTVerifyGetKey,
): Promise<{ token: McpToken; clientId: string; resource: string; scenarioScopes: string[] }> {
  const origin = new URL(request.url).origin;
  const canonical = mcpResourceForPath(origin, '/api/mcp');
  const header = request.headers.get('authorization');
  const match = header === null ? null : BEARER.exec(header.trim());
  if (!match) throw new AuthorizationFailure(401, 'unauthorized', '需要有效的公司 MCP 令牌', canonical);
  let aud: unknown;
  try { aud = decodeJwt(match[1]!).aud; } catch { throw new AuthorizationFailure(401, 'unauthorized', '令牌无效或已过期', canonical); }
  const supported = mcpSupportedResources(origin);
  if (typeof aud !== 'string' || !supported.includes(aud)) {
    throw new AuthorizationFailure(401, 'unauthorized', '令牌受众与受保护资源不匹配', canonical);
  }
  let token: McpToken;
  try {
    token = await verifyMcpToken(match[1]!, cfg, aud, keys);
  } catch {
    throw new AuthorizationFailure(401, 'unauthorized', '令牌无效或已过期', canonical);
  }
  const binding = mcpResourceBinding(aud, origin);
  if (!binding) throw new AuthorizationFailure(401, 'unauthorized', '令牌受众与受保护资源不匹配', canonical);
  let access: McpAccess;
  try {
    access = resolveMcpAccess(token.scopes, binding.path);
  } catch (error) {
    if (error instanceof McpScopeError) {
      throw new AuthorizationFailure(error.status, error.status === 401 ? 'unauthorized' : 'forbidden', error.message,
        error.status === 401 ? canonical : undefined);
    }
    throw error;
  }
  if (access.mode !== 'scenario' || access.scenarioScopes.length === 0) {
    throw forbidden('该令牌不支持一次授权回执（需要场景 scope）');
  }
  if (!token.clientId) throw forbidden('令牌缺少 client_id 声明，不能使用一次授权回执');
  return { token, clientId: token.clientId, resource: aud, scenarioScopes: access.scenarioScopes };
}

/**
 * 原子登记：只允许全新主体 + 全新 grant。既有停用/撤销记录是硬锁；既有启用登记保持原范围不覆盖。
 * 与 mcp.principal.set 共用同一 company_meta 记录，并用 principals + receipts 双快照 CAS 防止并发覆盖。
 */
export async function registerAuthorizedPrincipal(
  db: Surreal, receipt: VerifiedAuthorizationReceipt, nowSeconds: number,
): Promise<RegistrationOutcome> {
  const grant = receipt.grant;
  if (grant.projects.length > 0) {
    const projectRecords = grant.projects.map((project) => new RecordId('project', project));
    const [rows] = await db.query<[Array<{ id?: unknown }>]>('SELECT id FROM project WHERE id IN $projects;', { projects: projectRecords });
    const found = new Set((rows ?? []).map((row) => keyOf(row.id)));
    if (grant.projects.some((project) => !found.has(project))) {
      return { status: 'rejected', httpStatus: 403, code: 'forbidden', reason: '授权范围中的项目不存在或不可用' };
    }
  }

  const [rows] = await db.query<[Array<{ principals?: unknown; receipts?: unknown }>]>(
    'SELECT principals, receipts FROM $record;', { record: MCP_PRINCIPALS_RECORD });
  const current = rows?.[0] ?? {};
  const beforePrincipals = Array.isArray(current.principals) ? current.principals : [];
  const beforeReceipts = Array.isArray(current.receipts) ? current.receipts : [];
  const existing = beforePrincipals.find((item) => isRecord(item) && item.sub === receipt.sub);
  const existingGrant = await db.select<Record<string, unknown>>(coordinationRecord('grant', receipt.sub));

  // 硬锁优先：显式停用/吊销的既有主体或 grant 永远不能被新回执登记、覆盖或复活。
  if (existing && existing.enabled !== true) {
    return { status: 'rejected', httpStatus: 403, code: 'forbidden', reason: '主体已停用或撤销，不能由授权回执自动恢复' };
  }
  if (existingGrant && existingGrant.enabled !== true) {
    return { status: 'rejected', httpStatus: 403, code: 'forbidden', reason: '授权已停用或撤销，不能由授权回执自动恢复' };
  }
  // 唯一回执标识重放：已消费的 jti 拒绝（含旧回执在停用后重放）。
  if (beforeReceipts.some((item) => isRecord(item) && item.jti === receipt.jti)) {
    return { status: 'rejected', httpStatus: 409, code: 'conflict', reason: '授权回执已使用，重放被拒绝' };
  }
  // 既有启用中的主体或 grant 保持原范围，回执不能重复授权或扩大范围。
  if (existing) {
    return { status: 'rejected', httpStatus: 409, code: 'conflict', reason: '主体已存在登记，授权回执不能覆盖或扩大既有授权' };
  }
  if (existingGrant) {
    return { status: 'rejected', httpStatus: 409, code: 'conflict', reason: '授权记录已存在，授权回执不能覆盖或扩大既有授权' };
  }

  const nowIso = new Date(nowSeconds * 1000).toISOString();
  const principal: McpPrincipal = {
    sub: receipt.sub, providers: grant.providers, label: grant.label, enabled: true, updated_at: nowIso,
  };
  const nextPrincipals = [...beforePrincipals, principal];
  const receiptEntry = {
    jti: receipt.jti, sub: receipt.sub, client_id: receipt.clientId, aud: receipt.resource,
    scope: receipt.scopes.join(' '), exp: receipt.exp, approved_by: receipt.approvedBy, at: nowIso,
  };
  const keptReceipts = beforeReceipts.filter((item) => isRecord(item) && typeof item.exp === 'number' && item.exp > nowSeconds);
  const nextReceipts = [...keptReceipts, receiptEntry].slice(-MCP_RECEIPT_MAX_STORED);
  const coordination = {
    subject: receipt.sub, enabled: true, projects: grant.projects, tasks: grant.tasks, roles: grant.roles,
    ...(grant.codeProjects ? { codeProjects: grant.codeProjects } : {}),
  };

  try {
    await db.query(`BEGIN;
      LET $current = SELECT * FROM ONLY $record;
      IF ($current.principals ?? []) != $before { THROW 'principal registration conflict' };
      IF ($current.receipts ?? []) != $receipts_before { THROW 'receipt registration conflict' };
      LET $g = SELECT * FROM ONLY $grant;
      IF $g != NONE { THROW 'authorization grant conflict' };
      UPSERT ONLY $record SET principals = $principals, receipts = $receipts;
      UPSERT ONLY $grant CONTENT $coordination;
      UPDATE ONLY $grant SET enabled = true, issuedBy = $issuer, issuedAt = time::now();
      COMMIT;`, {
      record: MCP_PRINCIPALS_RECORD,
      before: beforePrincipals,
      receipts_before: beforeReceipts,
      principals: nextPrincipals,
      receipts: nextReceipts,
      grant: coordinationRecord('grant', receipt.sub),
      coordination,
      issuer: 'mcp.authorization.receipt',
    });
  } catch (error) {
    if (/principal registration conflict|receipt registration conflict|authorization grant conflict|transaction conflict/i
      .test((error as Error).message)) {
      return { status: 'rejected', httpStatus: 409, code: 'conflict', reason: '主体或授权已变化，授权回执不能覆盖或重复登记' };
    }
    throw error;
  }
  return { status: 'authorized', principal, grant };
}

const jsonResponse = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function auditAuthorization(
  db: Surreal, sub: string, outcome: 'ok' | 'denied', reason?: string,
): Promise<void> {
  try {
    await audit(db, {
      actorKind: 'agent',
      actor: `mcp:${sub}`,
      command: 'mcp.authorization',
      args: {},
      outcome,
      ...(reason ? { reason: `mcp:${reason}` } : {}),
      ...(outcome === 'ok' ? { result: { status: 'authorized' } } : {}),
      summary: outcome === 'ok' ? 'mcp.authorization 按可信授权回执登记主体与范围' : 'mcp.authorization 拒绝或未登记',
    });
  } catch {
    /* 审计失败不覆盖原结果；响应仍按登记结论返回。 */
  }
}

/** POST /api/mcp/authorization 处理器。 */
export async function handleMcpAuthorization(request: Request, deps: McpAuthorizationDeps): Promise<Response> {
  try {
    const keys = deps.keys ?? jwksFor(deps.cfg.idp.jwksUrl);
    const { token, clientId, resource, scenarioScopes } = await authorizeRequestToken(request, deps.cfg, keys);
    const credential = BEARER.exec((request.headers.get('authorization') ?? '').trim())?.[1];
    if (deps.cfg.gateway) {
      const introspection=credential ? await mcpIntrospection(deps.cfg.idp.issuer,deps.cfg.gateway,credential,deps.fetch) : {active:false};
      if (!introspection.active) return unauthorized(resource);
      const guardDb=await deps.sessions.gateway();
      try {
        const principal=(await mcpPrincipalsOf(guardDb)).find(p=>p.sub===token.sub);
        if (principal?.cloudAgent && (!principal.enabled || scenarioScopes.length!==1 || scenarioScopes[0]!==principal.cloudAgent.scope ||
            principal.cloudAgent.tenantId!==deps.cfg.idp.tenantId || !await mcpAgentSessionAllowed(guardDb,token.sub,introspection.sessionId)))
          return unauthorized(resource);
      } finally { await guardDb.close().catch(()=>undefined); }
    }

    let raw: string;
    try { raw = await request.text(); } catch { throw invalid('请求体不是合法的 JSON'); }
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) throw invalid('请求体过大');
    let body: unknown;
    try { body = raw.length ? JSON.parse(raw) : {}; } catch { throw invalid('请求体不是合法的 JSON'); }
    if (!isRecord(body)) throw invalid('请求体必须是对象');
    const receipt = body.receipt;
    if (receipt === undefined || receipt === null || receipt === '') {
      // 无受信授权证据：pending 待确认，不登记、不返回任何授权/范围。
      return jsonResponse(202, { status: 'pending', reason: 'authorization_receipt_required' });
    }
    if (typeof receipt !== 'string') throw invalid('receipt 必须是字符串');

    const nowSeconds = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
    const verified = await verifyAuthorizationReceipt(
      receipt, { sub: token.sub, clientId, resource, scopes: scenarioScopes }, deps.cfg, keys, nowSeconds);

    const db = await deps.sessions.gateway();
    try {
      const outcome = await registerAuthorizedPrincipal(db, verified, nowSeconds);
      if (outcome.status === 'rejected') {
        await auditAuthorization(db, token.sub, 'denied', outcome.code);
        return jsonResponse(outcome.httpStatus, { error: { code: outcome.code, message: outcome.reason } });
      }
      await auditAuthorization(db, token.sub, 'ok');
      return jsonResponse(200, {
        status: 'authorized',
        registered: true,
        sub: outcome.principal.sub,
        resource,
        providers: outcome.principal.providers,
        scope: {
          projects: outcome.grant.projects,
          tasks: outcome.grant.tasks,
          roles: outcome.grant.roles,
          ...(outcome.grant.codeProjects ? { codeProjects: outcome.grant.codeProjects } : {}),
        },
      });
    } finally {
      await db.close().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof AuthorizationFailure) {
      if (error.challengeResource) return unauthorized(error.challengeResource);
      return jsonResponse(error.status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof CompanyError) {
      const status = error.code === 'invalid' ? 400 : error.code === 'unauthorized' ? 401 : 403;
      return jsonResponse(status, { error: { code: error.code, message: error.message } });
    }
    console.error('mcp authorization error', error instanceof Error ? error.message : 'unknown');
    return jsonResponse(500, { error: { code: 'internal', message: '授权登记失败' } });
  }
}
