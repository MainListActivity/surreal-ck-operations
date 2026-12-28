/**
 * GitHub App 安装凭据签发（v0.13.150）。
 *
 * 用老板预先配置的 App ID / Installation ID / 私钥路径，向 GitHub 请求
 * 仅含确切仓库与最小权限的短期安装 access token。私钥与 token 永不入库、
 * 不进审计明文；测试注入合成密钥与受控 fetch，不触网。
 *
 * GitHub 行为边界（以官方 REST 为准）：
 * - 安装 token 通常约 1 小时；本仓记录供应商 expires_at，不假称两小时。
 * - workflows 权限仅支持 write（无 read）。
 * - 未传 repositories/repository_ids 时 token 覆盖安装下全部仓——本仓禁止该用法。
 * - 响应权限/仓库宽于请求 → fail-closed，不交付。
 * - 可用 DELETE /installation/token 撤销当前持有的 token；本仓不持久化 token，
 *   交付后无法代为撤销，残留窗口以供应商为准。
 */
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { CompanyError } from './core-errors.ts';
import { hostIO } from './host-io.ts';

/** 本仓请求的最小仓库权限；缺一不可，也不申请更宽。 */
export const REPO_ACCESS_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  actions: 'write',
  checks: 'write',
  workflows: 'write',
  metadata: 'read',
} as const;

export type RepoAccessPermissionName = keyof typeof REPO_ACCESS_PERMISSIONS;
export type RepoAccessPermissionLevel = (typeof REPO_ACCESS_PERMISSIONS)[RepoAccessPermissionName];

export const REPO_ACCESS_PERMISSION_NAMES = Object.keys(REPO_ACCESS_PERMISSIONS) as RepoAccessPermissionName[];

/** GitHub owner/repo 确切形态；拒绝通配、组织级、路径穿越。 */
export const GITHUB_REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER_LOGIN = /^[A-Za-z0-9_.-]{1,64}$/;

export interface GithubAppConfig {
  /** GitHub App 数字 ID。 */
  appId: number;
  /** 安装数字 ID。 */
  installationId: number;
  /**
   * 私钥 PEM 文件绝对路径（权限必须 600）。只存路径，不存私钥内容。
   * 老板管理真正私钥；本仓不搜索、不猜测路径。
   */
  privateKeyFile: string;
  /** 配置写入时间（ISO）。 */
  configuredAt: string;
  /** 配置人（老板主体）。 */
  configuredBy: string;
}

export interface GithubAppStatus {
  configured: boolean;
  appId?: number;
  installationId?: number;
  privateKeyFileSet: boolean;
  configuredAt?: string;
  configuredBy?: string;
  /** 待配置项（脱敏）；已齐则为空。 */
  missing: string[];
}

export interface InstallationTokenRequest {
  /** 已批准的确切 owner/repo（用于返回核对；缺 repositoryIds 时也用于短名签发）。 */
  repositories: string[];
  /** 优先路径：该 installation 内已批准仓库的唯一数字 ID。 */
  repositoryIds?: number[];
  permissions: Readonly<Record<string, string>>;
}

/** GitHub 签发响应里的仓库身份：数字 ID + 确切 full_name。 */
export interface IssuedRepository {
  id: number;
  fullName: string;
}

export interface InstallationTokenResult {
  /** 短期安装凭据；仅交付给当前合法调用方，禁止进审计/日志。 */
  token: string;
  /** 供应商实际 expires_at（ISO）。 */
  expiresAt: string;
  /** 实际授权的确切仓库 slug（owner/repo）。 */
  repositories: string[];
  /** 实际授权的仓库 ID（与 repositories 一一对应）。 */
  repositoryIds?: number[];
  /** 实际返回的权限（已与请求核对）。 */
  permissions: Record<string, string>;
  installationId: number;
  appId: number;
}

