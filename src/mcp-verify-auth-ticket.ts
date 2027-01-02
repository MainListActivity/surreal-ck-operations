/**
 * MCP verify_auth_ticket（v0.13.152）。
 *
 * 在独立场景授权上下文中，为当前已批准项目签发隔离合成测试账号的登录验证票据：
 * - 合成账号只来自服务端可信配置（company_meta:mcp_verify_auth），禁止调用方自报邮箱/密码/用户名/账号 ID；
 * - 实际登录经注入的 runner 复用既有 ops_account_ensure / ops_login 能力，不伪造会话；
 * - 不要求员工任务租约，也不放宽员工/老板权限；缺配置或 runner → fail-closed。
 * - 票据仅出现在合法调用方的直接工具回执；审计必须经 verifyAuthTicketAuditSafe 剥除。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';

export const MCP_VERIFY_AUTH_RECORD = new RecordId('company_meta', 'mcp_verify_auth');

/** 合成账号别名必须带此前缀，避免误配真实客户/老板账号。 */
export const SYNTHETIC_ALIAS_PREFIX = 'MCP_SYNTH_';

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const ALIAS = /^[A-Z0-9][A-Z0-9_]{0,39}$/;

/** 与 ops/accounts.canonicalAlias 同规则；本文件不引入 accounts（避免 password→node:util 进 UI 图）。 */
function canonicalAlias(raw: unknown): string {
  const alias = typeof raw === 'string' ? raw.trim().toUpperCase().replaceAll('-', '_') : '';
  if (!ALIAS.test(alias)) fail('invalid', 'alias must be 1-40 letters, digits, - or _');
  return alias;
}

export interface VerifyAuthProjectConfig {
  /** 隔离合成账号别名（须以 MCP_SYNTH_ 开头）。 */
  alias: string;
  /** 可选环境名；缺省由 runner 按项目 broker 解析。 */
  env?: string;
}

export interface VerifyAuthConfig {
  projects: Record<string, VerifyAuthProjectConfig>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface VerifyAuthIssueContext {
  subject: string;
  authRevision?:number;
  enabled: boolean;
  /** 主体已批准项目。 */
  projects: readonly string[];
  /** 主体已批准岗位（用于核对 broker 角色门槛，不授予额外权）。 */
  roles: readonly string[];
}

export interface VerifyAuthTicketResult {
  project: string;
  env: string;
  alias: string;
  username: string;
  kind: 'customer';
  expiresAt: string;
  /**
   * 实际登录验证票据（会话句柄或短效访问令牌，按 runner/broker 实际支持）。
   * 仅出现在合法调用方的直接工具回执。
   */
  ticket: string;
  accountResult?: 'created' | 'repaired' | 'exists';
  /** 非秘密：票据用途与限制说明。 */
  limitations: string;
  /** 非秘密：续期/一次性边界说明。 */
  renewal: string;
}

/**
 * 实际执行 ensure+login 的注入端口。
 * 生产由具备 broker 能力的宿主注入；Worker/未注入 → not_configured。
 * 实现必须走真实受控登录，禁止编造会话。
 */
export interface VerifyAuthTicketRunner {
  issue(input: {
    project: string;
    env?: string;
    alias: string;
    subject: string;
  authRevision?:number;
    roles: readonly string[];
  }): Promise<{
    env: string;
    username: string;
    expiresAt: string;
    ticket: string;
    accountResult?: 'created' | 'repaired' | 'exists';
    limitations?: string;
    renewal?: string;
  }>;
}

const DEFAULT_LIMITATIONS =
  '票据仅用于当前授权项目的隔离合成账号登录验证；禁止冒充真实客户/老板/员工；不得写入报告、审计、日志或聊天。';
const DEFAULT_RENEWAL =
  '票据短效，有效期以本次返回的 expiresAt 为准；过期或授权撤销后须重新调用 verify_auth_ticket；不得延长或重复使用已失效票据。';

function fail(code: 'invalid' | 'not_configured' | 'forbidden', message: string, details?: Record<string, unknown>): never {
  throw new CompanyError(code, message, false, details);
}

function projectIdOf(value: unknown, field = 'project'): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', `${field} 必须是稳定项目 ID`);
  return value;
}

function assertSyntheticAlias(alias: string): string {
  const canonical = canonicalAlias(alias);
  if (!canonical.startsWith(SYNTHETIC_ALIAS_PREFIX)) {
    fail('forbidden', `合成账号别名必须以 ${SYNTHETIC_ALIAS_PREFIX} 开头；拒绝非隔离账号`);
  }
  return canonical;
}

/** 读取项目→合成账号映射；脏项跳过，不扩大。 */
export async function verifyAuthConfigOf(db: Surreal): Promise<VerifyAuthConfig> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $record;', {
    record: MCP_VERIFY_AUTH_RECORD,
  });
  const row = rows?.[0];
  if (!row || typeof row.projects !== 'object' || row.projects === null || Array.isArray(row.projects)) {
    return { projects: {} };
  }
  const projects: Record<string, VerifyAuthProjectConfig> = {};
  for (const [project, raw] of Object.entries(row.projects as Record<string, unknown>)) {
    if (!PROJECT_ID.test(project)) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.alias !== 'string') continue;
    try {
      const alias = assertSyntheticAlias(item.alias);
      const env = item.env === undefined ? undefined
        : (typeof item.env === 'string' && /^[a-z][a-z0-9_-]{0,40}$/.test(item.env) ? item.env : undefined);
      if (item.env !== undefined && env === undefined) continue;
      projects[project] = env ? { alias, env } : { alias };
    } catch { /* 脏项跳过 */ }
  }
  return {
    projects,
    ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
    ...(typeof row.updatedBy === 'string' ? { updatedBy: row.updatedBy } : {}),
  };
}

