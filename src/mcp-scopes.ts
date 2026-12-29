/**
 * 公司单 MCP 端点的三场景 scope 与路径别名（v0.13.147）。
 *
 * 作用域只做两件事：裁剪默认工具清单、给路径别名指定默认场景；它不授予项目/岗位/任务/代码权，
 * 也不扩大 OAuth token 的授权范围。所有既有 principal/providers、协调 grant（projects/tasks/roles/
 * codeProjects）与任务绑定/租约检查继续在工具内部逐条执行。
 *
 * 兼容规则：
 * - 旧 `company.work` 且不带任何场景 scope：沿用旧工具清单与旧行为（不注册 work_next，Dot/Devin 不受影响）。
 * - 令牌带一个或多个场景 scope：生效工具 = 所有场景 scope 工具集的交集（保守；组合多 scope 不会并集扩权）。
 *   旧 `company.work` 不扩大场景工具集。
 *   老板预绑定 cloudAgent 是明确例外：验签、主体及会话门禁后仅选择其已登记且令牌持有的唯一场景；
 *   多余的 scope 不授权、不改变身份/项目/岗位，路径别名仍须匹配登记场景。
 * - 路径别名 /api/mcp/self-upgrade、/api/mcp/product-dev、/api/mcp/product-ops 只裁剪默认场景：
 *   令牌必须自身带对应场景 scope，否则 403；别名是独立资源（精确 aud，见 v0.13.148）。
 * - 静态授权路径自 v0.13.158 退役（410），不再使用路径凭据。
 * - 未知 scope 名忽略；没有任何受支持 scope 的令牌仍按未授权拒绝（401）。
 */

export const MCP_LEGACY_SCOPE = 'company.work';

/** 三个场景 scope（只新增这三个；原 company.work 保留）。 */
export const MCP_SCENARIO_SCOPES = ['company.self_upgrade', 'product.iterate', 'product.ops'] as const;
export type McpScenarioScope = (typeof MCP_SCENARIO_SCOPES)[number];

export const isMcpScenarioScope = (value: string): value is McpScenarioScope =>
  (MCP_SCENARIO_SCOPES as readonly string[]).includes(value);

/** 三个薄路径别名：只选默认场景，不授予 scope。 */
export const MCP_PATH_ALIASES: Readonly<Record<string, McpScenarioScope>> = {
  '/api/mcp/self-upgrade': 'company.self_upgrade',
  '/api/mcp/product-dev': 'product.iterate',
  '/api/mcp/product-ops': 'product.ops',
};

/** 规范端点路径（旧 company.work 与场景 scope 共用）。 */
export const MCP_CANONICAL_PATH = '/api/mcp';

/** 某路径对应的受保护资源标识：别名是独立资源（独立 aud），规范端点仍是 <origin>/api/mcp。 */
export function mcpResourceForPath(origin: string, pathname: string): string {
  return `${origin}${MCP_PATH_ALIASES[pathname] !== undefined ? pathname : MCP_CANONICAL_PATH}`;
}

/** 本 origin 下全部受支持的 MCP 资源标识（规范端点 + 三别名）；用于精确 aud 白名单。 */
export function mcpSupportedResources(origin: string): string[] {
  return [mcpResourceForPath(origin, MCP_CANONICAL_PATH), ...Object.keys(MCP_PATH_ALIASES).map((path) => `${origin}${path}`)];
}

/** 资源标识是否恰为本 origin 下的受支持 MCP 资源；返回对应路径与别名场景（规范端点无 pathScope）。 */
export function mcpResourceBinding(resource: string, origin?: string): { path: string; pathScope?: McpScenarioScope } | undefined {
  let url: URL;
  try { url = new URL(resource); } catch { return undefined; }
  if (origin !== undefined && url.origin !== origin) return undefined;
  if (url.search || url.hash || url.username || url.password) return undefined;
  if (url.pathname === MCP_CANONICAL_PATH) return { path: MCP_CANONICAL_PATH };
  const pathScope = MCP_PATH_ALIASES[url.pathname];
  return pathScope === undefined ? undefined : { path: url.pathname, pathScope };
}

/**
 * 受保护资源元数据地址：
 * - 规范端点和三别名均使用 RFC 9728 路径插入标准地址。
 * - 既有规范端点嵌套地址继续可读，但不再由挑战头宣告。
 */
export function mcpMetadataUrlOf(resource: string): string {
  const binding = mcpResourceBinding(resource);
  if (!binding) throw new Error('不是受支持的 MCP 资源标识');
  const origin = new URL(resource).origin;
  return `${origin}/.well-known/oauth-protected-resource${binding.path}`;
}

