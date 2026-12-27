/**
 * 老板签发的独立场景 MCP 授权接入（v0.13.149）。
 *
 * 路径固定前缀 `/api/mcp/g/<code>`：授权码 ≥256 位密码学安全随机，只在签发成功的老板直接回执显示完整接入地址一次。
 * 持久化只存 SHA-256 哈希、短脱敏前缀与非秘密元数据（沿用 schema 078 的 company_meta，无新表/迁移）。
 * 每次 MCP 请求实时核对状态与有效期；撤销/过期立即 401，不走 OAuth、不缓存权限、不冒充老板/员工。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { ROLES } from './contracts.ts';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord, type CoordinationGrant } from './coordination.ts';
import { MCP_PRINCIPALS_RECORD, type McpPrincipal } from './mcp-principals.ts';
import { isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';

/** 授权码字节数：32 × 8 = 256 位。 */
export const MCP_GRANT_CODE_BYTES = 32;
/** base64url(32 bytes) 无填充 → 43 字符。 */
export const MCP_GRANT_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** 固定路径前缀；授权码紧随其后，禁止额外段/穿越/查询。 */
export const MCP_GRANT_PATH_PREFIX = '/api/mcp/g/';
/** 默认有效期：24 小时。 */
export const MCP_GRANT_DEFAULT_TTL_SECONDS = 24 * 60 * 60;
/** 有效期上限：7 天。 */
export const MCP_GRANT_MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
/** 独立主体专用 provider：永不匹配员工实例，不冒充老板/员工/协调席。 */
export const MCP_GRANT_PROVIDER = 'mcp-grant';
/** 主体前缀：`mcp-grant:<id>`，与 OAuth sub / 员工 id 隔离。 */
export const MCP_GRANT_SUBJECT_PREFIX = 'mcp-grant:';
/** 列表/撤销用的非秘密 ID。 */
export const MCP_GRANT_ID_PATTERN = /^g_[a-z0-9]{16}$/;
export const MCP_GRANT_LABEL_MAX = 80;
export const MCP_GRANTS_RECORD = new RecordId('company_meta', 'mcp_grants');

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const ID_LIST_ITEM = /^[A-Za-z0-9_-]{1,128}$/;

export type McpGrantStatus = 'active' | 'revoked' | 'expired';

/** 持久化行：绝不含明文授权码或完整接入地址。 */
export interface McpGrantRecord {
  id: string;
  codeHash: string;
  codePrefix: string;
  subject: string;
  label: string;
  scope: McpScenarioScope;
  projects: string[];
  roles: string[];
  codeProjects?: string[];
  expiresAt: string;
  issuedAt: string;
  issuedBy: string;
  revokedAt?: string;
}

export interface McpGrantView {
  id: string;
  codePrefix: string;
  label: string;
  scope: McpScenarioScope;
  projects: string[];
  roles: string[];
  codeProjects?: string[];
  expiresAt: string;
  issuedAt: string;
  issuedBy: string;
  revokedAt?: string;
  status: McpGrantStatus;
}

export interface McpGrantIssueInput {
  label: string;
  scope: McpScenarioScope;
  projects: string[];
  roles?: string[];
  codeProjects?: string[];
  /** 有效期秒数；缺省 MCP_GRANT_DEFAULT_TTL_SECONDS，上限 MCP_GRANT_MAX_TTL_SECONDS。 */
  ttlSeconds?: number;
  /** 接入地址的 HTTPS origin（无路径）；完整 URL 只在签发回执出现一次。 */
  origin: string;
}

export interface McpGrantIssueResult extends McpGrantView {
  /** 完整接入地址；仅签发成功的直接回执；不得入库、审计明文或二次返回。 */
  url: string;
}

export interface McpGrantAuth {
  grant: McpGrantRecord;
  principal: McpPrincipal;
  coordination: CoordinationGrant;
  scopes: string[];
}

function fail(reason: string): never {
  throw new CompanyError('invalid', reason);
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return hexOf(hash);
}

/** 生成 ≥256 位密码学安全随机授权码（base64url）。 */
export function generateMcpGrantCode(): string {
  const bytes = new Uint8Array(MCP_GRANT_CODE_BYTES);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

export function mcpGrantCodePrefix(code: string): string {
  return code.slice(0, 4);
}

function newGrantId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `g_${hexOf(bytes)}`;
}

