/**
 * 公司 MCP 一次授权回执的纯合同（v0.13.148）。
 *
 * 回执是由同一可信发行方（与访问令牌相同 issuer/JWKS）签名的 JWT；本文件只校验回执声明里的
 * 授权范围形状与值域，不信任请求体/查询参数/元数据/裸 scope/自报项目。JWT 验签、时间、issuer、
 * aud、client_id、sub、scope 绑定与数据库原子登记在 owner-end/src/mcp-authorization.ts。
 *
 * 回执范围只能收窄或等于老板显式批准的项目/岗位/任务；服务端绝不从 OAuth scope 推导
 * projects/roles/codeProjects，也绝不自动赋予 owner/admin 或运维写权。
 */
import { ROLES } from './contracts.ts';
import { MCP_PRINCIPAL_PROVIDER } from './mcp-principals.ts';

/** 回执类型标识（payload.receipt_type 必须精确等于此值）。 */
export const MCP_AUTHORIZATION_RECEIPT_TYPE = 'company.mcp.authorization.v1';
/** 回执最大寿命（秒）；过期、过长或 iat 超前一律拒绝。 */
export const MCP_RECEIPT_MAX_TTL_SECONDS = 3600;
/** 允许的时钟偏差（秒），只用于 iat 不能明显来自未来。 */
export const MCP_RECEIPT_CLOCK_SKEW_SECONDS = 60;
/** 已消费回执保留上限（过期项在写入时清理）；只存 jti 等非秘密元数据。 */
export const MCP_RECEIPT_MAX_STORED = 500;
/** 自动登记明确不接受的 provider：老板/管理员保留名与 Dot 专属 provider（须走既有手工登记）。 */
export const MCP_RECEIPT_RESERVED_PROVIDERS: readonly string[] = ['owner', 'admin', 'chatgpt-dot'];
const ID_LIST_ITEM = /^[A-Za-z0-9_-]{1,128}$/;
const JTI = /^[A-Za-z0-9_.:-]{1,128}$/;
const APPROVAL_REF = /^[A-Za-z0-9_.:-]{1,200}$/;

export interface McpAuthorizationGrant {
  providers: string[];
  label: string;
  projects: string[];
  tasks: string[];
  roles: string[];
  /** 只有回执显式包含且为授权项目子集时才存在；不从 OAuth scope 推导。 */
  codeProjects?: string[];
}

export type McpParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = <T>(reason: string): McpParseResult<T> => ({ ok: false, reason });

function listOf(claims: Record<string, unknown>, name: string): McpParseResult<string[]> {
  const value = claims[name];
  if (!Array.isArray(value) || value.length > 100 ||
      value.some((item) => typeof item !== 'string' || !ID_LIST_ITEM.test(item))) {
    return fail(`${name} 无效`);
  }
  return { ok: true, value: [...new Set(value as string[])] };
}

/** 解析并校验回执里的显式授权范围；任何越界/保留项都拒绝。 */
export function parseAuthorizationReceiptGrant(claims: Record<string, unknown>): McpParseResult<McpAuthorizationGrant> {
  const rawProviders = claims.providers;
  if (!Array.isArray(rawProviders) || rawProviders.length < 1 || rawProviders.length > 8 ||
      rawProviders.some((item) => typeof item !== 'string' || !MCP_PRINCIPAL_PROVIDER.test(item))) {
    return fail('providers 无效');
  }
  const providers = [...new Set(rawProviders as string[])];
  if (providers.some((item) => MCP_RECEIPT_RESERVED_PROVIDERS.includes(item))) return fail('providers 含保留项');
  if (providers.includes('company-coordinator') && (providers.length !== 1 || providers[0] !== 'company-coordinator')) {
    return fail('协调身份必须为专用 company-coordinator 主体');
  }

  const rawLabel = claims.label;
  if (rawLabel !== undefined && (typeof rawLabel !== 'string' || rawLabel.trim().length > 80)) return fail('label 无效');
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';

  const projects = listOf(claims, 'projects');
  if (!projects.ok) return projects;
  const tasks = listOf(claims, 'tasks');
  if (!tasks.ok) return tasks;
  const roles = listOf(claims, 'roles');
  if (!roles.ok) return roles;
  if (!roles.value.length) return fail('必须显式指定岗位范围');
  if (!projects.value.length && !tasks.value.length) return fail('必须显式指定项目或任务范围');
  const knownRoles = new Set<string>(ROLES);
  if (roles.value.some((role) => !knownRoles.has(role))) return fail('roles 含未知或保留岗位');

  let codeProjects: string[] | undefined;
  if (claims.codeProjects !== undefined) {
    const parsed = listOf(claims, 'codeProjects');
    if (!parsed.ok) return parsed;
    if (parsed.value.some((project) => !projects.value.includes(project))) return fail('codeProjects 必须为授权项目子集');
    if (parsed.value.length > 0 &&
        (!roles.value.includes('engineering') || !roles.value.includes('qa'))) {
      return fail('codeProjects 须显式授权 engineering 和 qa');
    }
    if (parsed.value.length > 0) codeProjects = parsed.value;
  }

  return {
    ok: true,
    value: {
      providers, label, projects: projects.value, tasks: tasks.value, roles: roles.value,
      ...(codeProjects ? { codeProjects } : {}),
    },
  };
}

/** 回执 scope 解析：只允许 openid 与三个场景 scope；返回去掉 openid 后的场景集合。 */
export function receiptScenarioScopes(value: unknown): McpParseResult<string[]> {
  if (typeof value !== 'string') return fail('回执缺少 scope');
  const tokens = value.split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return fail('回执 scope 为空');
  const known = new Set(['openid', 'company.self_upgrade', 'product.iterate', 'product.ops']);
  if (tokens.some((scope) => !known.has(scope))) return fail('回执 scope 含未知值');
  const scenario = [...new Set(tokens.filter((scope) => scope !== 'openid'))];
  if (scenario.length === 0) return fail('回执 scope 缺少场景 scope');
  return { ok: true, value: scenario.sort() };
}

/** 回执场景集合必须与访问令牌实际携带的场景 scope 完全相等（不能多也不能少）。 */
export function receiptScopeMatches(receiptScopes: readonly string[], tokenScopes: readonly string[]): boolean {
  const expected = [...new Set(tokenScopes)].sort();
  const actual = [...new Set(receiptScopes)].sort();
  return expected.length === actual.length && expected.every((scope, index) => scope === actual[index]);
}

export function isValidReceiptJti(value: unknown): value is string {
  return typeof value === 'string' && JTI.test(value);
}

export function isValidApprovalRef(value: unknown): value is string {
  return typeof value === 'string' && APPROVAL_REF.test(value);
}