export interface GithubAppClient {
  createInstallationToken(input: {
    appId: number;
    installationId: number;
    privateKeyPem: string;
    /** 已批准的确切 owner/repo。 */
    repositories: string[];
    /** 若已解析出唯一 ID，则优先以 repository_ids 签发（不再传 repositories）。 */
    repositoryIds?: number[];
    permissions: Readonly<Record<string, string>>;
    now?: number;
  }): Promise<InstallationTokenResult>;
  /**
   * 可选：把已批准 slug 解析为指定 installation 内唯一的 repository_ids。
   * 失败/不可解析时抛出（fail-closed）；缺省表示不支持 ID 映射，调用方走受约束的短名路径。
   */
  resolveRepositoryIds?(input: {
    appId: number;
    installationId: number;
    privateKeyPem: string;
    repositories: string[];
    now?: number;
  }): Promise<number[]>;
  /** 若持有 token，可主动撤销；交付后本仓通常不再持有。 */
  revokeInstallationToken?(token: string): Promise<void>;
}

export type GithubFetch = (input: string, init?: RequestInit) => Promise<Response>;

const API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const JWT_TTL_SECONDS = 8 * 60; // GitHub 要求 iat 略早、exp ≤ 10 分钟；取 8 分钟留余量。

function fail(code: 'invalid' | 'not_configured' | 'forbidden' | 'unavailable', message: string, details?: Record<string, unknown>): never {
  throw new CompanyError(code, message, false, details);
}

export function assertExactRepoSlug(value: string, field = 'repository'): string {
  const slug = value.trim();
  if (!GITHUB_REPO_SLUG.test(slug)) fail('invalid', `${field} 必须是确切 owner/repo，禁止通配或组织级`);
  if (slug.includes('*') || slug.includes('?') || slug.includes('..')) fail('invalid', `${field} 非法`);
  return slug;
}

export function assertExactRepoSlugs(values: readonly string[], field = 'repositories'): string[] {
  if (!Array.isArray(values) || values.length === 0) fail('invalid', `${field} 不能为空`);
  if (values.length > 100) fail('invalid', `${field} 最多 100 个`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') fail('invalid', `${field} 项必须是字符串`);
    const slug = assertExactRepoSlug(raw, field);
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(slug);
  }
  if (!out.length) fail('invalid', `${field} 不能为空`);
  return out;
}

/** 精确数字仓库 ID 列表：非空、正整数、不重复、最多 500。 */
export function assertExactRepoIds(values: readonly number[]): number[] {
  if (!Array.isArray(values) || values.length === 0) fail('invalid', 'repository_ids 不能为空');
  if (values.length > 500) fail('invalid', 'repository_ids 最多 500 个');
  const out: number[] = [];
  const seen = new Set<number>();
  for (const id of values) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) fail('invalid', 'repository_ids 项必须是正整数');
    if (seen.has(id)) fail('invalid', 'repository_ids 不能重复');
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 权限对象是否恰好等于本仓最小集（不多不少、级别一致）。 */
export function permissionsExactMatch(
  actual: Readonly<Record<string, string>> | undefined,
  expected: Readonly<Record<string, string>> = REPO_ACCESS_PERMISSIONS,
): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (actual[key] !== expected[key]) return false;
  }
  return true;
}

/** 实际权限是否宽于请求（多出键或同键更高等级）。 */
export function permissionsWiderThan(
  actual: Readonly<Record<string, string>> | undefined,
  requested: Readonly<Record<string, string>>,
): boolean {
  if (!actual) return true;
  const rank = (level: string): number => (level === 'admin' ? 3 : level === 'write' ? 2 : level === 'read' ? 1 : 0);
  for (const [key, level] of Object.entries(actual)) {
    const want = requested[key];
    if (want === undefined) return true;
    if (rank(level) > rank(want)) return true;
  }
  return false;
}

function loadPrivateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    fail('not_configured', 'GitHub App 私钥无法解析（请核对 PEM 与文件权限 600）');
  }
}

/** 以 App 身份签发短 JWT（RS256）；iat 回拨 60s 防时钟偏差。 */
export function signGithubAppJwt(appId: number, privateKeyPem: string, now = Date.now()): string {
  if (!Number.isSafeInteger(appId) || appId <= 0) fail('invalid', 'appId 无效');
  const key = loadPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'rsa') fail('not_configured', 'GitHub App 私钥必须是 RSA PEM');
  const nowSec = Math.floor(now / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + JWT_TTL_SECONDS,
    iss: String(appId),
  })).toString('base64url');
  const data = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(data);
  signer.end();
  return `${data}.${signer.sign(key).toString('base64url')}`;
}