/** 严格解析 `/api/mcp/g/<code>`：拒绝畸形、穿越、双编码残留、附加段、空码。 */
export function parseMcpGrantPath(pathname: string): { code: string } | undefined {
  if (typeof pathname !== 'string' || !pathname.startsWith(MCP_GRANT_PATH_PREFIX)) return undefined;
  if (pathname.includes('\\') || pathname.includes('%') || pathname.includes('..')) return undefined;
  const rest = pathname.slice(MCP_GRANT_PATH_PREFIX.length);
  if (!rest || rest.includes('/') || rest.includes('?') || rest.includes('#') || rest.includes(';')) return undefined;
  if (!MCP_GRANT_CODE_PATTERN.test(rest)) return undefined;
  return { code: rest };
}

export function isMcpGrantPath(pathname: string): boolean {
  return pathname === MCP_GRANT_PATH_PREFIX.slice(0, -1) || pathname.startsWith(MCP_GRANT_PATH_PREFIX);
}

function stringList(value: unknown, field: string, pattern: RegExp): string[] {
  if (!Array.isArray(value)) fail(`${field} invalid`);
  const raw = value as unknown[];
  if (raw.length > 100) fail(`${field} invalid`);
  const items: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !pattern.test(item)) fail(`${field} 含非法值`);
    items.push(item);
  }
  return [...new Set(items)];
}

function parseOrigin(value: unknown): string {
  if (typeof value !== 'string') fail('origin 必须是无路径的 http(s) origin');
  let originUrl: URL;
  try {
    originUrl = new URL(value.trim());
  } catch {
    throw new CompanyError('invalid', 'origin 必须是无路径的 http(s) origin');
  }
  if ((originUrl.protocol !== 'https:' && originUrl.protocol !== 'http:') || originUrl.username || originUrl.password
    || originUrl.pathname !== '/' || originUrl.search || originUrl.hash) {
    fail('origin 必须是无路径的 http(s) origin');
  }
  // 生产只接受 https；http 仅本机环回供隔离测试。
  if (originUrl.protocol === 'http:' && originUrl.hostname !== '127.0.0.1' && originUrl.hostname !== 'localhost') {
    fail('origin 非本机时必须 https');
  }
  return originUrl.origin;
}

/** 校验并规范化签发输入；岗位缺省为空数组（明确最小安全默认，无通配）。 */
export function parseMcpGrantIssueInput(input: Record<string, unknown>): McpGrantIssueInput {
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || label.length > MCP_GRANT_LABEL_MAX) fail('label invalid');

  if (typeof input.scope !== 'string' || !isMcpScenarioScope(input.scope.trim())) {
    fail('scope 必须是单一场景 company.self_upgrade / product.iterate / product.ops');
  }
  const scope = input.scope.trim() as McpScenarioScope;

  const projects = stringList(input.projects, 'projects', PROJECT_ID);
  if (projects.length < 1) fail('projects 必须为非空明确项目列表');

  let roles: string[] = [];
  if (input.roles !== undefined) {
    const known = new Set<string>(ROLES);
    roles = stringList(input.roles, 'roles', ID_LIST_ITEM);
    if (roles.some((role) => !known.has(role))) fail('roles 含未知或保留岗位');
  }

  let codeProjects: string[] | undefined;
  if (input.codeProjects !== undefined) {
    const parsed = stringList(input.codeProjects, 'codeProjects', PROJECT_ID);
    if (parsed.some((project) => !projects.includes(project))) fail('codeProjects 必须为授权项目子集');
    if (parsed.length > 0 && (!roles.includes('engineering') || !roles.includes('qa'))) {
      fail('codeProjects 须显式授权 engineering 和 qa');
    }
    if (parsed.length > 0) codeProjects = parsed;
  }

  let ttlSeconds = MCP_GRANT_DEFAULT_TTL_SECONDS;
  if (input.ttlSeconds !== undefined) {
    if (typeof input.ttlSeconds !== 'number' || !Number.isInteger(input.ttlSeconds)
      || input.ttlSeconds < 60 || input.ttlSeconds > MCP_GRANT_MAX_TTL_SECONDS) {
      fail(`ttlSeconds 须为 60..${MCP_GRANT_MAX_TTL_SECONDS} 的整数秒`);
    }
    ttlSeconds = input.ttlSeconds as number;
  }

  const origin = parseOrigin(input.origin);
  return {
    label, scope, projects, roles, ttlSeconds, origin,
    ...(codeProjects ? { codeProjects } : {}),
  };
}

