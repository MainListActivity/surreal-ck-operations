/**
 * 协调身份（#2357）：公司签发、可审计、可撤销的协调服务主体。它既不是员工，也不是老板。
 * - 令牌以 sckc_ 开头，签发时生成一次；库里只存 SHA-256 摘要，明文写入执行端 private/coord/<sub>.token（0600），
 *   签发命令的结果只返回路径。
 * - 登记存放在 company_meta:coordinator_principals 一条记录里（与 mcp_principals 同一模式，无新表、无迁移）。
 *   每次请求重读，撤销与过期立即生效。
 * - 默认拒绝：没有范围（项目、任务或岗位）或没有对应能力的主体读不到、也写不了任何东西。能力只在签发时显式给出。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { ROLES } from './contracts.ts';
import { CompanyError } from './core-errors.ts';

export const COORD_TOKEN_PREFIX = 'sckc_';
/** 能力只在签发时显式给出。读（read）与裁决（adjudicate）分开：只读身份不裁决，裁决身份也不必读。 */
export const COORD_CAPABILITIES = ['read', 'dispatch', 'return', 'unblock', 'takeover', 'adjudicate'] as const;
export type CoordCapability = (typeof COORD_CAPABILITIES)[number];
export const COORD_TTL_DAYS = { default: 30, max: 90 } as const;
export const COORD_PRINCIPALS_RECORD = new RecordId('company_meta', 'coordinator_principals');

const SUB = /^[a-z][a-z0-9-]{2,39}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const TASK = /^[A-Za-z0-9_-]{1,128}$/;
const DAY_MS = 86_400_000;

/** 授权范围：点名的项目、任务与岗位。三项都为空的主体什么也读不到。 */
export interface CoordScope {
  projects: string[];
  tasks: string[];
  roles: string[];
}

/** 对外视图：不含令牌摘要。撤销与过期的主体保留在登记里，便于审计。 */
export interface CoordPrincipal {
  sub: string;
  label: string;
  scope: CoordScope;
  capabilities: CoordCapability[];
  issued_at: string;
  expires_at: string;
  issued_by: string;
  enabled: boolean;
  revoked_at?: string;
  /** 库内令牌摘要（只在鉴权结果里带上，供写动作事务内复核凭证仍有效；whoami 与登记清单不输出）。 */
  digest?: string;
}

/** 库内记录：对外视图加令牌摘要。 */
interface StoredCoordPrincipal extends CoordPrincipal {
  digest: string;
}

export interface CoordIssue {
  sub: string;
  label: string;
  scope: CoordScope;
  capabilities: CoordCapability[];
  ttlDays: number;
}

const listOf = (value: unknown, field: string, max: number, accept: (item: string) => boolean): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max || value.some((item) => typeof item !== 'string' || !accept(item))) {
    throw new CompanyError('invalid', `${field} invalid`);
  }
  return [...new Set(value as string[])];
};
const isRole = (item: string): boolean => (ROLES as readonly string[]).includes(item);
const isCapability = (item: string): boolean => (COORD_CAPABILITIES as readonly string[]).includes(item);

/** 协调主体名；不合格抛 CompanyError('invalid')。 */
export function parseCoordSub(value: unknown): string {
  if (typeof value !== 'string' || !SUB.test(value)) throw new CompanyError('invalid', 'sub invalid');
  return value;
}