/** 所有三个场景都有的只读核心工具（work_next 为 v0.13.147 唯一新增工具）。 */
const CORE_READ = ['work_next', 'task_current', 'task_context', 'company_landscape', 'company_job'] as const;
/** 执行/复核阶段的写结论工具（仍受任务绑定、租约与命令守卫约束）。 */
const TASK_WRITE = ['task_submit', 'task_review', 'task_block'] as const;
/** 内部文档：读与提交待老板审核的草稿。 */
const DOCS_READ = ['docs_search', 'docs_get'] as const;
const DOCS_WRITE = ['docs_put'] as const;
/** 既有只读运维白名单入口（MCP_OPS_ALLOW；不新增运维写权）。 */
const OPS = ['company_ops'] as const;
/** 协调席领域工具（仍只对已登记的 company-coordinator 主体与既有协调 grant 开放）。 */
const COORDINATION = [
  'coordination_progress', 'coordination_seat', 'coordination_takeover', 'coordination_unblock',
  'coordination_resolutions', 'coordination_create', 'coordination_dispatch', 'coordination_return', 'coordination_task',
] as const;
/**
 * v0.13.150：项目限定 GitHub App 短期安装凭据签发。
 * 仅 company.self_upgrade / product.iterate；不进 product.ops，不进旧 company.work。
 */
const REPO_ACCESS = ['repo_access'] as const;
/**
 * v0.13.152：独立场景可直接调用的两个薄工具（不要求员工任务租约）。
 * 三场景均可发现与直调；旧 company.work 不纳入。
 */
const VERIFY_AND_DIAGNOSE = ['verify_auth_ticket', 'cloud_diagnose'] as const;
/**
 * v0.13.157：唯一新增的模型 MCP 工具 device_verify（受控隔离设备验证）。
 * 最小场景矩阵：只在产品迭代/产品运维两个场景开放，且仅对 QA 岗位（见 src/mcp-device-verify.ts）；
 * 不进 company.self_upgrade（自升级不做终端设备验收），不进旧 company.work。
 */
const DEVICE_VERIFY = ['device_verify'] as const;

/**
 * 实际 Scope → 工具清单矩阵（注册与直接调用都按此校验）：
 * - company.self_upgrade：核心只读 + 任务结论写工具 + 只读运维白名单 + 协调席领域工具 + 文档读写 + repo_access
 *   + verify_auth_ticket / cloud_diagnose。
 *   不包含 Dot 专用的 task_accept；仅既有 sck_company 协调 grant 内生效（grant 之外一律拒绝）。
 * - product.iterate：核心只读 + 任务结论写工具 + 文档读写 + repo_access + verify_auth_ticket / cloud_diagnose；
 *   不含 company_ops 与 coordination_*，因此不会自动获得 sck_company 自升级/协调权；只在已授权产品项目内生效。
 * - product.ops：核心只读 + 只读运维白名单 + 文档只读 + verify_auth_ticket / cloud_diagnose；
 *   无任务写结论、无 docs_put、无 coordination_*、无 repo_access，不新增任何运维写权；
 *   只在既有产品运维授权（既有 grant/任务绑定）内生效。
 */
export const MCP_SCOPE_TOOLS: Readonly<Record<McpScenarioScope, readonly string[]>> = {
  'company.self_upgrade': [...CORE_READ, ...TASK_WRITE, ...OPS, ...COORDINATION, ...DOCS_READ, ...DOCS_WRITE, ...REPO_ACCESS, ...VERIFY_AND_DIAGNOSE],
  'product.iterate': [...CORE_READ, ...TASK_WRITE, ...DOCS_READ, ...DOCS_WRITE, ...REPO_ACCESS, ...VERIFY_AND_DIAGNOSE, ...DEVICE_VERIFY],
  'product.ops': [...CORE_READ, ...OPS, ...DOCS_READ, ...VERIFY_AND_DIAGNOSE, ...DEVICE_VERIFY],
};

/** 旧 company.work 的完整工具清单（与 v0.13.146 一致；不含 work_next，保持 tools/list 向后兼容）。 */
export const MCP_LEGACY_TOOLS: readonly string[] = [
  'company_landscape', 'task_current', 'task_accept', 'task_context', 'company_ops', 'company_job',
  'task_submit', 'task_review', 'task_block', ...COORDINATION, ...DOCS_READ, ...DOCS_WRITE,
];

export interface McpAccess {
  /** legacy：旧 company.work 全量工具（不含 work_next）；scenario：按场景交集裁剪。 */
  mode: 'legacy' | 'scenario';
  /** 令牌里实际生效的场景 scope（legacy 为空）。 */
  scenarioScopes: McpScenarioScope[];
  /** 路径别名要求的场景（基础 /api/mcp 为 undefined）。 */
  pathScope?: McpScenarioScope;
  /** scenario 模式下允许的工具集合；legacy 模式下为 undefined（表示全部旧工具）。 */
  allowedTools?: ReadonlySet<string>;
}

export class McpScopeError extends Error {
  constructor(readonly status: 401 | 403, message: string) {
    super(message);
    this.name = 'McpScopeError';
  }
}

