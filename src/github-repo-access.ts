/**
 * 项目限定 GitHub App repo_access（v0.13.150）。
 *
 * - 项目→仓库：先读既有 landscape.repos（project 绑定 + active + 确切 github slug）；
 *   缺口才用老板命令 github.repo_map.* 追加确切仓（如专用报告仓）。调用者自报配置无效。
 * - App 配置：老板命令 github.app.configure（App ID / Installation ID / 私钥绝对路径）；
 *   私钥只经 600 文件读取，永不入库。
 * - 签发：仅对当前主体已授权项目 ∩ codeProjects ∩ 映射仓交集请求最小权限；
 *   响应宽于请求或非确切仓 → fail-closed。
 * - 沿用 schema 078 的 company_meta，无新表。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { githubRepoSlug } from './external-actions.ts';
import {
  REPO_ACCESS_PERMISSIONS,
  REPO_ACCESS_PERMISSION_BOUNDARY,
  assertExactRepoSlugs,
  createGithubAppClient,
  githubAppStatusOf,
  permissionsExactMatch,
  readGithubAppPrivateKey,
  repoAccessAuditSafe,
  type GithubAppClient,
  type GithubAppConfig,
  type GithubAppStatus,
  type InstallationTokenResult,
} from './github-app-access.ts';
import { optionalDeploymentLandscape, type LandscapeRepo } from './landscape.ts';

export const GITHUB_APP_CONFIG_RECORD = new RecordId('company_meta', 'github_app_config');
export const GITHUB_REPO_MAP_RECORD = new RecordId('company_meta', 'github_repo_map');

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const ABS_PATH = /^\/[^\0]+$/;

export interface GithubRepoMap {
  /** projectId → 确切 owner/repo 列表（老板明示追加；可与 landscape 并存）。 */
  projects: Record<string, string[]>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface RepoAccessIssueInput {
  /** 稳定项目 ID（须与服务端授权一致）。 */
  project: string;
  /**
   * 可选：在已批准清单内的子集。省略则签发该项目全部已批准仓。
   * 调用者不能借此扩大到未批准仓。
   */
  repositories?: string[];
}

export interface RepoAccessIssueContext {
  subject: string;
  /** 主体已授权项目。 */
  projects: readonly string[];
  /** 显式代码写权项目；缺省或空 → 拒绝签发。 */
  codeProjects: readonly string[];
  /** 主体是否启用。 */
  enabled: boolean;
}

export interface RepoAccessIssueResult {
  project: string;
  repositories: string[];
  permissions: Record<string, string>;
  expiresAt: string;
  installationId: number;
  appId: number;
  /**
   * 短期安装凭据。仅出现在合法调用方的直接工具回执；
   * 审计必须经 repoAccessAuditSafe 剥除。
   */
  token: string;
  /** 权限边界说明（非秘密）。 */
  permissionBoundary: string;
  /** 提醒：单枚约 1h；两小时窗口靠再次调用重新签发。 */
  renewal: string;
}

function fail(code: 'invalid' | 'not_configured' | 'forbidden', message: string, details?: Record<string, unknown>): never {
  throw new CompanyError(code, message, false, details);
}

function projectIdOf(value: unknown, field = 'project'): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', `${field} 必须是稳定项目 ID`);
  return value;
}

function landscapeReposForProject(project: string): string[] {
  const landscape = optionalDeploymentLandscape();
  if (!landscape) return [];
  const rows = landscape.repos.filter((repo: LandscapeRepo) =>
    repo.project === project && repo.status === 'active');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const slug = githubRepoSlug(row.github);
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(slug);
  }
  return out;
}

export async function githubAppConfigOf(db: Surreal): Promise<GithubAppConfig | undefined> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $record;', {
    record: GITHUB_APP_CONFIG_RECORD,
  });
  const row = rows?.[0];
  if (!row) return undefined;
  const appId = typeof row.appId === 'number' ? row.appId : Number(row.appId);
  const installationId = typeof row.installationId === 'number' ? row.installationId : Number(row.installationId);
  if (!Number.isSafeInteger(appId) || appId <= 0) return undefined;
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return undefined;
  if (typeof row.privateKeyFile !== 'string' || !ABS_PATH.test(row.privateKeyFile)) return undefined;
  if (typeof row.configuredAt !== 'string' || typeof row.configuredBy !== 'string') return undefined;
  return {
    appId,
    installationId,
    privateKeyFile: row.privateKeyFile,
    configuredAt: row.configuredAt,
    configuredBy: row.configuredBy,
  };
}