function githubHeaders(authorization: string): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    authorization,
    'x-github-api-version': API_VERSION,
    'user-agent': 'sck-company-repo-access',
  };
}

function sanitizeGithubError(status: number, bodyText: string): string {
  let message = `GitHub API ${status}`;
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown; documentation_url?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      // 去掉可能夹带的 token/路径；只保留短消息。
      message = parsed.message.replace(/ghs_[A-Za-z0-9_]+/g, '[redacted]')
        .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, '[redacted]')
        .slice(0, 200);
    }
  } catch { /* 非 JSON 时只用状态码 */ }
  return message;
}

/** 解析并精确核对签发响应中的仓库集合：full_name 与 ID 都必须存在且与已批准集合一致（不缺不多）。 */
export function issuedRepositoriesOf(raw: unknown, approved: readonly string[]): IssuedRepository[] {
  if (!Array.isArray(raw)) fail('forbidden', 'GitHub 签发响应缺少 repositories，拒绝交付（禁止安装级全仓）');
  const out: IssuedRepository[] = [];
  const names = new Set<string>();
  const ids = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') fail('forbidden', 'GitHub 签发响应仓库条目无效，拒绝交付');
    const id = (item as { id?: unknown }).id;
    const full = (item as { full_name?: unknown }).full_name;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      fail('forbidden', 'GitHub 签发响应仓库缺少合法数字 ID，拒绝交付');
    }
    if (typeof full !== 'string' || !GITHUB_REPO_SLUG.test(full)) {
      fail('forbidden', 'GitHub 签发响应仓库缺少合法 full_name，拒绝交付');
    }
    const nameKey = full.toLowerCase();
    if (names.has(nameKey) || ids.has(id)) fail('forbidden', 'GitHub 签发响应包含重复仓库，拒绝交付');
    names.add(nameKey);
    ids.add(id);
    out.push({ id, fullName: full });
  }
  if (!out.length) fail('forbidden', 'GitHub 签发未返回任何确切仓库，拒绝交付');
  const requestedSet = new Set(approved.map((r) => r.toLowerCase()));
  const extra = out.filter((r) => !requestedSet.has(r.fullName.toLowerCase()));
  if (extra.length) {
    fail('forbidden', `GitHub 签发仓库超出请求范围: ${extra.slice(0, 5).map((r) => r.fullName).join(',')}`,
      { extra: extra.slice(0, 20).map((r) => r.fullName) });
  }
  const missing = approved.filter((slug) => !names.has(slug.toLowerCase()));
  if (missing.length) {
    fail('forbidden', `GitHub 签发缺少请求仓库: ${missing.slice(0, 5).join(',')}`, { missing: missing.slice(0, 20) });
  }
  if (out.length !== approved.length) fail('forbidden', 'GitHub 签发仓库数量与请求不一致，拒绝交付');
  return out;
}

function parseTokenResponse(
  raw: unknown,
  requested: {
    repositories: string[];
    repositoryIds?: number[];
    permissions: Readonly<Record<string, string>>;
    installationId: number;
    appId: number;
  },
): InstallationTokenResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('unavailable', 'GitHub 签发响应无效');
  const row = raw as Record<string, unknown>;
  if (typeof row.token !== 'string' || !row.token.trim()) fail('unavailable', 'GitHub 签发响应缺少 token');
  if (typeof row.expires_at !== 'string' || !row.expires_at.trim()) fail('unavailable', 'GitHub 签发响应缺少 expires_at');
  const expiresAt = new Date(row.expires_at).toISOString();
  if (Number.isNaN(Date.parse(expiresAt))) fail('unavailable', 'GitHub expires_at 无法解析');

  const permissions = row.permissions;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    fail('forbidden', 'GitHub 签发响应缺少 permissions，拒绝交付');
  }
  const perm = Object.fromEntries(
    Object.entries(permissions as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'),
  );
  if (permissionsWiderThan(perm, requested.permissions) || !permissionsExactMatch(perm, requested.permissions)) {
    fail('forbidden', 'GitHub 签发权限与请求不一致或更宽，拒绝交付', {
      requested: { ...requested.permissions },
      // 只回传键名与级别，不含秘密。
      actual: perm,
    });
  }

  const repos = issuedRepositoriesOf(row.repositories, requested.repositories);
  if (requested.repositoryIds !== undefined) {
    const want = new Set(requested.repositoryIds);
    if (repos.length !== want.size || repos.some((r) => !want.has(r.id))) {
      fail('forbidden', 'GitHub 签发仓库 ID 与请求不一致，拒绝交付');
    }
  }
  return {
    token: row.token,
    expiresAt,
    repositories: repos.map((r) => r.fullName),
    repositoryIds: repos.map((r) => r.id),
    permissions: perm,
    installationId: requested.installationId,
    appId: requested.appId,
  };
}