/** 签发输入校验：范围与能力必须显式给出；ttlDays 缺省 30 天、上限 90 天。 */
export function parseCoordIssue(input: Record<string, unknown>): CoordIssue {
  const sub = parseCoordSub(input.sub);
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length > 80) throw new CompanyError('invalid', 'label invalid');
  const scope: CoordScope = {
    projects: listOf(input.projects, 'projects', 20, (item) => PROJECT.test(item)),
    tasks: listOf(input.tasks, 'tasks', 50, (item) => TASK.test(item)),
    roles: listOf(input.roles, 'roles', ROLES.length, isRole),
  };
  if (scope.projects.length + scope.tasks.length + scope.roles.length === 0) {
    throw new CompanyError('invalid', 'scope invalid: name at least one project, task or role');
  }
  const capabilities = listOf(input.capabilities, 'capabilities', COORD_CAPABILITIES.length, isCapability) as CoordCapability[];
  if (capabilities.length === 0) throw new CompanyError('invalid', 'capabilities invalid: grant at least one');
  const ttlDays = input.ttlDays ?? COORD_TTL_DAYS.default;
  if (typeof ttlDays !== 'number' || !Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > COORD_TTL_DAYS.max) {
    throw new CompanyError('invalid', 'ttlDays invalid');
  }
  return { sub, label, scope, capabilities, ttlDays };
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** 新令牌：sckc_ 加 32 字节随机数的十六进制。 */
export function newCoordToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${COORD_TOKEN_PREFIX}${hex(bytes)}`;
}

/** 令牌摘要（SHA-256 十六进制）：库里只存它，令牌明文不落库。 */
export async function coordTokenDigest(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

const publicOf = (stored: StoredCoordPrincipal): CoordPrincipal => ({
  sub: stored.sub, label: stored.label, scope: stored.scope, capabilities: stored.capabilities,
  issued_at: stored.issued_at, expires_at: stored.expires_at, issued_by: stored.issued_by, enabled: stored.enabled,
  ...(stored.revoked_at ? { revoked_at: stored.revoked_at } : {}),
});

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** 读出一条登记；形状不符的条目忽略（即不是有效主体）。enabled 缺失视为停用。 */
function storedOf(value: unknown): StoredCoordPrincipal | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const row = value as Record<string, unknown>;
  const scope = typeof row.scope === 'object' && row.scope !== null ? (row.scope as Record<string, unknown>) : undefined;
  if (typeof row.sub !== 'string' || typeof row.digest !== 'string' || !scope
    || typeof row.issued_at !== 'string' || typeof row.expires_at !== 'string') return undefined;
  return {
    sub: row.sub,
    label: typeof row.label === 'string' ? row.label : '',
    scope: { projects: strings(scope.projects), tasks: strings(scope.tasks), roles: strings(scope.roles) },
    capabilities: strings(row.capabilities).filter(isCapability) as CoordCapability[],
    issued_at: row.issued_at,
    expires_at: row.expires_at,
    issued_by: typeof row.issued_by === 'string' ? row.issued_by : '',
    enabled: row.enabled === true,
    digest: row.digest,
    ...(typeof row.revoked_at === 'string' ? { revoked_at: row.revoked_at } : {}),
  };
}

async function storedPrincipalsOf(db: Surreal): Promise<StoredCoordPrincipal[]> {
  const [rows] = await db.query<[Array<{ principals?: unknown }>]>('SELECT principals FROM $record;', { record: COORD_PRINCIPALS_RECORD });
  const items = rows?.[0]?.principals;
  if (!Array.isArray(items)) return [];
  return items.map((item) => storedOf(item)).filter((item): item is StoredCoordPrincipal => item !== undefined);
}

async function savePrincipals(db: Surreal, principals: StoredCoordPrincipal[]): Promise<void> {
  await db.query('UPSERT $record SET principals = $principals;', { record: COORD_PRINCIPALS_RECORD, principals });
}

/** 全部协调主体的对外视图（不含摘要），含已撤销与已过期的。 */
export async function coordPrincipalList(db: Surreal): Promise<CoordPrincipal[]> {
  return (await storedPrincipalsOf(db)).map(publicOf);
}

/**
 * 登记是整份读改写（签发、撤销都整份覆写），同一执行端进程内必须串行：否则两者交错时，后写会用旧副本覆盖先写，
 * 被撤销的主体可能因此重新生效。读取（凭证判定）不排队。
 */
let registryQueue: Promise<unknown> = Promise.resolve();
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = registryQueue.then(work);
  registryQueue = run.catch(() => undefined);
  return run;
}

/**
 * 签发：生成令牌并登记（只存摘要）。主体名已存在（无论是否已撤销）即冲突，要换一个名字。
 * 明文令牌只返回给宿主一次，由宿主写入文件后即丢弃。
 */
export function issueCoordPrincipal(db: Surreal, issue: CoordIssue, opts: { now: Date; issuedBy: string }): Promise<{ principal: CoordPrincipal; token: string }> {
  return exclusive(() => issueLocked(db, issue, opts));
}

async function issueLocked(db: Surreal, issue: CoordIssue, opts: { now: Date; issuedBy: string }): Promise<{ principal: CoordPrincipal; token: string }> {
  const existing = await storedPrincipalsOf(db);
  if (existing.some((item) => item.sub === issue.sub)) throw new CompanyError('conflict', `conflict: 协调主体 ${issue.sub} 已签发过，请换一个名字`);
  const token = newCoordToken();
  const stored: StoredCoordPrincipal = {
    sub: issue.sub, label: issue.label, scope: issue.scope, capabilities: issue.capabilities,
    issued_at: opts.now.toISOString(), expires_at: new Date(opts.now.getTime() + issue.ttlDays * DAY_MS).toISOString(),
    issued_by: opts.issuedBy, enabled: true, digest: await coordTokenDigest(token),
  };
  await savePrincipals(db, [...existing, stored]);
  return { principal: publicOf(stored), token };
}

/** 撤销：记录保留，令牌立即失效；对已撤销的主体再撤销是空操作（不改记录）。 */
export function revokeCoordPrincipal(db: Surreal, sub: string, now: Date): Promise<CoordPrincipal> {
  return exclusive(() => revokeLocked(db, sub, now));
}

async function revokeLocked(db: Surreal, sub: string, now: Date): Promise<CoordPrincipal> {
  const existing = await storedPrincipalsOf(db);
  const target = existing.find((item) => item.sub === sub);
  if (!target) throw new CompanyError('not_found', `coordinator principal ${sub} not found`);
  if (!target.enabled) return publicOf(target);
  const next = existing.map((item) => (item.sub === sub ? { ...item, enabled: false, revoked_at: now.toISOString() } : item));
  await savePrincipals(db, next);
  return publicOf(next.find((item) => item.sub === sub) ?? target);
}

export type CoordAuth = { ok: true; principal: CoordPrincipal } | { ok: false; reason: string; sub?: string };

/**
 * 凭证识别。员工凭证（sck_）、老板令牌与未知令牌都是「协调凭证无效」，不带主体；
 * 撤销与过期的凭证能对应到主体，带上 sub 供调用方记 denied 审计。
 */
export async function authenticateCoord(db: Surreal, token: string | undefined, now: Date): Promise<CoordAuth> {
  if (!token || !token.startsWith(COORD_TOKEN_PREFIX)) return { ok: false, reason: '协调凭证无效' };
  const digest = await coordTokenDigest(token);
  const stored = (await storedPrincipalsOf(db)).find((item) => item.digest === digest);
  if (!stored) return { ok: false, reason: '协调凭证无效' };
  if (!stored.enabled) return { ok: false, reason: '协调凭证已撤销', sub: stored.sub };
  if (Date.parse(stored.expires_at) <= now.getTime()) return { ok: false, reason: '协调凭证已过期', sub: stored.sub };
  return { ok: true, principal: { ...publicOf(stored), digest: stored.digest } };
}

export interface CoordTaskFacts {
  id: string;
  project?: string;
  executorRole?: string;
  reviewerRole?: string;
}

/** 任务是否在授权范围内：点名的任务、授权的项目，或执行、复核岗位在授权岗位内。 */
export function coordInScope(scope: CoordScope, task: CoordTaskFacts): boolean {
  if (scope.tasks.includes(task.id)) return true;
  if (task.project !== undefined && scope.projects.includes(task.project)) return true;
  return [task.executorRole, task.reviewerRole].some((role) => role !== undefined && scope.roles.includes(role));
}

export interface CoordCommand {
  /** 需要的能力：读命令需要 read，写动作需要与动作同名的能力。 */
  capability?: CoordCapability;
  /** 带 taskId 的命令：读出任务后核对范围。 */
  taskBound: boolean;
}

/**
 * 协调身份能调用的全部命令（白名单）。不在表中的一律拒绝：老板专属命令（decide、approve、reject、reply、
 * guard.*、mcp.*、coord.principal.* 等）、员工命令与未知命令，都不因为持有协调身份而放行。
 */
export const COORD_COMMANDS: Readonly<Record<string, CoordCommand>> = {
  'coord.whoami': { taskBound: false },
  'coord.progress': { capability: 'read', taskBound: false },
  'coord.task': { capability: 'read', taskBound: true },
  'coord.seat': { capability: 'takeover', taskBound: false },
  'coord.dispatch': { capability: 'dispatch', taskBound: true },
  'coord.return': { capability: 'return', taskBound: true },
  'coord.unblock': { capability: 'unblock', taskBound: true },
  'coord.takeover': { capability: 'takeover', taskBound: false },
  // 裁决（#2365）：与读分开的能力，只放行到独立复核，不代替验收。
  'coord.adjudicate': { capability: 'adjudicate', taskBound: true },
};

/** 不读任务的判定：命令在白名单内，且主体持有它需要的能力。任务范围由调用方读出任务后核对。 */
export function judgeCoord(principal: CoordPrincipal, command: string): { allow: true; spec: CoordCommand } | { allow: false; reason: string } {
  const spec = Object.prototype.hasOwnProperty.call(COORD_COMMANDS, command) ? COORD_COMMANDS[command] : undefined;
  if (!spec) return { allow: false, reason: '协调身份不能调用该命令（老板专属或未开放）' };
  if (spec.capability && !principal.capabilities.includes(spec.capability)) {
    return { allow: false, reason: `未授予协调能力：${spec.capability}` };
  }
  return { allow: true, spec };
}