/**
 * 由已验签令牌 scope 与请求路径解析本次访问：
 * - 别名路径必须由令牌自身携带对应场景 scope（否则 403，不因路径/旧 scope 扩权）；
 * - 场景模式取所有场景 scope 工具集的交集（保守）；
 * - 无场景 scope 时只接受旧 company.work（旧全量工具，不含 work_next）；
 * - 没有任何受支持 scope → 401（验签层通常已拦，这里兜底）。
 */
export function resolveMcpAccess(scopes: readonly string[], pathname: string): McpAccess {
  const pathScope = MCP_PATH_ALIASES[pathname];
  const scenarioScopes = [...new Set(scopes.filter(isMcpScenarioScope))];
  if (pathScope !== undefined) {
    if (!scenarioScopes.includes(pathScope)) {
      throw new McpScopeError(403, '请求路径与令牌场景 scope 不匹配');
    }
    return { mode: 'scenario', scenarioScopes, pathScope, allowedTools: intersectionTools(scenarioScopes) };
  }
  if (scenarioScopes.length > 0) {
    return { mode: 'scenario', scenarioScopes, allowedTools: intersectionTools(scenarioScopes) };
  }
  if (scopes.includes(MCP_LEGACY_SCOPE)) return { mode: 'legacy', scenarioScopes: [] };
  throw new McpScopeError(401, '令牌缺少受支持的 scope');
}

/** 多场景 scope 交集：组合 scope 只收窄，不并集扩权。 */
export function intersectionTools(scopes: readonly McpScenarioScope[]): Set<string> {
  if (scopes.length === 0) return new Set();
  let allowed = new Set(MCP_SCOPE_TOOLS[scopes[0]!]);
  for (const scope of scopes.slice(1)) {
    const next = new Set(MCP_SCOPE_TOOLS[scope]);
    allowed = new Set([...allowed].filter((tool) => next.has(tool)));
  }
  return allowed;
}

/** 本次访问是否允许注册/直接调用某个公开工具名。 */
export function mcpAccessAllows(access: McpAccess, toolName: string): boolean {
  if (access.mode === 'legacy') return MCP_LEGACY_TOOLS.includes(toolName);
  return access.allowedTools?.has(toolName) === true;
}

/**
 * An authenticated, owner-registered cloud agent has exactly one effective
 * scene per request. The owner binding, not caller arguments, supplies the
 * allowed scenes and canonical default. Old singleton bindings keep their
 * original behavior; inconsistent partial migrations fail closed.
 *
 * Keep token signature, audience/resource, principal, active-session, tenant,
 * project, role, and code-project checks at the existing gateway boundaries.
 */
export interface CloudAgentSceneBinding {
  scope: unknown;
  defaultScope?: unknown;
  allowedScopes?: unknown;
}
const denyScene = (): never => { throw new McpScopeError(403, '请求场景不在已登记的云 Agent 授权范围内'); };
export function cloudAgentScopes(binding: CloudAgentSceneBinding): {
  scope: McpScenarioScope; defaultScope: McpScenarioScope; allowedScopes: McpScenarioScope[];
} {
  const deny = denyScene;
  const validScene = (v: unknown): v is McpScenarioScope => typeof v === 'string' && isMcpScenarioScope(v);
  if (!validScene(binding.scope)) return deny();
  let allowed: McpScenarioScope[] = [binding.scope];
  let defaultScope: McpScenarioScope = binding.scope;
  if (binding.defaultScope !== undefined || binding.allowedScopes !== undefined) {
    if (!validScene(binding.defaultScope) || binding.defaultScope !== binding.scope ||
      !Array.isArray(binding.allowedScopes) || binding.allowedScopes.length === 0 ||
      binding.allowedScopes.length > MCP_SCENARIO_SCOPES.length ||
      !binding.allowedScopes.every(validScene) ||
      new Set(binding.allowedScopes).size !== binding.allowedScopes.length ||
      !binding.allowedScopes.includes(binding.defaultScope)) return deny();
    defaultScope = binding.defaultScope;
    allowed = binding.allowedScopes;
  }
  return {scope:defaultScope,defaultScope,allowedScopes:[...allowed]};
}
export function resolveOnboardedMcpAccess(
  tokenScopes: readonly string[],
  pathname: string,
  binding: CloudAgentSceneBinding,
): McpAccess {
  const {defaultScope,allowedScopes:allowed} = cloudAgentScopes(binding);
  const deny = denyScene;
  const tokenScenes = [...new Set(tokenScopes.filter(isMcpScenarioScope))];
  const aliasScope = Object.hasOwn(MCP_PATH_ALIASES, pathname) ? MCP_PATH_ALIASES[pathname] : undefined;
  if (pathname !== MCP_CANONICAL_PATH && aliasScope === undefined) return deny();
  const selected = aliasScope ?? (tokenScenes.length === 1 ? tokenScenes[0]! : defaultScope);
  if (!tokenScenes.includes(selected) || !allowed.includes(selected)) return deny();
  return resolveMcpAccess([selected], pathname);
}
