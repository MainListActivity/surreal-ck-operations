/**
 * MCP 报告引用（v0.13.157）：给现有 task_submit / coordination_task 增加可选的成对 reportUrl/reportSha。
 *
 * 目的：让「独立 QA 结论」有一个可核对、不可变、且只在既有项目/任务/角色权限内可见的落点，
 * 而公司既不创建仓、也不改变可见性、更不抓取或转存报告正文。
 *
 * 边界：
 * - 仅接受成对字段；单字段直接拒绝；两个都没给即旧式交卷（完全兼容，且不要求任何仓配置）；
 * - 仓来源只有既有 `company_meta:github_repo_map` 的按项目精确映射（老板用 github.repo_map.set 明示追加）；
 *   没有任何已批准映射 → not_configured（fail-closed，不猜仓名、不自动建仓）；
 * - URL 必须是 HTTPS 精确 github.com、不可变 `/blob/<40 位 commit>/`、
 *   固定任务目录 `reports/<project>/<YYYY-MM>/<taskId>/report.md`（月份只要求合法）；
 * - 拒绝外仓、他人项目任务、query/fragment/userinfo/重定向/分支标签页/路径穿越/编码混淆；
 * - 引用随正式 submit 的 audit 行（actor/version/attempt/at）持久化，coordination_task 只读投影。
 *
 * 本模块不读取报告内容、不访问网络、不落任何秘密。
 */
import { CompanyError } from './core-errors.ts';
import { assertExactRepoSlug } from './github-app-access.ts';
import { githubRepoMapOf } from './github-repo-access.ts';

export const REPORT_REFERENCE_VERSION = 1;

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const OWNER_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const REPORT_PATH = 'reports';
const REPORT_FILE = 'report.md';

export interface ReportReference {
  /** 规范化后的 URL（各段已收紧，仓库大小写取批准清单的写法）。 */
  url: string;
  /** 不可变 commit SHA（40 位小写十六进制）。 */
  sha: string;
  /** 已批准清单中的规范 owner/repo。 */
  repository: string;
}

export interface ReportReferenceContext {
  /** 稳定当前项目 ID（取自任务本身，不接受调用方另报）。 */
  project: string;
  /** 稳定任务 ID。 */
  taskId: string;
  /** 已批准报告仓（确切 owner/repo）。 */
  allowedRepos: readonly string[];
}

function fail(code: 'invalid' | 'not_configured' | 'forbidden', message: string): never {
  throw new CompanyError(code, message, false);
}

function projectIdOf(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', 'project 必须是稳定项目 ID');
  return value;
}

function taskIdOf(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID.test(value)) fail('invalid', 'taskId 必须是稳定任务 ID');
  return value;
}

/** 一段报告路径是否可能被穿越/混淆（空段、点段、百分号编码、反斜杠、非 ASCII 可见字符）。 */
function unsafeSegment(segment: string): boolean {
  return segment.length === 0
    || segment === '.'
    || segment === '..'
    || segment.includes('%')
    || segment.includes('\\')
    || !/^[\x21-\x7E]+$/.test(segment);
}

/** 两个字段都没给（含空串）：旧式交卷，完全兼容，且不要求任何已批准仓配置。 */
export function reportReferenceAbsent(raw: { reportUrl?: unknown; reportSha?: unknown }): boolean {
  const empty = (value: unknown) => value === undefined || value === null || value === '';
  return empty(raw.reportUrl) && empty(raw.reportSha);
}