export async function githubAppStatus(db: Surreal): Promise<GithubAppStatus> {
  return githubAppStatusOf(await githubAppConfigOf(db));
}

/** 老板配置 GitHub App；只存非秘密字段与私钥路径。 */
export async function githubAppConfigure(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<GithubAppStatus> {
  const appId = typeof raw.appId === 'number' ? raw.appId : Number(raw.appId);
  const installationId = typeof raw.installationId === 'number' ? raw.installationId : Number(raw.installationId);
  if (!Number.isSafeInteger(appId) || appId <= 0) fail('invalid', 'appId 必须是正整数');
  if (!Number.isSafeInteger(installationId) || installationId <= 0) fail('invalid', 'installationId 必须是正整数');
  if (typeof raw.privateKeyFile !== 'string' || !ABS_PATH.test(raw.privateKeyFile)) {
    fail('invalid', 'privateKeyFile 必须是绝对路径（权限 600 的 PEM 文件）');
  }
  // 拒绝调用方塞私钥正文。
  for (const key of ['privateKey', 'privateKeyPem', 'pem', 'token', 'secret']) {
    if (raw[key] !== undefined) fail('invalid', `不得通过 ${key} 提交私钥或凭据正文`);
  }
  const config: GithubAppConfig = {
    appId,
    installationId,
    privateKeyFile: raw.privateKeyFile,
    configuredAt: new Date(now).toISOString(),
    configuredBy: actor,
  };
  // 配置时可读性核验（fail-closed）；不缓存 PEM。
  readGithubAppPrivateKey(config);
  await db.query(
    'UPSERT $record CONTENT { appId: $appId, installationId: $installationId, privateKeyFile: $privateKeyFile, configuredAt: $configuredAt, configuredBy: $configuredBy };',
    { record: GITHUB_APP_CONFIG_RECORD, ...config },
  );
  return githubAppStatusOf(config);
}

export async function githubAppClear(db: Surreal, actor: string, now = Date.now()): Promise<GithubAppStatus> {
  await db.query('DELETE $record;', { record: GITHUB_APP_CONFIG_RECORD });
  await db.query(
    'UPSERT $record CONTENT { clearedAt: $at, clearedBy: $actor };',
    { record: new RecordId('company_meta', 'github_app_config_clear'), at: new Date(now).toISOString(), actor },
  ).catch(() => undefined);
  return githubAppStatusOf(undefined);
}

export async function githubRepoMapOf(db: Surreal): Promise<GithubRepoMap> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $record;', {
    record: GITHUB_REPO_MAP_RECORD,
  });
  const row = rows?.[0];
  if (!row || typeof row.projects !== 'object' || row.projects === null || Array.isArray(row.projects)) {
    return { projects: {} };
  }
  const projects: Record<string, string[]> = {};
  for (const [project, repos] of Object.entries(row.projects as Record<string, unknown>)) {
    if (!PROJECT_ID.test(project)) continue;
    if (!Array.isArray(repos)) continue;
    try {
      projects[project] = assertExactRepoSlugs(repos.filter((item): item is string => typeof item === 'string'));
    } catch { /* 脏项跳过，不扩大 */ }
  }
  return {
    projects,
    ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
    ...(typeof row.updatedBy === 'string' ? { updatedBy: row.updatedBy } : {}),
  };
}