/** 安装归属 owner 与短仓名唯一性核对：短名回退签发前的硬性条件。 */
export function shortRepoNamesOf(repositories: readonly string[], installationOwner: string): string[] {
  const slugs = assertExactRepoSlugs(repositories);
  const ownerKey = installationOwner.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    const cut = slug.indexOf('/');
    const owner = slug.slice(0, cut);
    const name = slug.slice(cut + 1);
    if (owner.toLowerCase() !== ownerKey) {
      fail('forbidden', `仓库 ${slug} 的 owner 与 GitHub App 安装归属 ${installationOwner} 不一致，拒绝按短名签发`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) fail('forbidden', `短仓名冲突：${name} 在本次请求中出现多次，拒绝按短名签发`);
    seen.add(key);
    out.push(name);
  }
  return out;
}

async function readInstallationOwner(
  fetchImpl: GithubFetch,
  input: { appId: number; installationId: number; privateKeyPem: string; now?: number },
): Promise<string> {
  const jwt = signGithubAppJwt(input.appId, input.privateKeyPem, input.now);
  let response: Response;
  try {
    response = await fetchImpl(`${API}/app/installations/${input.installationId}`, {
      headers: githubHeaders(`Bearer ${jwt}`),
    });
  } catch {
    fail('unavailable', '无法连接 GitHub API');
  }
  const bodyText = await response.text();
  if (!response.ok) {
    fail(
      response.status === 401 || response.status === 403 ? 'forbidden' : 'unavailable',
      `GitHub 安装信息读取失败：${sanitizeGithubError(response.status, bodyText)}`,
      { status: response.status },
    );
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { fail('unavailable', 'GitHub 安装信息响应不是 JSON'); }
  const account = (parsed as { account?: { login?: unknown } } | null)?.account;
  const login = account && typeof account.login === 'string' ? account.login : '';
  if (!OWNER_LOGIN.test(login)) fail('unavailable', 'GitHub 安装信息缺少 account.login');
  return login;
}

/** 生产客户端：真实 HTTPS 调 GitHub；调用方负责注入私钥 PEM（已从 600 文件读取）。 */
export function createGithubAppClient(fetchImpl: GithubFetch = fetch): GithubAppClient {
  const postToken = async (
    jwt: string,
    installationId: number,
    body: Record<string, unknown>,
  ): Promise<{ status: number; ok: boolean; bodyText: string }> => {
    let response: Response;
    try {
      response = await fetchImpl(`${API}/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: { ...githubHeaders(`Bearer ${jwt}`), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      fail('unavailable', '无法连接 GitHub API');
    }
    return { status: response.status, ok: response.ok, bodyText: await response.text() };
  };
  const failTokenStatus = (status: number, bodyText: string): never => fail(
    status === 401 || status === 403 ? 'forbidden' : 'unavailable',
    `GitHub 签发失败：${sanitizeGithubError(status, bodyText)}`,
    { status, need: ['appId', 'installationId', 'privateKeyFile', 'installation_permissions'] },
  );
  return {
    async createInstallationToken(input) {
      const repositories = assertExactRepoSlugs(input.repositories);
      if (!permissionsExactMatch(input.permissions, REPO_ACCESS_PERMISSIONS)) {
        fail('invalid', 'permissions 必须恰好为 contents/pull_requests/actions/checks/workflows:write 与 metadata:read');
      }
      const jwt = signGithubAppJwt(input.appId, input.privateKeyPem, input.now);
      let body: Record<string, unknown>;
      if (input.repositoryIds !== undefined) {
        // 优先路径：只用 installation 内唯一数字 repository_ids，不传 repositories。
        const ids = assertExactRepoIds(input.repositoryIds);
        if (ids.length !== repositories.length) fail('invalid', 'repository_ids 数量必须与已批准仓库一致');
        body = { repository_ids: ids, permissions: { ...input.permissions } };
      } else {
        // 回退路径：仅在安装 owner 与已批准 owner 一致、短仓名无冲突时才传短名。
        const owner = await readInstallationOwner(fetchImpl, input);
        const shortNames = shortRepoNamesOf(repositories, owner);
        body = { repositories: shortNames, permissions: { ...input.permissions } };
      }
      const { status, ok, bodyText } = await postToken(jwt, input.installationId, body);
      if (!ok) failTokenStatus(status, bodyText);
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { fail('unavailable', 'GitHub 签发响应不是 JSON'); }
      return parseTokenResponse(parsed, {
        repositories,
        ...(input.repositoryIds !== undefined ? { repositoryIds: input.repositoryIds } : {}),
        permissions: input.permissions,
        installationId: input.installationId,
        appId: input.appId,
      });
    },
    async resolveRepositoryIds(input) {
      const repositories = assertExactRepoSlugs(input.repositories);
      // 先核对安装归属：owner 不一致或短名冲突时不得签发任何凭据（含探测凭据）。
      const owner = await readInstallationOwner(fetchImpl, input);
      const shortNames = shortRepoNamesOf(repositories, owner);
      const jwt = signGithubAppJwt(input.appId, input.privateKeyPem, input.now);
      // 探测凭据：仅 metadata:read、仅这些短名的最小范围；只读回仓库 ID 后立即撤销，不交付。
      const probePermissions = { metadata: 'read' } as const;
      const { status, ok, bodyText } = await postToken(jwt, input.installationId, {
        repositories: shortNames,
        permissions: probePermissions,
      });
      if (!ok) failTokenStatus(status, bodyText);
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { fail('unavailable', 'GitHub 签发响应不是 JSON'); }
      const row = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      const lookupToken = row.token;
      try {
        if (typeof lookupToken !== 'string' || !lookupToken.trim()) fail('unavailable', 'GitHub 仓库 ID 探测响应缺少 token');
        const permissions = row.permissions;
        if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)
          || !permissionsExactMatch(permissions as Record<string, string>, probePermissions)) {
          fail('forbidden', 'GitHub 仓库 ID 探测权限与请求不一致，拒绝签发');
        }
        const repos = issuedRepositoriesOf(row.repositories, repositories);
        const byName = new Map(repos.map((r) => [r.fullName.toLowerCase(), r.id] as const));
        return repositories.map((slug) => byName.get(slug.toLowerCase())!);
      } finally {
        if (typeof lookupToken === 'string' && lookupToken.trim()) {
          // 即使权限或仓库校验失败，也尝试撤销；未获 GitHub 204 回执不得继续最终签发。
          let revoked: Response;
          try {
            revoked = await fetchImpl(`${API}/installation/token`, { method: 'DELETE', headers: githubHeaders(`Bearer ${lookupToken}`) });
          } catch {
            fail('unavailable', 'GitHub 仓库 ID 探测凭据撤销未确认，拒绝签发');
          }
          if (revoked.status !== 204) {
            fail('unavailable', 'GitHub 仓库 ID 探测凭据撤销未确认，拒绝签发', { status: revoked.status });
          }
        }
      }
    },
    async revokeInstallationToken(token: string) {
      if (typeof token !== 'string' || !token.trim()) return;
      try {
        await fetchImpl(`${API}/installation/token`, {
          method: 'DELETE',
          headers: githubHeaders(`Bearer ${token}`),
        });
      } catch {
        // 撤销尽力而为；不把网络错误升级为调用失败（token 可能已交付）。
      }
    },
  };
}

/**
 * 经执行宿主读取私钥 PEM（hostIO.fs.readSecretText：600 普通文件）。
 * 不直接 import node:fs，保持 Worker 依赖图干净；无宿主 → not_configured。
 */
export function readGithubAppPrivateKey(config: GithubAppConfig): string {
  if (typeof config.privateKeyFile !== 'string' || !config.privateKeyFile.trim()) {
    fail('not_configured', '未配置 GitHub App 私钥文件路径（privateKeyFile）');
  }
  if (!config.privateKeyFile.startsWith('/')) {
    fail('not_configured', 'privateKeyFile 必须是绝对路径');
  }
  let host;
  try {
    host = hostIO();
  } catch (error) {
    if (error instanceof CompanyError && error.code === 'unavailable') {
      fail('not_configured', '当前运行环境无法读取 GitHub App 私钥文件（需要执行宿主）', {
        need: ['privateKeyFile', 'execution_host'],
      });
    }
    throw error;
  }
  try {
    return host.fs.readSecretText(config.privateKeyFile);
  } catch (error) {
    const message = error instanceof Error ? error.message : '私钥文件不可用';
    fail('not_configured', `GitHub App 私钥不可用：${message.replaceAll(config.privateKeyFile, '[path]')}`, {
      need: ['privateKeyFile'],
    });
  }
}

export function githubAppStatusOf(config: GithubAppConfig | undefined): GithubAppStatus {
  const missing: string[] = [];
  if (!config) {
    return {
      configured: false,
      privateKeyFileSet: false,
      missing: ['appId', 'installationId', 'privateKeyFile'],
    };
  }
  if (!Number.isSafeInteger(config.appId) || config.appId <= 0) missing.push('appId');
  if (!Number.isSafeInteger(config.installationId) || config.installationId <= 0) missing.push('installationId');
  if (typeof config.privateKeyFile !== 'string' || !config.privateKeyFile.startsWith('/')) missing.push('privateKeyFile');
  return {
    configured: missing.length === 0,
    appId: config.appId,
    installationId: config.installationId,
    privateKeyFileSet: typeof config.privateKeyFile === 'string' && config.privateKeyFile.length > 0,
    configuredAt: config.configuredAt,
    configuredBy: config.configuredBy,
    missing,
  };
}

/** 审计/回执安全视图：去掉 token 与任何私钥痕迹。 */
export function repoAccessAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  delete row.token;
  delete row.secret;
  delete row.installationToken;
  delete row.privateKey;
  delete row.privateKeyPem;
  delete row.privateKeyFile;
  if (row.credentials && typeof row.credentials === 'object' && !Array.isArray(row.credentials)) {
    const creds = { ...(row.credentials as Record<string, unknown>) };
    delete creds.token;
    delete creds.secret;
    delete creds.installationToken;
    row.credentials = creds;
  }
  return row;
}

/** 说明权限真实支持边界（写入 docs / 工具描述 / 缺配回执）。 */
export const REPO_ACCESS_PERMISSION_BOUNDARY = [
  'contents:write — 读写作内容、提交、分支、下载、合并；含发布物读写，但不等于绕过分支保护。',
  'pull_requests:write — 开/改/评 PR；合并仍受分支保护与 required checks 约束。',
  'actions:write — 工作流运行与产物；不能凭空获得未授予的 secrets。',
  'checks:write — 检查 run 与注解。',
  'workflows:write — GitHub 仅支持 write（无 read）；可改 .github/workflows，仍受分支保护。',
  'metadata:read — 只读仓库元数据（安装 token 通常隐式具备）。',
  '不申请 administration/members/secrets 等更宽安装权限；供应商返回更宽则拒绝交付。',
  '单枚安装 token 通常约 1 小时；两小时作业窗口靠再次调用本工具重新签发，不延长单枚凭据。',
  'DELETE /installation/token 可撤销当前持有 token；本仓不持久化 token，交付后残留窗口以 GitHub 为准。',
].join(' ');