/** 由服务端时钟得到合法月份（YYYY-MM，UTC；报告路径只要求合法，不强制当月）。 */
export function reportMonthOf(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * 解析并严格校验成对的 reportUrl/reportSha；返回规范化引用。
 * 两项都没给 → {provided:false}（旧式交卷完全兼容）；只给一项直接拒绝。
 */
export function parseReportReference(
  raw: { reportUrl?: unknown; reportSha?: unknown },
  ctx: ReportReferenceContext,
): { provided: false } | { provided: true; value: ReportReference } {
  if (!PROJECT_ID.test(ctx.project)) fail('invalid', 'project 必须是稳定项目 ID');
  if (!TASK_ID.test(ctx.taskId)) fail('invalid', 'taskId 必须是稳定任务 ID');

  if (reportReferenceAbsent(raw)) return { provided: false };
  const hasUrl = raw.reportUrl !== undefined && raw.reportUrl !== null && raw.reportUrl !== '';
  const hasSha = raw.reportSha !== undefined && raw.reportSha !== null && raw.reportSha !== '';
  if (hasUrl !== hasSha) fail('invalid', 'reportUrl 与 reportSha 必须成对提供');

  const sha = String(raw.reportSha);
  if (!COMMIT_SHA.test(sha)) fail('invalid', 'reportSha 必须是完整 40 位小写 commit id');

  const url = String(raw.reportUrl);
  if (url !== url.trim()) fail('invalid', 'reportUrl 含首尾空白');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail('invalid', 'reportUrl 不是合法 URL');
  }
  if (parsed.protocol !== 'https:') fail('invalid', 'reportUrl 必须是 HTTPS');
  if (parsed.hostname !== 'github.com') fail('invalid', 'reportUrl 主机必须是精确的 github.com');
  if (parsed.username || parsed.password) fail('invalid', 'reportUrl 不得携带 userinfo');
  if (parsed.search || parsed.hash) fail('invalid', 'reportUrl 不得携带 query 或 fragment');

  const segments = parsed.pathname.split('/');
  // 首段必为空（前导斜杠），它不是路径内容，不参与段级校验；整体至少 owner/repo/blob/sha/path…
  if (segments.length < 6 || segments[0] !== '') fail('invalid', 'reportUrl 路径形态不合法');
  for (const segment of segments.slice(1)) {
    if (unsafeSegment(segment)) fail('invalid', 'reportUrl 路径含非法或混淆段');
  }
  const [, owner, repo, marker, urlSha, ...restSegments] = segments;
  if (!OWNER_REPO_SEGMENT.test(owner) || !OWNER_REPO_SEGMENT.test(repo)) {
    fail('invalid', 'reportUrl 的 owner/repo 段非法');
  }
  if (marker !== 'blob') fail('invalid', 'reportUrl 必须指向不可变的 /blob/ 提交');
  if (!COMMIT_SHA.test(String(urlSha))) fail('invalid', 'reportUrl 内的 commit 不是 40 位 SHA');
  if (urlSha !== sha) fail('invalid', 'reportUrl 内的 commit 与 reportSha 不一致');

  // 固定任务目录：reports/<project>/<YYYY-MM>/<taskId>/report.md（月份只要求合法）。
  if (restSegments.length !== 5) fail('invalid', 'reportUrl 路径深度不合法');
  const [head, project, month, taskSegment, file] = restSegments;
  if (head !== REPORT_PATH) fail('invalid', `reportUrl 路径必须以 ${REPORT_PATH}/ 开头`);
  if (project !== ctx.project) fail('invalid', `reportUrl 的项目段必须是 ${ctx.project}`);
  if (!MONTH.test(month)) fail('invalid', 'reportUrl 的月份必须是合法的 YYYY-MM');
  if (taskSegment !== ctx.taskId) fail('invalid', `reportUrl 的任务段必须是 ${ctx.taskId}`);
  if (file !== REPORT_FILE) fail('invalid', `reportUrl 必须指向 ${REPORT_FILE}`);

  // 仓库必须在已批准清单内（精确匹配，保持批准清单的大小写）。
  const allowed = ctx.allowedRepos.map((item) => item.toLowerCase());
  const wanted = `${owner}/${repo}`.toLowerCase();
  if (!allowed.includes(wanted)) {
    fail('forbidden', `报告仓 ${owner}/${repo} 不在该项目已批准清单内`);
  }
  const canonical = ctx.allowedRepos.find((item) => item.toLowerCase() === wanted)!;

  return {
    provided: true,
    value: {
      url: `https://github.com/${canonical}/blob/${sha}/${REPORT_PATH}/${project}/${month}/${taskSegment}/${REPORT_FILE}`,
      sha,
      repository: canonical,
    },
  };
}

/** 某项目当前已批准的确切报告仓：只有既有 github_repo_map 的按项目精确映射。 */
export async function approvedReportReposOf(
  db: Parameters<typeof githubRepoMapOf>[0],
  project: string,
): Promise<string[]> {
  const projectId = projectIdOf(project);
  const map = await githubRepoMapOf(db);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const slug of map.projects[projectId] ?? []) {
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    out.push(slug);
  }
  return out;
}