export function mcpGrantStatusOf(grant: McpGrantRecord, now = Date.now()): McpGrantStatus {
  if (grant.revokedAt) return 'revoked';
  if (Date.parse(grant.expiresAt) <= now) return 'expired';
  return 'active';
}

export function mcpGrantViewOf(grant: McpGrantRecord, now = Date.now()): McpGrantView {
  return {
    id: grant.id,
    codePrefix: grant.codePrefix,
    label: grant.label,
    scope: grant.scope,
    projects: [...grant.projects],
    roles: [...grant.roles],
    ...(grant.codeProjects?.length ? { codeProjects: [...grant.codeProjects] } : {}),
    expiresAt: grant.expiresAt,
    issuedAt: grant.issuedAt,
    issuedBy: grant.issuedBy,
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
    status: mcpGrantStatusOf(grant, now),
  };
}

/** 审计/列表用：去掉 url/code 等秘密字段。 */
export function mcpGrantAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  delete row.url;
  delete row.code;
  delete row.codeHash;
  return row;
}

function rowOf(value: unknown): McpGrantRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || !MCP_GRANT_ID_PATTERN.test(item.id)) return undefined;
  if (typeof item.codeHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.codeHash)) return undefined;
  if (typeof item.codePrefix !== 'string' || item.codePrefix.length < 1 || item.codePrefix.length > 8) return undefined;
  if (typeof item.subject !== 'string' || !item.subject.startsWith(MCP_GRANT_SUBJECT_PREFIX)) return undefined;
  if (typeof item.label !== 'string') return undefined;
  if (typeof item.scope !== 'string' || !isMcpScenarioScope(item.scope)) return undefined;
  if (!Array.isArray(item.projects) || !item.projects.every((p) => typeof p === 'string')) return undefined;
  if (!Array.isArray(item.roles) || !item.roles.every((r) => typeof r === 'string')) return undefined;
  if (typeof item.expiresAt !== 'string' || typeof item.issuedAt !== 'string' || typeof item.issuedBy !== 'string') return undefined;
  const codeProjects = item.codeProjects === undefined ? undefined
    : Array.isArray(item.codeProjects) && item.codeProjects.every((p) => typeof p === 'string')
      ? item.codeProjects as string[] : undefined;
  if (item.codeProjects !== undefined && !codeProjects) return undefined;
  return {
    id: item.id,
    codeHash: item.codeHash,
    codePrefix: item.codePrefix,
    subject: item.subject,
    label: item.label,
    scope: item.scope,
    projects: item.projects as string[],
    roles: item.roles as string[],
    ...(codeProjects?.length ? { codeProjects } : {}),
    expiresAt: item.expiresAt,
    issuedAt: item.issuedAt,
    issuedBy: item.issuedBy,
    ...(typeof item.revokedAt === 'string' ? { revokedAt: item.revokedAt } : {}),
  };
}

export async function mcpGrantsOf(db: Surreal): Promise<McpGrantRecord[]> {
  const [rows] = await db.query<[Array<{ grants?: unknown }>]>('SELECT grants FROM $record;', {
    record: MCP_GRANTS_RECORD,
  });
  const list = rows?.[0]?.grants;
  if (!Array.isArray(list)) return [];
  return list.map(rowOf).filter((item): item is McpGrantRecord => item !== undefined);
}

async function assertProjectsExist(db: Surreal, projects: string[]): Promise<void> {
  const ids = projects.map((id) => new RecordId('project', id));
  const [rows] = await db.query<[Array<{ id: unknown }>]>(
    'SELECT id FROM project WHERE id IN $ids;', { ids });
  const found = new Set((rows ?? []).map((row) => {
    const id = row.id;
    if (id instanceof RecordId) return id.id;
    if (typeof id === 'string') return id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
    return '';
  }).filter(Boolean));
  const missing = projects.filter((project) => !found.has(project));
  if (missing.length) throw new CompanyError('invalid', `项目不存在: ${missing.join(',')}`);
}

/**
 * 签发一张独立授权：生成随机码、登记独立主体 + 协调 grant、只持久化哈希。
 * 返回含完整 url 的回执；调用方必须只向已验证老板显示一次，审计不得写入 url。
 */