/** 老板设置某项目的追加确切仓（覆盖该项目条目；空数组=清除该项目追加）。 */
export async function githubRepoMapSet(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<GithubRepoMap> {
  const project = projectIdOf(raw.project);
  if (!Array.isArray(raw.repositories)) fail('invalid', 'repositories 必须是数组');
  const repositories = raw.repositories.length === 0
    ? []
    : assertExactRepoSlugs(raw.repositories.filter((item): item is string => typeof item === 'string'));
  // 通配/组织级已在 assertExactRepoSlugs 拒绝。
  if (typeof raw.organization === 'string' || raw.all === true || raw.installation === true) {
    fail('invalid', '禁止组织级/安装级全仓或通配参数');
  }
  const current = await githubRepoMapOf(db);
  const projects = { ...current.projects };
  if (repositories.length === 0) delete projects[project];
  else projects[project] = repositories;
  const next: GithubRepoMap = {
    projects,
    updatedAt: new Date(now).toISOString(),
    updatedBy: actor,
  };
  await db.query(
    'UPSERT $record CONTENT { projects: $projects, updatedAt: $updatedAt, updatedBy: $updatedBy };',
    { record: GITHUB_REPO_MAP_RECORD, ...next },
  );
  return next;
}

export async function githubRepoMapGet(db: Surreal, raw: Record<string, unknown> = {}): Promise<{
  project?: string;
  landscape: string[];
  mapped: string[];
  allowed: string[];
  map: GithubRepoMap;
}> {
  const map = await githubRepoMapOf(db);
  if (raw.project === undefined) {
    return { landscape: [], mapped: [], allowed: [], map };
  }
  const project = projectIdOf(raw.project);
  const landscape = landscapeReposForProject(project);
  const mapped = map.projects[project] ?? [];
  return { project, landscape, mapped, allowed: mergeRepos(landscape, mapped), map };
}

export async function githubRepoMapClear(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<GithubRepoMap> {
  if (raw.project !== undefined) {
    return githubRepoMapSet(db, { project: raw.project, repositories: [] }, actor, now);
  }
  await db.query('DELETE $record;', { record: GITHUB_REPO_MAP_RECORD });
  return { projects: {}, updatedAt: new Date(now).toISOString(), updatedBy: actor };
}

function mergeRepos(...lists: string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const slug of list) {
      const key = slug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(slug);
    }
  }
  return out;
}

/**
 * 解析某项目已批准的确切仓库：landscape（既有）∪ 老板 repo_map 追加。
 * 无任何配置 → 空数组（调用方 fail-closed）。
 */
export async function approvedReposForProject(db: Surreal, project: string): Promise<string[]> {
  const map = await githubRepoMapOf(db);
  return mergeRepos(landscapeReposForProject(project), map.projects[project] ?? []);
}

/**
 * 在主体授权与项目仓白名单下签发短期安装凭据。
 * 每次调用重新核验 grant/映射/App 配置；不延长旧 token、不回退更宽授权。
 */