/**
 * 提交时解析报告引用。顺序很重要：先判「有没有给引用」，再要求已批准仓。
 * - 两个字段都没给 → {provided:false}：旧交卷与原独立 QA 语义不受影响，也不要求仓配置；
 * - 只给一个，或给了但该项目没有任何已批准私有报告仓 → 明确失败（invalid / not_configured），不猜仓名。
 */
export async function resolveReportReference(
  db: Parameters<typeof githubRepoMapOf>[0],
  raw: { reportUrl?: unknown; reportSha?: unknown },
  ctx: { project: string; taskId: string },
): Promise<{ provided: false } | { provided: true; value: ReportReference }> {
  const project = projectIdOf(ctx.project);
  const taskId = taskIdOf(ctx.taskId);
  if (reportReferenceAbsent(raw)) return { provided: false };
  const allowed = await approvedReportReposOf(db, project);
  if (!allowed.length) {
    throw new CompanyError('not_configured', '项目未配置已批准的私有报告仓，无法接受 reportUrl/reportSha', false, {
      need: ['github.repo_map.set'],
      project,
    });
  }
  return parseReportReference(raw, { project, taskId, allowedRepos: allowed });
}

/** 证据里的报告引用字段（核心与执行端共用同一形状，宁缺勿滥）。 */
export function reportEvidenceOf(value: unknown): { url: string; sha: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => key !== 'url' && key !== 'sha')) return undefined;
  if (typeof row.url !== 'string' || typeof row.sha !== 'string') return undefined;
  if (!COMMIT_SHA.test(row.sha) || row.url !== row.url.trim()) return undefined;
  return { url: row.url, sha: row.sha };
}

/**
 * 只认与本租约代际一致的 mcp_outcome.report：员工 × delivery × fence 三项都要吻合，
 * 否则视作没有引用（旧轮残留、别的交付写的一律不采信）。形状之外不做二次信任。
 */
export function boundReportReferenceOf(
  outcome: unknown,
  binding: { employee: string; delivery: string; fence: number },
): { url: string; sha: string } | undefined {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return undefined;
  const row = outcome as Record<string, unknown>;
  if (row.employee !== binding.employee) return undefined;
  if (row.delivery !== binding.delivery) return undefined;
  if (row.fence !== binding.fence) return undefined;
  return reportEvidenceOf(row.report);
}

/** 审计/投影用：把任意形状收敛成已校验的 {url, sha}，不合格一律 null（不二次信任）。 */
export function reportReferenceViewOf(value: unknown): { url: string; sha: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = { ...(value as Record<string, unknown>) };
  for (const key of ['token', 'accessToken', 'password', 'secret', 'authorization', 'cookie']) delete row[key];
  const url = row.url;
  const sha = row.sha;
  if (typeof url !== 'string' || typeof sha !== 'string') return null;
  if (!COMMIT_SHA.test(sha)) return null;
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/blob\/[0-9a-f]{40}\/reports\//.test(url)) return null;
  return { url, sha };
}

/**
 * 报告文档必须固化的内容（供 QA 与报告模板共用，也写在 task_submit 工具描述里）：
 * 截图一律用报告目录内的相对路径引用；正文不得出现明文秘密、真实客户/老板/员工身份信息。
 */
export const REPORT_DOCUMENT_GUIDANCE = [
  '报告文档要求（reports/<project>/<YYYY-MM>/<taskId>/report.md）：',
  '1. 截图与附件一律使用报告文件所在目录内的相对路径引用（如 ./shots/login.png），不使用本机绝对路径或外部链接；',
  '2. 脱敏红线：不得出现任何明文密钥/token/密码/授权头/cookie，不得出现真实客户、老板或员工的个人账户、邮箱、会话地址；',
  '3. 结论只写可核对的事实（版本号、commit SHA、界面观测），不写秘密内容，不粘贴响应头或原始日志全文。',
].join('\n');

/** 供测试与自检：确认精确 slug 断言可用（不放宽规则）。 */
export function assertReportRepoSlug(value: string): string {
  return assertExactRepoSlug(value);
}