export async function mcpGrantIssue(
  db: Surreal,
  raw: Record<string, unknown>,
  issuer: string,
  now = Date.now(),
): Promise<McpGrantIssueResult> {
  const input = parseMcpGrantIssueInput(raw);
  await assertProjectsExist(db, input.projects);

  const code = generateMcpGrantCode();
  const codeHash = await sha256Hex(code);
  const id = newGrantId();
  const subject = `${MCP_GRANT_SUBJECT_PREFIX}${id}`;
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + (input.ttlSeconds ?? MCP_GRANT_DEFAULT_TTL_SECONDS) * 1000).toISOString();
  const grant: McpGrantRecord = {
    id,
    codeHash,
    codePrefix: mcpGrantCodePrefix(code),
    subject,
    label: input.label,
    scope: input.scope,
    projects: input.projects,
    roles: input.roles ?? [],
    ...(input.codeProjects?.length ? { codeProjects: input.codeProjects } : {}),
    expiresAt,
    issuedAt,
    issuedBy: issuer,
  };
  const principal: McpPrincipal = {
    sub: subject,
    providers: [MCP_GRANT_PROVIDER],
    label: input.label,
    enabled: true,
    updated_at: issuedAt,
  };
  const coordination: CoordinationGrant = {
    subject,
    enabled: true,
    projects: input.projects,
    tasks: [],
    roles: input.roles ?? [],
    ...(input.codeProjects?.length ? { codeProjects: input.codeProjects } : {}),
  };

  const existing = await mcpGrantsOf(db);
  if (existing.some((item) => item.codeHash === codeHash || item.id === id || item.subject === subject)) {
    throw new CompanyError('conflict', '授权签发冲突，请重试');
  }
  // 读出现有 principals，拒绝与老板/员工/旧主体碰撞。
  const [principalRows] = await db.query<[Array<{ principals?: unknown }>]>(
    'SELECT principals FROM $record;', { record: MCP_PRINCIPALS_RECORD });
  const principalsRaw = principalRows?.[0]?.principals;
  const principals = Array.isArray(principalsRaw) ? principalsRaw : [];
  if (principals.some((item) => typeof item === 'object' && item !== null
    && (item as { sub?: unknown }).sub === subject)) {
    throw new CompanyError('conflict', '独立主体已存在');
  }
  const nextPrincipals = [...principals.filter((item) => typeof item === 'object' && item !== null), principal];
  const nextGrants = [...existing, grant];

  try {
    await db.query(`BEGIN;
      LET $g = SELECT * FROM ONLY $grantsRecord;
      LET $p = SELECT * FROM ONLY $principalsRecord;
      IF ($g.grants ?? []) != $beforeGrants { THROW 'mcp grant conflict' };
      IF ($p.principals ?? []) != $beforePrincipals { THROW 'mcp grant conflict' };
      UPSERT ONLY $grantsRecord SET grants = $grants;
      UPSERT ONLY $principalsRecord SET principals = $principals;
      UPSERT ONLY $grant CONTENT $coordination;
      UPDATE ONLY $grant SET enabled = true, issuedBy = $issuer, issuedAt = time::now();
      COMMIT;`, {
      grantsRecord: MCP_GRANTS_RECORD,
      principalsRecord: MCP_PRINCIPALS_RECORD,
      beforeGrants: existing,
      beforePrincipals: principals,
      grants: nextGrants,
      principals: nextPrincipals,
      grant: coordinationRecord('grant', subject),
      coordination,
      issuer,
    });
  } catch (error) {
    if (/mcp grant conflict|transaction conflict/i.test((error as Error).message)) {
      throw new CompanyError('conflict', '授权签发冲突，请重试');
    }
    throw error;
  }

  return {
    ...mcpGrantViewOf(grant, now),
    url: `${input.origin}${MCP_GRANT_PATH_PREFIX}${code}`,
  };
}