export async function issueRepoAccess(
  db: Surreal,
  raw: Record<string, unknown>,
  ctx: RepoAccessIssueContext,
  deps: { client?: GithubAppClient; now?: number } = {},
): Promise<RepoAccessIssueResult> {
  if (!ctx.enabled) fail('forbidden', '主体已停用');
  const project = projectIdOf(raw.project);
  if (!ctx.projects.includes(project)) fail('forbidden', '项目不在当前主体授权范围内');
  if (!ctx.codeProjects.includes(project)) {
    fail('forbidden', '项目缺少显式代码写权（codeProjects）；不能因场景或参数自动扩大');
  }

  // 拒绝扩大范围的参数。
  for (const banned of ['organization', 'org', 'installation', 'all', 'wildcard', 'pattern', 'owner']) {
    if (raw[banned] !== undefined) fail('invalid', `禁止参数 ${banned}`);
  }
  if (raw.repositories !== undefined && !Array.isArray(raw.repositories)) {
    fail('invalid', 'repositories 必须是确切仓库数组');
  }

  const approved = await approvedReposForProject(db, project);
  if (!approved.length) {
    fail('not_configured', '项目无已批准的确切 GitHub 仓库（请先在 landscape 绑定或 github.repo_map.set）', {
      need: ['landscape.repos.project', 'github.repo_map.set'],
      project,
    });
  }

  let target = approved;
  if (Array.isArray(raw.repositories)) {
    if (raw.repositories.length === 0) fail('invalid', 'repositories 不能为空数组（省略表示全部已批准仓）');
    const requested = assertExactRepoSlugs(
      raw.repositories.filter((item): item is string => typeof item === 'string'),
    );
    const allow = new Set(approved.map((r) => r.toLowerCase()));
    const extra = requested.filter((r) => !allow.has(r.toLowerCase()));
    if (extra.length) {
      fail('forbidden', `请求仓库不在项目批准清单内: ${extra.slice(0, 5).join(',')}`, { extra: extra.slice(0, 20) });
    }
    // 保持批准清单中的规范大小写。
    const byKey = new Map(approved.map((r) => [r.toLowerCase(), r]));
    target = requested.map((r) => byKey.get(r.toLowerCase())!);
  }

  const config = await githubAppConfigOf(db);
  const status = githubAppStatusOf(config);
  if (!config || !status.configured) {
    fail('not_configured', 'GitHub App 未完整配置', {
      need: status.missing.length ? status.missing : ['appId', 'installationId', 'privateKeyFile'],
      permissionBoundary: REPO_ACCESS_PERMISSION_BOUNDARY,
    });
  }

  const privateKeyPem = readGithubAppPrivateKey(config);
  const client = deps.client ?? createGithubAppClient();

  // v0.13.157：优先把服务端已批准确切 owner/repo 映射为该 installation 内唯一 repository_ids。
  // 映射不可用/异常一律 fail-closed；映射成功但数量或 ID 非法同样拒绝。
  let repositoryIds: number[] | undefined;
  if (typeof client.resolveRepositoryIds === 'function') {
    try {
      repositoryIds = await client.resolveRepositoryIds({
        appId: config.appId,
        installationId: config.installationId,
        privateKeyPem,
        repositories: target,
        now: deps.now,
      });
    } catch (error) {
      if (error instanceof CompanyError) throw error;
      fail('forbidden', 'GitHub 仓库 ID 映射失败，拒绝签发');
    }
    if (!Array.isArray(repositoryIds) || repositoryIds.length !== target.length
      || repositoryIds.some((id) => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
      || new Set(repositoryIds).size !== repositoryIds.length) {
      fail('forbidden', 'GitHub 仓库 ID 映射与已批准集合不一致，拒绝签发');
    }
  }

  const issued: InstallationTokenResult = await client.createInstallationToken({
    appId: config.appId,
    installationId: config.installationId,
    privateKeyPem,
    repositories: target,
    ...(repositoryIds !== undefined ? { repositoryIds } : {}),
    permissions: { ...REPO_ACCESS_PERMISSIONS },
    now: deps.now,
  });

  // 再次核验返回仓与原批准集合精确一致（不缺不多），权限精确；映射到 ID 时 ID 集合也须一致。
  const allow = new Set(target.map((r) => r.toLowerCase()));
  const returnedKeys = issued.repositories.map((r) => r.toLowerCase());
  if (returnedKeys.length !== target.length || new Set(returnedKeys).size !== returnedKeys.length
    || returnedKeys.some((r) => !allow.has(r))) {
    fail('forbidden', '签发结果仓库集合与原批准集合不一致，拒绝交付');
  }
  if (!permissionsExactMatch(issued.permissions, REPO_ACCESS_PERMISSIONS)) {
    fail('forbidden', '签发结果权限与请求不一致，拒绝交付');
  }
  if (repositoryIds !== undefined) {
    const got = issued.repositoryIds;
    if (!Array.isArray(got) || got.length !== repositoryIds.length
      || new Set(got).size !== got.length || got.some((id) => !repositoryIds!.includes(id))) {
      fail('forbidden', '签发结果仓库 ID 与原批准集合不一致，拒绝交付');
    }
  }

  return {
    project,
    repositories: issued.repositories,
    ...(issued.repositoryIds !== undefined ? { repositoryIds: issued.repositoryIds } : {}),
    permissions: issued.permissions,
    expiresAt: issued.expiresAt,
    installationId: issued.installationId,
    appId: issued.appId,
    token: issued.token,
    permissionBoundary: REPO_ACCESS_PERMISSION_BOUNDARY,
    renewal: '供应商安装凭据通常约 1 小时；两小时作业窗口请在到期前再次调用 repo_access 重新签发，勿延长单枚凭据。',
  };
}

export { repoAccessAuditSafe, REPO_ACCESS_PERMISSIONS, REPO_ACCESS_PERMISSION_BOUNDARY };