/**
 * 老板写入某项目的隔离合成账号映射（覆盖该项目条目）。
 * 仅存非秘密字段；不接受密码/令牌正文。
 */
export async function verifyAuthConfigSet(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<VerifyAuthConfig> {
  const project = projectIdOf(raw.project);
  for (const banned of ['password', 'token', 'secret', 'email', 'username', 'accountId', 'userId']) {
    if (raw[banned] !== undefined) fail('invalid', `不得通过 ${banned} 提交凭据或真实身份`);
  }
  if (raw.clear === true || raw.alias === undefined || raw.alias === null || raw.alias === '') {
    const current = await verifyAuthConfigOf(db);
    const projects = { ...current.projects };
    delete projects[project];
    const next: VerifyAuthConfig = {
      projects,
      updatedAt: new Date(now).toISOString(),
      updatedBy: actor,
    };
    await db.query(
      'UPSERT $record CONTENT { projects: $projects, updatedAt: $updatedAt, updatedBy: $updatedBy };',
      { record: MCP_VERIFY_AUTH_RECORD, ...next },
    );
    return next;
  }
  const alias = assertSyntheticAlias(String(raw.alias));
  const env = raw.env === undefined ? undefined : projectIdOf(raw.env, 'env');
  const current = await verifyAuthConfigOf(db);
  const projects = {
    ...current.projects,
    [project]: env ? { alias, env } : { alias },
  };
  const next: VerifyAuthConfig = {
    projects,
    updatedAt: new Date(now).toISOString(),
    updatedBy: actor,
  };
  await db.query(
    'UPSERT $record CONTENT { projects: $projects, updatedAt: $updatedAt, updatedBy: $updatedBy };',
    { record: MCP_VERIFY_AUTH_RECORD, ...next },
  );
  return next;
}

/**
 * 在主体授权与项目合成账号白名单下签发登录验证票据。
 * 每次调用重新核验 grant/配置；不接受调用方自报目标账号。
 */
export async function issueVerifyAuthTicket(
  db: Surreal,
  raw: Record<string, unknown>,
  ctx: VerifyAuthIssueContext,
  deps: { runner?: VerifyAuthTicketRunner },
): Promise<VerifyAuthTicketResult> {
  if (!ctx.enabled) fail('forbidden', '主体已停用');

  // 拒绝调用方自报身份/凭据或扩大范围的参数。
  for (const banned of [
    'email', 'password', 'username', 'user', 'userId', 'accountId', 'account', 'alias',
    'token', 'secret', 'customer', 'owner', 'employee', 'sub', 'organization', 'host',
  ]) {
    if (raw[banned] !== undefined) fail('invalid', `禁止参数 ${banned}：合成账号仅由服务端配置选择`);
  }

  const project = projectIdOf(raw.project);
  if (!ctx.projects.includes(project)) fail('forbidden', '项目不在当前主体授权范围内');
  if (!ctx.roles.length) fail('forbidden', '主体缺少岗位授权');

  const config = await verifyAuthConfigOf(db);
  const mapping = config.projects[project];
  if (!mapping) {
    fail('not_configured', '项目未配置隔离合成验证账号（company_meta:mcp_verify_auth）', {
      need: ['mcp.verify_auth.set', 'alias 须以 MCP_SYNTH_ 开头'],
      project,
    });
  }

  const alias = assertSyntheticAlias(mapping.alias);
  const env = typeof raw.env === 'string' ? projectIdOf(raw.env, 'env') : mapping.env;
  if (raw.env !== undefined && mapping.env && env !== mapping.env) {
    fail('forbidden', '请求环境与项目合成账号配置不一致');
  }

  if (!deps.runner) {
    fail('not_configured', '当前入口未注入安全登录签发能力（需具备 broker 的宿主）', {
      need: ['verifyAuthTicket runner', 'ops_account_ensure', 'ops_login'],
      project,
      alias,
    });
  }

  const issued = await deps.runner.issue({
    project,
    env,
    alias,
    subject: ctx.subject, ...(ctx.authRevision?{authRevision:ctx.authRevision}:{}),
    roles: ctx.roles,
  });

  if (typeof issued.ticket !== 'string' || !issued.ticket || issued.ticket.length > 8192) {
    fail('forbidden', '签发结果缺少合法票据，拒绝交付');
  }
  if (typeof issued.expiresAt !== 'string' || !issued.expiresAt) {
    fail('forbidden', '签发结果缺少 expiresAt，拒绝交付');
  }
  if (typeof issued.username !== 'string' || !issued.username) {
    fail('forbidden', '签发结果缺少 username，拒绝交付');
  }
  // 再次确认合成边界：用户名不得像老板/真实客户邮箱形态被误用为“已验证真人”。
  if (/@(?:owner|boss)\b/i.test(issued.username) || issued.username.toLowerCase().includes('owner')) {
    fail('forbidden', '签发结果疑似非合成身份，拒绝交付');
  }

  return {
    project,
    env: issued.env || env || 'production',
    alias,
    username: issued.username,
    kind: 'customer',
    expiresAt: issued.expiresAt,
    ticket: issued.ticket,
    ...(issued.accountResult ? { accountResult: issued.accountResult } : {}),
    limitations: issued.limitations ?? DEFAULT_LIMITATIONS,
    renewal: issued.renewal ?? DEFAULT_RENEWAL,
  };
}

/** 审计/日志用：剥除票据、密封密文与任何疑似秘密字段。 */
export function verifyAuthTicketAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  for (const key of [
    'ticket', 'sealedTicket', 'deliverySeal', 'token', 'accessToken',
    'password', 'secret', 'session', 'refreshToken', 'privateKey',
  ]) {
    delete row[key];
  }
  return row;
}