export async function mcpGrantList(db: Surreal, now = Date.now()): Promise<{ grants: McpGrantView[] }> {
  const grants = await mcpGrantsOf(db);
  return {
    grants: grants
      .map((grant) => mcpGrantViewOf(grant, now))
      .sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : a.issuedAt > b.issuedAt ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

/** 按非秘密 ID 撤销；停用独立主体与协调 grant；已撤销幂等。 */
export async function mcpGrantRevoke(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<{ grant: McpGrantView }> {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!MCP_GRANT_ID_PATTERN.test(id)) throw new CompanyError('invalid', 'id invalid');
  const existing = await mcpGrantsOf(db);
  const current = existing.find((item) => item.id === id);
  if (!current) throw new CompanyError('not_found', '授权不存在');
  if (current.revokedAt) return { grant: mcpGrantViewOf(current, now) };

  const revokedAt = new Date(now).toISOString();
  const updated: McpGrantRecord = { ...current, revokedAt };
  const nextGrants = existing.map((item) => item.id === id ? updated : item);

  const [principalRows] = await db.query<[Array<{ principals?: unknown }>]>(
    'SELECT principals FROM $record;', { record: MCP_PRINCIPALS_RECORD });
  const principalsRaw = principalRows?.[0]?.principals;
  const principals = Array.isArray(principalsRaw) ? [...principalsRaw] : [];
  const nextPrincipals = principals.map((item) => {
    if (typeof item !== 'object' || item === null) return item;
    const row = item as Record<string, unknown>;
    if (row.sub !== current.subject) return item;
    return { ...row, enabled: false, updated_at: revokedAt };
  });

  try {
    await db.query(`BEGIN;
      LET $g = SELECT * FROM ONLY $grantsRecord;
      IF ($g.grants ?? []) != $beforeGrants { THROW 'mcp grant conflict' };
      UPSERT ONLY $grantsRecord SET grants = $grants;
      UPSERT ONLY $principalsRecord SET principals = $principals;
      UPDATE ONLY $grant SET enabled = false, revokedBy = $actor, revokedAt = time::now();
      COMMIT;`, {
      grantsRecord: MCP_GRANTS_RECORD,
      principalsRecord: MCP_PRINCIPALS_RECORD,
      beforeGrants: existing,
      grants: nextGrants,
      principals: nextPrincipals,
      grant: coordinationRecord('grant', current.subject),
      actor,
    });
  } catch (error) {
    if (/mcp grant conflict|transaction conflict/i.test((error as Error).message)) {
      throw new CompanyError('conflict', '授权状态已更新，请重试');
    }
    throw error;
  }
  return { grant: mcpGrantViewOf(updated, now) };
}

/**
 * 用路径授权码实时解析有效授权；未知/过期/撤销一律返回 undefined（调用方回 401，不回显秘密）。
 * 每次初始化、工具发现、调用与会话继续都必须走这里，禁止缓存旧权限。
 */
export async function mcpGrantAuthOf(
  db: Surreal,
  code: string,
  now = Date.now(),
): Promise<McpGrantAuth | undefined> {
  if (!MCP_GRANT_CODE_PATTERN.test(code)) return undefined;
  const codeHash = await sha256Hex(code);
  const grants = await mcpGrantsOf(db);
  const grant = grants.find((item) => item.codeHash === codeHash);
  if (!grant || mcpGrantStatusOf(grant, now) !== 'active') return undefined;

  const [principalRows] = await db.query<[Array<{ principals?: unknown }>]>(
    'SELECT principals FROM $record;', { record: MCP_PRINCIPALS_RECORD });
  const list = principalRows?.[0]?.principals;
  const principalRow = Array.isArray(list)
    ? list.find((item) => typeof item === 'object' && item !== null && (item as { sub?: unknown }).sub === grant.subject)
    : undefined;
  if (!principalRow || typeof principalRow !== 'object' || (principalRow as { enabled?: unknown }).enabled !== true) {
    return undefined;
  }
  const providers = Array.isArray((principalRow as { providers?: unknown }).providers)
    ? ((principalRow as { providers: unknown[] }).providers.filter((p): p is string => typeof p === 'string'))
    : [];
  if (providers.length !== 1 || providers[0] !== MCP_GRANT_PROVIDER) return undefined;

  const raw = await db.select<Record<string, unknown>>(coordinationRecord('grant', grant.subject));
  if (!raw || raw.enabled !== true || raw.subject !== grant.subject) return undefined;

  const principal: McpPrincipal = {
    sub: grant.subject,
    providers: [MCP_GRANT_PROVIDER],
    label: typeof (principalRow as { label?: unknown }).label === 'string'
      ? (principalRow as { label: string }).label : grant.label,
    enabled: true,
  };
  const coordination: CoordinationGrant = {
    subject: grant.subject,
    enabled: true,
    projects: [...grant.projects],
    tasks: [],
    roles: [...grant.roles],
    ...(grant.codeProjects?.length ? { codeProjects: [...grant.codeProjects] } : {}),
  };
  return { grant, principal, coordination, scopes: [grant.scope] };
}
