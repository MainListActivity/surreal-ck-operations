/**
 * 公司 MCP（第二期：只读工具 + 结构化交卷/复核/受阻 + company_ops 次数预算）：云端执行者（先 Devin Cloud）经原生 MCP 调公司工具。
 * 写工具只把结论落到 task.mcp_outcome，状态机仍由持租约的 sidecar 推进；company_ops 入队前按
 * task.mcp_budget / task.mcp_ops_used 做服务端扣次。
 * 身份是 ma_hono company 租户签发的访问令牌（issuer=cfg.idp.issuer、audience=<origin>/api/mcp、
 * scope 含 company.work）；哪些主体能用、各自允许哪些员工 provider 由 company_meta:mcp_principals
 * 登记（默认拒绝，老板用 mcp.principal.* 管理）。需要任务的工具按任务的 current_employee 绑定员工身份，
 * 再经命令守卫 decide 复用员工策略/停用/保护清单；每次调用（含被拒）写 ops_audit。
 * 传输无状态：每请求新建 McpServer 与 WebStandardStreamableHTTPServerTransport。
 */
import { isDualActivityTool } from '../../src/dual-progress.ts';
import { dualCall, renewDualLease, heldDualToolLease, type DualActor } from '../../src/dual-queue.ts';
import { coordinationSeat, coordinationTeam, resolveDualSeat } from '../../src/dual-seats.ts';
import { dailyReport, dailyReportInput } from '../../src/daily-report.ts';
import { isDailyReporter } from '../../src/daily-reporter.ts';
import { McpServer as ModernMcpServer, createMcpHandler } from '@modelcontextprotocol/server';
import {appendDraftDiscovery, checkEventsRouting, eventProfile, isEventMethod, isModernMcp, legacyEvents, modernEventsExtension, type EventProfile} from './mcp-events.ts';
import type {EventHost} from '../../src/dual-events.ts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { RecordId, type Surreal } from 'surrealdb';
import { audit, decide } from '../../src/command-guard.ts';
import { CompanyError } from '../../src/core-errors.ts';
import { optionalDeploymentLandscape } from '../../src/landscape.ts';
import { mcpPrincipalsOf, type McpPrincipal } from '../../src/mcp-principals.ts';
import { isMcpGrantPath } from '../../src/mcp-grants.ts';
import { mcpAccessActive, mcpIntrospection, mcpAgentSessionAllowed, mcpExecutorManage } from '../../src/mcp-agent-access.ts';
import { boundEpochAllowed, loginEnableEpoch } from '../../src/mcp-agent-enabled.ts';
import { executorManagerEnabled, auditExecutorManagementDenial } from '../../src/mcp-agent-permissions.ts';
import { clip, redactText } from '../../src/ops/redact.ts';
import { ProjectStore } from '../../src/projects.ts';
import { acceptanceMatrix } from '../../src/dispatcher/acceptance-matrix.ts';
import { coordinationDecisionsOf } from '../../src/coordination-decisions.ts';
import { coordinationRecord, type CoordinationGrant } from '../../src/coordination.ts';
import { isoDateTimeOf } from '../../src/iso-time.ts';
import {
  MCP_LEGACY_SCOPE, McpScopeError, isMcpScenarioScope, mcpAccessAllows,
  mcpMetadataUrlOf, mcpResourceForPath, resolveMcpAccess, resolveOnboardedMcpAccess, cloudAgentScopes, MCP_SCENARIO_SCOPES, type McpAccess,
} from '../../src/mcp-scopes.ts';
import { queueDotJob, acceptOffer, checkRound, dotEnabled, dotOffer, varsFor, LIVE, ACCEPTED, DOT_DEF, DOT_PROVIDER, DOT_TOOL } from './dot-round.ts';
import { persistDocsAttemptOrOutcome } from './knowledge/docs-audit-relay.ts';
import { documentAudit, documentAuditName } from './docs-audit.ts';
import { requireDocsGrant } from '../../src/knowledge/docs-access.ts';
import { docsCall, DocsClientError } from './knowledge/docs-call.ts';
import { DOCS_INPUT_LIMITS, type InternalDocs } from './knowledge/docs-service.ts';
import { auditSummary } from './audit.ts';
import { ALGORITHMS, jwksFor } from './auth/jwt.ts';
import type { Sessions } from './db.ts';
import type { Config } from './env.ts';
import { enqueueJob, jobFailure, readJob, waitForJob, type JobRecord } from './jobs.ts';
import { isRecord } from './rows.ts';
import { runOwnerApi } from './commands.ts';
import { CoordinationDesk, UNBLOCK_REASONS } from '../../src/coordination.ts';
import { OutboundMessageStore } from '../../src/outbound-messages.ts';

/** 公司 MCP 白名单（唯一权威在 src/mcp-ops.ts，owner-api 的 mcp.budget.set 也要用它）：company_ops 只允许这几个只读运维命令。 */
export { MCP_OPS_ALLOW } from '../../src/mcp-ops.ts';
import { MCP_OPS_ALLOW } from '../../src/mcp-ops.ts';
import { issueRepoAccess, repoAccessAuditSafe } from '../../src/github-repo-access.ts';
import { REPORT_DOCUMENT_GUIDANCE, resolveReportReference } from '../../src/mcp-report-reference.ts';
import { issueVerifyAuthTicket, verifyAuthTicketAuditSafe, type VerifyAuthTicketRunner } from '../../src/mcp-verify-auth-ticket.ts';
import { runCloudDiagnose, cloudDiagnoseAuditSafe, CLOUD_DIAGNOSE_ACTION_NAMES, CLOUD_ASSET_ACTIONS, runCloudAssetAction, cloudAssetAuditAction, cloudAssetNeedOf, type CloudDiagnoseRunner, type CloudAssetExecRunner } from '../../src/mcp-cloud-diagnose.ts';
import { listComputeAssets,computeAssetIdsForLandscapeHost,registeredComputeHealth,resolveComputeAsset } from '../../src/cloud/compute-assets.ts';
import { OAUTH_INCIDENT_ACTION, type OAuthIncidentRunner } from '../../src/mcp-oauth-incident.ts';
import {
  DEVICE_VERIFY_ACTION_NAMES,
  deviceVerifyAuditSafe,
  runDeviceVerify,
  type DeviceVerifyRunner,
} from '../../src/mcp-device-verify.ts';
/** company_ops 每 (task, delivery, tool) 的默认次数上限；任务可用 mcp_budget 覆盖（0=禁止）。 */
export const MCP_OPS_DEFAULT_BUDGET = 3;

const MAX_BODY_BYTES = 256 * 1024;
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BEARER = /^Bearer\s+(\S+)$/i;

/** 已验签的 MCP 令牌声明。 */
export interface McpToken {
  /** Server-only lifecycle generation; never accepted from claims or MCP arguments. */
  authRevision?:number;
  sub: string;
  scopes: string[];
  exp: number;
  clientId?: string;
}

/** 验证 MCP 访问令牌：算法/签名/过期之外，scope 必须含受支持的 scope（旧 company.work 或三场景之一），sub 必须非空。 */
export async function verifyMcpToken(
  token: string,
  cfg: Config,
  resource: string,
  keys: JWTVerifyGetKey = jwksFor(cfg.idp.jwksUrl),
): Promise<McpToken> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, keys, { issuer: cfg.idp.issuer, audience: resource, algorithms: ALGORITHMS });
    payload = verified.payload;
  } catch {
    throw new CompanyError('unauthorized', '令牌无效或已过期');
  }
  // 只承认本资源精确的单值 audience；不接受数组或多受众令牌（别名与规范端点各自独立）。
  if (typeof payload.aud !== 'string' || payload.aud !== resource) {
    throw new CompanyError('unauthorized', '令牌受众与受保护资源不匹配');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new CompanyError('unauthorized', '令牌缺少主体声明');
  }
  const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/u).filter(Boolean) : [];
  if (!scopes.includes(MCP_LEGACY_SCOPE) && !scopes.some(isMcpScenarioScope)) {
    throw new CompanyError('unauthorized', '令牌缺少受支持的 MCP scope');
  }
  if (typeof payload.exp !== 'number') throw new CompanyError('unauthorized', '令牌缺少过期声明');
  const act = payload.act as { sub?: unknown } | undefined;
  return {
    sub: payload.sub,
    scopes,
    exp: payload.exp,
    clientId: typeof payload.client_id === 'string' ? payload.client_id
      : typeof act?.sub === 'string' ? act.sub : undefined,
  };
}

export interface McpDeps {
  cfg: Config;
  docs?: InternalDocs;
  sessions: Sessions;
  keys?: JWTVerifyGetKey;
  now?: () => Date;
  /** 执行端作业的等待毫秒数；缺省与网关相同（25 秒）。 */
  waitMs?: number;
  fetch?: typeof fetch;
  /** 测试可注入的 GitHub App 客户端；缺省走真实 HTTPS。 */
  githubApp?: import('../../src/github-app-access.ts').GithubAppClient;
  /**
   * v0.13.152：独立场景 verify_auth_ticket 的实际登录签发端口。
   * 未注入 → 工具 fail-closed（not_configured）；Worker 不注入，保持依赖图干净。
   */
  verifyAuthTicket?: VerifyAuthTicketRunner;
  /**
   * v0.13.152：独立场景 cloud_diagnose 的只读诊断端口。
   * 未注入 → 工具 fail-closed（not_configured）；Worker 不注入。
   */
  cloudDiagnose?: CloudDiagnoseRunner;
  cloudAssetExec?: CloudAssetExecRunner;
  oauthIncident?: OAuthIncidentRunner;
  /**
   * v0.13.157：独立场景 device_verify 的受控隔离设备执行端口。
   * 未注入 → 工具 fail-closed（not_configured）；Worker 不注入。
   */
  deviceVerify?: DeviceVerifyRunner;
  eventsHost?:EventHost;
  executorWake?: import('../../src/mcp-bound-jobs.ts').ExecutorWakeRunner;
  reportStore?: import('../../src/r2-report-store.ts').ReportStore;
}

/** 本请求的 MCP 受保护资源标识：规范端点 <origin>/api/mcp，薄别名 <origin>/api/mcp/<alias>。 */
export function mcpResourceOf(requestUrl: string): string {
  const url = new URL(requestUrl);
  return mcpResourceForPath(url.origin, url.pathname);
}

export const unauthorized = (resource: string): Response => Response.json(
  { error: { code: 'unauthorized', message: '需要有效的公司 MCP 令牌' } },
  {
    status: 401,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'www-authenticate': `Bearer resource_metadata="${mcpMetadataUrlOf(resource)}"`,
    },
  },
);

 /** 静态授权已退役：包括历史有效授权；不读取路径秘密、不查库、不挑战 OAuth。 */
export const retiredGrantResponse = (): Response => Response.json(
  { error: {code:'not_found',message:'静态 MCP 授权已退役，请使用 OAuth 统一入口'} },
  {status:410,headers:{'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'}},
);

function jsonSafe(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ error: { code: 'serialization_error', message: '工具结果无法序列化' } });
  }
}

function toolSuccess(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: jsonSafe(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

/** 错误 details 里唯一允许对外投影的脱敏字段：need 列表（修复建议）；其它字段一律不透出。 */
function toolErrorNeed(error: CompanyError): string[] | undefined {
  const details = error.details;
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined;
  const raw = (details as { need?: unknown }).need;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) return undefined;
  if (!raw.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 200)) return undefined;
  return raw as string[];
}

function toolError(error: unknown) {
  const need = error instanceof CompanyError ? toolErrorNeed(error) : undefined;
  const rawJobId=error instanceof CompanyError&&error.code==='temporarily_unavailable'&&isRecord(error.details)?error.details.jobId:undefined;
  const jobId=typeof rawJobId==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(rawJobId)?rawJobId:undefined;
  const payload = error instanceof CompanyError
    ? { error: { code: error.code, message: clip(redactText(error.message), 200),
      ...(need ? { need } : {}),...(jobId?{jobId}:{}),
      ...(error instanceof DocsClientError ? { category: error.category, ...(error.field ? { field: error.field } : {}) } : {}) } }
    : { error: { code: 'internal', message: '工具执行失败' } };
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: jsonSafe(payload) }],
    structuredContent: payload,
  };
}

const forbidden = (reason: string): CompanyError => new CompanyError('forbidden', reason);
const invalid = (reason: string): CompanyError => new CompanyError('invalid', reason);

/** 绑定已知时的拒绝/出错：审计里 actor 记员工（而不是 mcp:<sub>），task 记任务。 */
class McpToolRefusal extends CompanyError {
  readonly actor: string;
  readonly task?: string;
  constructor(
    code: ConstructorParameters<typeof CompanyError>[0],
    reason: string,
    actor: string,
    task?: string,
    details?: unknown,
  ) {
    super(code, reason, false, details);
    this.actor = actor;
    this.task = task;
  }
}

/** taskId 输入：接受 task:x 或裸 id。 */
function taskKeyOf(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const id = raw.startsWith('task:') ? raw.slice(5) : raw;
  if (!TASK_ID.test(id)) throw invalid('taskId invalid');
  return id;
}

interface TaskRow extends Record<string, unknown> {
  title?: string;
  state?: string;
  project?: unknown;
  discipline?: string;
  executor_role?: string;
  requirement?: string;
  acceptance_text?: string;
  worktree?: { branch?: string };
  current_employee?: string | null;
  lease_expires_at?: number | null;
  delivery_id?: string | null;
  fence?: number;
  mcp_budget?: unknown;
  mcp_ops_used?: unknown;
}

/** 任务绑定判定（全部满足才放行）：任务存在、current_employee 非空、租约未过期、持有者 provider ∈ 主体 providers。 */
async function bindTask(
  db: Surreal,
  principal: McpPrincipal,
  taskId: string,
  nowSeconds: number,
): Promise<{ task: TaskRow; employee: string }> {
  const task = await db.select<TaskRow>(new RecordId('task', taskId));
  if (!task) throw forbidden('任务不存在');
  const holder = typeof task.current_employee === 'string' ? task.current_employee : '';
  const expiresAt = typeof task.lease_expires_at === 'number' ? task.lease_expires_at : 0;
  if (!holder) throw forbidden('任务没有租约持有者');
  if (!(expiresAt > nowSeconds)) throw new McpToolRefusal('forbidden', '任务租约已过期', holder, taskId);
  const employee = await db.select<{ provider?: unknown }>(new RecordId('employee', holder));
  const provider = typeof employee?.provider === 'string' ? employee.provider : '';
  if (!principal.providers.includes(provider)) throw new McpToolRefusal('forbidden', '这不是本身份的任务', holder, taskId);
  if (provider === DOT_PROVIDER && (keyOfRecord((employee as Record<string,unknown>).def) !== DOT_DEF ||
    !dotOffer(task, nowSeconds) || !await dotEnabled(db))) throw forbidden('没有本轮已授权的任务');
  return { task, employee: holder };
}

/**
 * 绑定 + 命令守卫后的任务操作前提：decide 允许才返回任务与员工。
 * decide 的命令名用 mcp_tool.<tool> 而不是审计用的 mcp.<tool>：HARD_OWNER_ONLY 的 'mcp.*'
 * 是给老板命令（mcp.principal.* / mcp.budget.set）的硬锁，员工身份的 MCP 调用不能以它为名，
 * 否则所有工具都被硬锁拒掉。
 */
async function boundAndDecided(
  ctx: ToolContext,
  principal: McpPrincipal,
  taskId: string,
  command: string,
  handle?: unknown,
): Promise<{ task: TaskRow; employee: string }> {
  const { task, employee } = await bindTask(ctx.db, principal, taskId, ctx.nowSeconds);
  if (principal.providers.includes(DOT_PROVIDER)) {
    if (![DOT_TOOL, 'mcp_tool.task_submit', 'mcp_tool.task_block', 'mcp_tool.task_context'].includes(command)) throw forbidden('此工具不在一期范围');
    checkRound(task, principal.sub, handle, ctx.nowSeconds);
  }
  const decision = await decide(ctx.db, {
    actorKind: 'agent', actor: employee, task: taskId, command, now: ctx.nowSeconds,
  });
  if (!decision.allow) throw new McpToolRefusal('forbidden', decision.reason, employee, taskId);
  return { task, employee };
}

/** 租约身份要素：写工具的条件 UPDATE 只认 current_employee + delivery_id + fence + 未过期。 */
function leaseFacts(task: TaskRow): { delivery: string; fence: number } | undefined {
  const delivery = typeof task.delivery_id === 'string' && task.delivery_id ? task.delivery_id : undefined;
  const fence = typeof task.fence === 'number' && Number.isInteger(task.fence) ? task.fence : undefined;
  return delivery && fence !== undefined ? { delivery, fence } : undefined;
}

/**
 * 写工具只写 task.mcp_outcome，不碰 version/fence/state/current_employee/delivery_id
 *（schema 065 的 dispatch_task_fence 事件会拦身份变化）。一条条件 UPDATE 竞态安全；
 * 读后租约变化未命中 → forbidden「任务租约已变化」。本轮内允许覆盖（后写为准）。
 */
async function recordMcpOutcome(
  ctx: ToolContext,
  task: TaskRow,
  taskId: string,
  employee: string,
  outcome: { kind: 'submit' | 'review' | 'block'; text: string; pr?: string; sha?: string; verdict?: string; report?: { url: string; sha: string } },
): Promise<void> {
  const facts = leaseFacts(task);
  if (!facts) throw new McpToolRefusal('forbidden', '任务租约信息不完整', employee, taskId);
  if (isRecord(task.dot_accept) && task.dot_accept.sub === ctx.token.sub && task.dot_accept.delivery === facts.delivery && task.dot_accept.fence === facts.fence) {
    const v = varsFor(task,taskId,ctx.token.sub,ctx.nowSeconds);
    const o = {kind:outcome.kind,text:outcome.text,employee,delivery:facts.delivery,fence:facts.fence,sub:ctx.token.sub,
      ...(outcome.report ? { report: outcome.report } : {})};
    const [written] = await ctx.db.query<[TaskRow[]]>(`UPDATE $task SET mcp_outcome = $o, mcp_outcome.at = time::now()
      WHERE ${LIVE} AND ${ACCEPTED} AND (mcp_outcome = NONE OR mcp_outcome.delivery != $delivery OR mcp_outcome.fence != $fence) RETURN AFTER;`,
      {...v, handle:task.dot_accept.handle,o});
    if (written?.length) return;
    // Lost response or a racing retry: acknowledge only identical, still-current terminal evidence.
    const latest = await ctx.db.select<TaskRow>(v.task);
    if (latest) {
      checkRound(latest,ctx.token.sub,task.dot_accept.handle,ctx.nowSeconds);
      if (isRecord(latest.mcp_outcome) && Object.entries(o).every(([k,val])=>latest.mcp_outcome && (latest.mcp_outcome as Record<string,unknown>)[k]===val)) return;
    }
    throw forbidden('本轮已收尾或已变化');
  }
  const [rows] = await ctx.db.query<[TaskRow[]]>(
    `UPDATE $task SET mcp_outcome = $o, mcp_outcome.at = time::now()
     WHERE current_employee = $emp AND delivery_id = $delivery AND fence = $fence AND lease_expires_at > $now
     RETURN AFTER;`, {
      task: new RecordId('task', taskId),
      emp: employee,
      delivery: facts.delivery,
      fence: facts.fence,
      now: ctx.nowSeconds,
      o: {
        kind: outcome.kind, text: outcome.text,
        ...(outcome.pr ? { pr: outcome.pr } : {}),
        ...(outcome.sha ? { sha: outcome.sha } : {}),
        ...(outcome.report ? { report: outcome.report } : {}),
        ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
        employee, delivery: facts.delivery, fence: facts.fence, sub: ctx.token.sub,
      },
    });
  if (!rows?.length) throw new McpToolRefusal('forbidden', '任务租约已变化', employee, taskId);
}

/** 写工具文本：必填、长度校验，先 redactText 再 clip。 */
function outcomeText(value: unknown, min: number, max: number, name: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min || text.length > max) throw invalid(`${name} 需要 ${min}..${max} 字符`);
  return clip(redactText(text), max);
}

const MCP_PR_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const MCP_SHA_RE = /^[0-9a-f]{7,40}$/;

/** company_ops 单次调用的次数上限：任务 mcp_budget 覆盖（0..20 整数），否则默认 3。 */
function opsBudgetOf(task: TaskRow, tool: string): number {
  const raw = task.mcp_budget;
  if (isRecord(raw)) {
    const value = raw[tool];
    if (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 20) return value as number;
  }
  return MCP_OPS_DEFAULT_BUDGET;
}

/** 已用次数：mcp_ops_used.delivery 与当前 delivery 相同才算；换租约（新 delivery）视为 0。 */
function opsCountsOf(task: TaskRow, delivery: string): Record<string, number> {
  const raw = task.mcp_ops_used;
  if (!isRecord(raw) || raw.delivery !== delivery || !isRecord(raw.counts)) return {};
  const counts: Record<string, number> = {};
  for (const [tool, value] of Object.entries(raw.counts)) {
    if (Number.isInteger(value) && (value as number) > 0) counts[tool] = value as number;
  }
  return counts;
}

/**
 * 入队前扣次：条件 UPDATE（delivery_id + mcp_ops_used 快照）防并发，未命中重读重试最多 3 次，
 * 仍冲突 → conflict。已达上限 → forbidden（不入队）；入队即计次（作业失败也算）。
 */
async function spendOpsBudget(
  ctx: ToolContext,
  task: TaskRow,
  taskId: string,
  employee: string,
  delivery: string,
  tool: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const counts = opsCountsOf(task, delivery);
    const used = counts[tool] ?? 0;
    const limit = opsBudgetOf(task, tool);
    if (used >= limit) {
      throw new McpToolRefusal('forbidden', `本任务 ${tool} 调用次数已用完（${used}/${limit}）`, employee, taskId);
    }
    const prev = task.mcp_ops_used;
    const next = { delivery, counts: { ...counts, [tool]: used + 1 } };
    const where = prev === undefined || prev === null
      ? 'delivery_id = $delivery AND mcp_ops_used = NONE'
      : 'delivery_id = $delivery AND mcp_ops_used = $prev';
    const [rows] = await ctx.db.query<[TaskRow[]]>(
      `UPDATE $task SET mcp_ops_used = $next WHERE ${where} RETURN AFTER;`,
      { task: new RecordId('task', taskId), delivery, prev: prev ?? undefined, next });
    if (rows?.length) return;
    if (attempt >= 2) throw new McpToolRefusal('conflict', '预算扣次冲突，请重试', employee, taskId);
    const fresh = await ctx.db.select<TaskRow>(new RecordId('task', taskId));
    if (!fresh) throw new McpToolRefusal('forbidden', '任务租约已变化', employee, taskId);
    task = fresh;
  }
}

/** 每请求上下文：验签后的主体、库会话与审计帮手。 */
interface ToolContext {
  db: Surreal;
  deps: McpDeps;
  token: McpToken;
  nowSeconds: number;
  access: McpAccess;
  dualActor?: DualActor;
  executorManager?: boolean;
  dailyReporter?: boolean;
}

/** 登记主体：未登记或 enabled=false 即拒绝（令牌有效，工具禁用）；每次调用重读，停用立即生效。 */
async function principalOf(ctx: ToolContext, coordination = false): Promise<McpPrincipal> {
  const principals = await mcpPrincipalsOf(ctx.db);
  const principal = principals.find((item) => item.sub === ctx.token.sub);
  if (!principal || !principal.enabled) throw forbidden('该主体没有登记或已停用');
  // Onboarded OAuth agents are independent subjects, never holders of a shared employee provider/lease.
  // Project/role-scoped tools use workPrincipalOf + the bound grant; the self-upgrade coordinator path stays separate.
  if (principal.cloudAgent && !coordination) throw forbidden('云 Agent 仅可使用已绑定的项目权限，不继承员工租约或共享 provider 权限');
  const dedicated = principal.providers.length === 1 && principal.providers[0] === 'company-coordinator';
  if (coordination ? !dedicated : principal.providers.includes('company-coordinator')) throw forbidden('该身份只能使用已授权的协调工具');
  if (principal.providers.includes(DOT_PROVIDER) && (principal.providers.length !== 1 || principals.filter(p=>p.enabled && p.providers.includes(DOT_PROVIDER)).length !== 1)) throw forbidden('Dot 须使用专属主体');
  return principal;
}

/** Keep the legacy schema for legacy/non-enrolled clients. New fields are
 * exposed only to a verified two-seat session, not to company.work. */
const legacyCloudDiagnoseFields={
  project:z.string().min(1).max(41), action:z.enum([...CLOUD_DIAGNOSE_ACTION_NAMES,OAUTH_INCIDENT_ACTION] as [string,...string[]]),
  env:z.string().min(1).max(41).optional(),service:z.string().min(1).max(64).optional(),since:z.string().min(2).max(8).optional(),
  lines:z.number().int().min(1).max(500).optional(),grep:z.string().min(1).max(100).optional(),
  priority:z.enum(['err','warning','info']).optional(),limit:z.number().int().min(1).max(10).optional(),sha:z.string().length(40).optional(),
};
const legacyCloudDiagnoseInput=z.object(legacyCloudDiagnoseFields).strict();
const cloudDiagnoseInput=z.object({...legacyCloudDiagnoseFields,project:legacyCloudDiagnoseFields.project.optional(),
  action:z.enum([...CLOUD_DIAGNOSE_ACTION_NAMES,OAUTH_INCIDENT_ACTION,...CLOUD_ASSET_ACTIONS] as [string,...string[]]),
  asset:z.string().min(1).max(64).optional(),command:z.string().max(4096).optional(),timeoutSec:z.number().int().min(1).max(120).optional()
}).strict();
function isCloudAssetAttempt(args:unknown):boolean {
  return cloudAssetAuditAction(args)!=='invalid'||isRecord(args)&&['asset','command','timeoutSec'].some(k=>Object.hasOwn(args,k));
}
function cloudAssetErrorCode(error:unknown):'forbidden'|'invalid'|'not_configured'|'temporarily_unavailable'|'upstream_error' {
  if(error instanceof CompanyError&&['forbidden','invalid','not_configured','temporarily_unavailable'].includes(error.code))
    return error.code as 'forbidden'|'invalid'|'not_configured'|'temporarily_unavailable';
  return 'upstream_error';
}
/** Only enum action/outcome and stable authenticated subject survive a rejected request. */
async function auditCloudAsset(ctx:ToolContext,args:unknown,outcome:'ok'|'denied'|'error',reason:string,approved?:{project:string;asset:string;jobId?:string;unit?:string},durationMs?:number){
  const action=cloudAssetAuditAction(args);
  // approved is created solely from the validated registry binding or server-generated result.
  const metadata={action,...(approved??{}),...(durationMs===undefined?{}:{durationMs}),exitCode:null};
  await audit(ctx.db,{actorKind:'agent',actor:`mcp:${ctx.token.sub}`,command:'mcp.cloud_diagnose',args:metadata,outcome,
    reason:`mcp:asset:${reason}`,summary:`asset ${action} ${reason}`+
      (approved?` project=${approved.project} asset=${approved.asset}${approved.unit?' unit='+approved.unit:''}`:'')+
      ` exitCode=null${durationMs===undefined?'':' durationMs='+durationMs}`});
}

/** 记一条 ops_audit（含被拒），reason 前缀 mcp:；审计失败不盖掉原错误。 */
async function auditCall(
  ctx: ToolContext,
  entry: { actor: string; task?: string; command: string; args: unknown; outcome: 'ok' | 'denied' | 'error'; reason?: string; result?: unknown },
): Promise<void> {
  if(entry.command==='mcp.cloud_diagnose'&&isCloudAssetAttempt(entry.args)){
    await auditCloudAsset(ctx,entry.args,entry.outcome,entry.outcome==='ok'?'completed':'rejected');return;
  }
  const safeArgs = isRecord(entry.args) ? Object.fromEntries(Object.entries(entry.args).filter(([k])=>k !== 'offer' && k !== 'roundHandle')) : {};
  // 含秘密的工具回执只回执调用方；审计剥除 token/ticket 等字段。
  const safeResult = entry.command === 'mcp.repo_access' ? repoAccessAuditSafe(entry.result)
    : entry.command === 'mcp.verify_auth_ticket' ? verifyAuthTicketAuditSafe(entry.result)
    : entry.command === 'mcp.cloud_diagnose' ? cloudDiagnoseAuditSafe(entry.result)
    : entry.command === 'mcp.device_verify' ? deviceVerifyAuditSafe(entry.result)
    : entry.result;
  await audit(ctx.db, {
    actorKind: 'agent',
    actor: entry.actor,
    ...(entry.task ? { task: entry.task } : {}),
    command: entry.command,
    args: safeArgs,
    outcome: entry.outcome,
    ...(entry.reason ? { reason: `mcp:${entry.reason}` } : {}),
    ...(safeResult !== undefined && !['mcp.task_accept','mcp.task_current'].includes(entry.command) ? { result: safeResult } : {}),
    summary: auditSummary(entry.command, safeArgs),
  }).catch(() => undefined);
}

/** 包装工具实现：统一记审计、统一转 isError；reason 一律 mcp: 前缀。 */
function guard<T extends Record<string, unknown>>(
  ctx: ToolContext,
  name: string,
  run: (args: T) => Promise<{ actor: string; task?: string; value: unknown }>,
) {
  return async (args: T) => {
    const started=performance.now();
    const publicName = name.replace(/^mcp\./, '');
    const pin=()=>ctx.dualActor?.identity==='executor'&&isDualActivityTool(publicName)
      ?heldDualToolLease(ctx.db,ctx.dualActor,typeof args.project==='string'?args.project:undefined):undefined;
    const recordSuccessfulTool=async(lease:Awaited<ReturnType<typeof heldDualToolLease>>,value:unknown)=>{
      if(ctx.dualActor?.identity!=='executor'||!isDualActivityTool(publicName))return;
      // A timed-out/failed controlled command is evidence of a failed run, not renewed activity.
      const failedExec=publicName==='cloud_diagnose'&&args.action==='exec'&&
        (!isRecord(value)||value.exitCode!==0||value.timedOut!==false);
      // A null proof still runs the post-call grant checks, without attributing this call to
      // another project, a newly claimed lease or a previously unauthenticated subject.
      await renewDualLease(ctx.db,ctx.dualActor,undefined,publicName,failedExec?null:lease??null);
    };
    if (documentAuditName(name)) {
      try {
        if (!mcpAccessAllows(ctx.access, publicName)) throw forbidden('该工具不在当前 scope 内');
        const lease=await pin();
        const value=await documentAudit(name, 'agent', `mcp:${ctx.token.sub}`,
          row => persistDocsAttemptOrOutcome(ctx.db, row), async () => (await run(args)).value);
        // A missing final document-audit receipt is not a successful MCP call.
        await recordSuccessfulTool(lease,value);
        return toolSuccess(value);
      } catch (error) { return toolError(error); }
    }
    try {
      if (!mcpAccessAllows(ctx.access, publicName)) throw forbidden('该工具不在当前 scope 内');
      const lease=await pin();
      const { actor, task, value } = await run(args);
      await recordSuccessfulTool(lease,value);
      await auditCall(ctx, { actor, task, command: name, args, outcome: 'ok', result: value });
      // Even a result already committed by the native runner must not be delivered
      // after disable/re-enable between the wait, audit and gateway response.
      if(['mcp.verify_auth_ticket','mcp.device_verify','mcp.cloud_diagnose'].includes(name)&&
        !await boundEpochAllowed(ctx.db,ctx.token.sub,ctx.token.authRevision))throw forbidden('作业交付代次已失效');
      return toolSuccess(value);
    } catch (error) {
      if(name==='mcp.cloud_diagnose'&&isCloudAssetAttempt(args)){
        const code=cloudAssetErrorCode(error);
        await auditCloudAsset(ctx,args,code==='forbidden'||code==='invalid'?'denied':'error',code,undefined,Math.max(0,Math.round(performance.now()-started))).catch(()=>undefined);
        return toolError(new CompanyError(code,'受控资产诊断未完成：'+code,code==='temporarily_unavailable',error instanceof CompanyError&&code==='temporarily_unavailable'?error.details:code==='not_configured'?{need:cloudAssetNeedOf(error)}:undefined));
      }
      const reason = error instanceof CompanyError ? error.message : '工具执行失败';
      const refusal = error instanceof McpToolRefusal ? error : undefined;
      await auditCall(ctx, {
        actor: refusal?.actor ?? `mcp:${ctx.token.sub}`,
        task: refusal?.task,
        command: name, args,
        outcome: error instanceof CompanyError && error.code === 'forbidden' ? 'denied' : 'error',
        reason,
      });
      return toolError(error);
    }
  };
}

const keyOfRecord = (value: unknown): string | undefined => {
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id: unknown }).id;
    if (typeof id === 'string') return id;
    if (id && typeof id === 'object' && 'id' in id) {
      const inner = (id as { id: unknown }).id;
      return typeof inner === 'string' ? inner : inner != null ? String(inner) : undefined;
    }
  }
  return undefined;
};

const textCap = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value ? clip(redactText(value), max) : undefined;

async function latestEvidence(db: Surreal, taskId: string, actions: readonly string[]): Promise<unknown> {
  const [rows] = await db.query<[Array<{ evidence?: unknown; action?: string; at?: unknown }>]>(
    'SELECT evidence, action, at FROM audit WHERE task = $task AND action IN $actions ORDER BY at DESC LIMIT 1;',
    { task: new RecordId('task', taskId), actions: [...actions] });
  return rows?.[0]?.evidence;
}

/** 把项目档案投影成对外安全形状：不含 repoPath 本机路径与任何 secrets。 */
function projectProfileOf(view: Awaited<ReturnType<ProjectStore['get']>>) {
  if (!view) return undefined;
  return {
    id: view.id,
    name: view.name,
    defaultBranch: view.defaultBranch,
    release: view.release,
    rollback: view.rollback,
    redLines: view.redLines,
    services: view.services,
    runbooks: view.runbooks,
    envs: view.envs.map((env) => ({ name: env.name, url: env.url, healthUrl: env.healthUrl, verify: env.verify })),
  };
}

async function taskContextValue(ctx: ToolContext, task: TaskRow, taskId: string): Promise<unknown> {
  const projectId = keyOfRecord(task.project);
  const [lastReturn, lastSubmit] = await Promise.all([
    latestEvidence(ctx.db, taskId, ['return']),
    latestEvidence(ctx.db, taskId, ['submit', 'owner_submit']),
  ]);
  const projectProfile = projectId ? projectProfileOf(await new ProjectStore(ctx.db).get(projectId)) : undefined;
  const repo = projectId ? optionalDeploymentLandscape()?.repos.find((item) => item.project === projectId) : undefined;
  const evidenceText = (value: unknown): unknown =>
    typeof value === 'string' ? clip(redactText(value), 4000) : value;
  const value: Record<string, unknown> = {
    taskId,
    title: textCap(task.title, 2000),
    state: textCap(task.state, 2000),
    ...(projectId ? { project: projectId } : {}),
    ...(textCap(task.discipline, 2000) ? { discipline: textCap(task.discipline, 2000) } : {}),
    ...(textCap(task.executor_role, 2000) ? { executorRole: textCap(task.executor_role, 2000) } : {}),
    ...(textCap(task.requirement, 8000) ? { requirement: textCap(task.requirement, 8000) } : {}),
    ...(textCap(task.acceptance_text, 8000) ?? textCap(task.requirement, 8000)
      ? { acceptance: textCap(task.acceptance_text, 8000) ?? textCap(task.requirement, 8000) } : {}),
    ...(task.worktree && typeof task.worktree === 'object' && typeof task.worktree.branch === 'string'
      ? { branch: task.worktree.branch } : {}),
    ...(repo ? { repo: { id: repo.id, github: repo.github } } : {}),
    ...(lastReturn !== undefined && lastReturn !== null ? { lastReturn: evidenceText(lastReturn) } : {}),
    ...(lastSubmit !== undefined && lastSubmit !== null ? { lastSubmit: evidenceText(lastSubmit) } : {}),
    ...(projectProfile ? { projectProfile } : {}),
  };
  // 整体 ≤64KB：超出时截掉最长的字符串字段并标 truncated。
  let serialized = jsonSafe(value);
  if (serialized.length <= 64 * 1024) return value;
  let longestKey = '';
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && item.length > (value[longestKey]?.toString().length ?? -1)) longestKey = key;
  }
  if (longestKey) {
    value[longestKey] = clip(String(value[longestKey]), 2000);
    value.truncated = true;
    serialized = jsonSafe(value);
  }
  if (serialized.length > 64 * 1024) {
    return { truncated: true, taskId, title: value.title, state: value.state, project: value.project };
  }
  return value;
}


/** work_next：允许普通主体与已登记的协调主体；仍要求主体已登记且启用，Dot 专属规则沿用。 */
async function workPrincipalOf(ctx: ToolContext): Promise<McpPrincipal> {
  const principals = await mcpPrincipalsOf(ctx.db);
  const principal = principals.find((item) => item.sub === ctx.token.sub);
  if (!principal || !principal.enabled) throw forbidden('该主体没有登记或已停用');
  if (principal.providers.includes(DOT_PROVIDER) && (principal.providers.length !== 1 ||
    principals.filter((item) => item.enabled && item.providers.includes(DOT_PROVIDER)).length !== 1)) {
    throw forbidden('Dot 须使用专属主体');
  }
  return principal;
}

/** 当前主体的项目/岗位/任务 grant（既有协调 grant 记录）；缺失或停用返回 undefined（不凭 provider 猜测项目）。 */
async function workGrantOf(ctx: ToolContext): Promise<CoordinationGrant | undefined> {
  const raw = await ctx.db.select<Record<string, unknown>>(coordinationRecord('grant', ctx.token.sub));
  if (!raw || raw.enabled !== true || raw.subject !== ctx.token.sub) return undefined;
  const listOf = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
  const projects = listOf(raw.projects), tasks = listOf(raw.tasks), roles = listOf(raw.roles);
  if (!projects || !tasks || !roles) return undefined;
  const codeProjects = raw.codeProjects === undefined ? undefined : listOf(raw.codeProjects);
  if (raw.codeProjects !== undefined && !codeProjects) return undefined;
  return {
    subject: ctx.token.sub, enabled: true, projects, tasks, roles,
    ...(codeProjects && codeProjects.length && !(ctx.access.mode==='scenario' && ctx.access.scenarioScopes.length===1 && ctx.access.scenarioScopes[0]==='product.ops') ? { codeProjects } : {}),
  };
}

const workText = (value: unknown, max: number): string =>
  typeof value === 'string' ? clip(redactText(value), max) : '';

/** 验收证据当前/历史判定：按提交 attempt 与 head 对齐（无 attempt 时回落版本号）。 */
function workEvidenceStatus(task: Record<string, unknown>, row: Record<string, unknown>): 'current' | 'historical' {
  const attempt = typeof task.acceptance_attempt === 'number' ? task.acceptance_attempt : undefined;
  const rowAttempt = typeof row.attempt === 'number' ? row.attempt : undefined;
  const head = typeof task.acceptance_head === 'string' ? task.acceptance_head : undefined;
  if (attempt !== undefined && rowAttempt !== undefined) {
    return rowAttempt === attempt && (head === undefined || row.sha === head) ? 'current' : 'historical';
  }
  return typeof row.task_version === 'number' && typeof task.version === 'number' && row.task_version === task.version
    ? 'current' : 'historical';
}

function workEvidenceView(task: Record<string, unknown>, row: Record<string, unknown>) {
  const status = workEvidenceStatus(task, row);
  return {
    id: String(row.id ?? ''), acId: String(row.ac_id ?? ''), kind: String(row.kind ?? ''), sha: String(row.sha ?? ''),
    environment: row.environment ?? null, attempt: row.attempt ?? null, evidenceType: String(row.evidence_type ?? ''),
    verified: row.verified === true, verifier: String(row.verifier ?? ''), actor: String(row.actor ?? ''),
    at: isoDateTimeOf(row.at) || null,
    criteriaVersion: row.criteria_version ?? null, taskVersion: row.task_version ?? null,
    digest: String(row.digest ?? ''), status,
  };
}

const WORK_PRIORITY_RANK: Record<string, number> = {
  merge_pending: 1, verification_pending: 2, qa_return_adjudication: 3, ready_task: 4,
};
const WORK_QUEUE_LIMIT = 5;
const WORK_CLAIM_UNSUPPORTED = '本轮不支持 claim：没有可复用的原子领取/并发契约；work_next 默认只读，不改员工租约、调度或 QA 裁决';

/**
 * work_next（v0.13.147 唯一新增工具）：默认只读，按当前主体 grant 计算真实后续可执行提示词。
 * 优先级：待合并（done 且当前版本独立 QA 通过）→ 待验证（review）→ QA 退回裁决（ready 且当前裁决为 QA 退回）→ ready 队列。
 * 持有有效员工租约或 dispatch_attempt 在途锁的任务不作为可抢项返回（列入 excluded）；范围外任务不读取。
 * 缺事实（无 grant、合并状态、冻结验收矩阵、裁决正文、验收证据）显式标 unknown，不编造。
 * 相同快照重复读取只做 SELECT，不写任务/租约/claim 状态（沿用现有每调用 ops_audit 审计）。
 */
async function workNextValue(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  if (args.claim === true) throw invalid(WORK_CLAIM_UNSUPPORTED);
  await workPrincipalOf(ctx);
  const grant = await workGrantOf(ctx);
  const claim = { supported: false, requested: false, applied: false, reason: WORK_CLAIM_UNSUPPORTED };
  if (!grant) {
    return {
      status: 'idle', priorityOrder: Object.keys(WORK_PRIORITY_RANK), next: null, queue: [],
      excluded: [], unknowns: ['project_grant_unknown'],
      scope: { kind: 'none', projects: [], tasks: [], roles: [], codeProjects: [] },
      claim,
    };
  }
  const scope = {
    kind: 'grant', projects: [...grant.projects], tasks: [...grant.tasks], roles: [...grant.roles],
    codeProjects: [...(grant.codeProjects ?? [])],
  };
  const projects = grant.projects.map((project) => new RecordId('project', project));
  const [rows] = await ctx.db.query<[Array<Record<string, unknown>>]>(`
    SELECT id, title, state, version, project, executor_role, reviewer_role, current_employee, lease_expires_at,
      dispatch_attempt, submitted_by, accepted_by, acceptance_head, acceptance_attempt, work_intent,
      acceptance_criteria, acceptance_text, context_pack_hash, context_pack_baseline_hash, model
    FROM task WHERE state != 'void' AND executor_role IN $roles
      AND (record::id(id) IN $tasks OR project IN $projects)
    ORDER BY id LIMIT 200;`, { roles: grant.roles, tasks: grant.tasks, projects });
  const tasks = (rows ?? []).filter((row) => typeof keyOfRecord(row.id) === 'string');
  const taskIds = tasks.map((row) => keyOfRecord(row.id)!);
  const taskRecords = taskIds.map((id) => new RecordId('task', id));
  let decisionRows: Array<Record<string, unknown>> = [];
  let evidenceRows: Array<Record<string, unknown>> = [];
  if (taskRecords.length > 0) {
    const [decisions] = await ctx.db.query<[Array<Record<string, unknown>>]>(`
      SELECT id, task, action, actor, version, at, string::slice(evidence ?? '', 0, 4000) AS evidence
      FROM audit WHERE task IN $tasks AND action IN ['return', 'accept', 'owner_approve']
      ORDER BY at DESC, id DESC LIMIT 200;`, { tasks: taskRecords });
    decisionRows = decisions ?? [];
    const [evidence] = await ctx.db.query<[Array<Record<string, unknown>>]>(`
      SELECT id, task, ac_id, kind, sha, environment, attempt, evidence_type, source, verified, verifier, actor, at,
        criteria_version, task_version, digest
      FROM acceptance_evidence WHERE task IN $tasks ORDER BY at DESC, id DESC LIMIT 200;`, { tasks: taskRecords });
    evidenceRows = evidence ?? [];
  }
  const decisionsByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of decisionRows) {
    const id = keyOfRecord(row.task);
    if (!id) continue;
    const list = decisionsByTask.get(id) ?? [];
    list.push(row);
    decisionsByTask.set(id, list);
  }
  const evidenceByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of evidenceRows) {
    const id = keyOfRecord(row.task);
    if (!id) continue;
    const list = evidenceByTask.get(id) ?? [];
    list.push(row);
    evidenceByTask.set(id, list);
  }
  const excluded: Array<{ taskId: string; reason: string }> = [];
  const candidates: Array<{ priority: string; taskId: string; item: Record<string, unknown> }> = [];
  const unknowns = new Set<string>();
  if (tasks.length >= 200) unknowns.add('task_scan_truncated');
  for (const row of tasks) {
    const taskId = keyOfRecord(row.id)!;
    const state = typeof row.state === 'string' ? row.state : '';
    if (!['ready', 'review', 'done'].includes(state)) continue;
    const leaseActive = typeof row.current_employee === 'string' && row.current_employee.length > 0 &&
      typeof row.lease_expires_at === 'number' && row.lease_expires_at > ctx.nowSeconds;
    if (leaseActive) { excluded.push({ taskId, reason: 'active_employee_lease' }); continue; }
    if (row.dispatch_attempt !== undefined && row.dispatch_attempt !== null) {
      excluded.push({ taskId, reason: 'dispatch_attempt_pending' }); continue;
    }
    const decisions = coordinationDecisionsOf(row, decisionsByTask.get(taskId) ?? []);
    const evidence = (evidenceByTask.get(taskId) ?? []).map((item) => workEvidenceView(row, item));
    const currentEvidence = evidence.filter((item) => item.status === 'current');
    const historicalEvidence = evidence.filter((item) => item.status === 'historical');
    const isCode = (row.work_intent as { kind?: unknown } | undefined)?.kind === 'code';
    let priority: string | undefined;
    let mergeStatus: Record<string, unknown> | undefined;
    if (state === 'review') {
      priority = 'verification_pending';
    } else if (state === 'done') {
      const accepted = decisions.some((item) => item.verdict === 'qa_accept' && item.current && item.source === 'independent_qa' && !item.superseded);
      if (!isCode || !accepted) continue;
      priority = 'merge_pending';
      mergeStatus = { status: 'unknown', reason: '服务端没有合并事实（未记录合并审计或合并提交 SHA）' };
      unknowns.add('merge_status_unknown');
    } else {
      const latest = decisions[0];
      if (latest && latest.current && latest.verdict === 'qa_return' && latest.source !== 'coordinator') {
        priority = 'qa_return_adjudication';
      } else {
        priority = 'ready_task';
      }
    }
    const matrix = acceptanceMatrix({
      acceptanceCriteria: Array.isArray(row.acceptance_criteria) ? row.acceptance_criteria as never : null,
      acceptanceText: typeof row.acceptance_text === 'string' ? row.acceptance_text : null,
    });
    const matrixValue = matrix
      ? { status: 'available', entries: matrix.entries, omitted: matrix.omitted }
      : { status: 'unknown', reason: '缺少冻结验收事实（acceptance_criteria 与 acceptance_text 均为空）' };
    if (!matrix) unknowns.add(`acceptance_matrix_unknown:${taskId}`);
    const title = workText(row.title, 200);
    const project = keyOfRecord(row.project);
    const executorRole = typeof row.executor_role === 'string' ? row.executor_role : '';
    const reviewerRole = typeof row.reviewer_role === 'string' ? row.reviewer_role : '';
    const version = typeof row.version === 'number' ? row.version : null;
    const evidenceSummary = evidence.length === 0
      ? '验收证据状态 unknown（无 acceptance_evidence 记录）'
      : `验收证据：当前版本 ${currentEvidence.length} 条（已核验 ${currentEvidence.filter((item) => item.verified).length}），历史 ${historicalEvidence.length} 条`;
    const latestDecision = decisions[0];
    const decisionSummary = latestDecision
      ? `最新裁决：${latestDecision.verdict}（来源 ${latestDecision.source}，current=${latestDecision.current}，superseded=${latestDecision.superseded}，正文状态 ${latestDecision.textStatus}）${latestDecision.text ? `：${latestDecision.text}` : ''}`
      : '裁决状态 unknown（无 return/accept/owner_approve 审计记录）';
    const matrixSummary = matrix ? matrix.section : '验收矩阵状态 unknown（无冻结验收事实）';
    const head = [
      `工单 ${taskId}《${title}》`, `state=${state}`, version === null ? 'version unknown' : `v${version}`,
      project ? `project=${project}` : 'project unknown', `执行岗位 ${executorRole || 'unknown'}`, `复核岗位 ${reviewerRole || 'unknown'}`,
    ].join('，');
    const prompt = priority === 'merge_pending'
      ? `${head}：已通过独立 QA，当前待合并（合并状态 unknown：服务端无合并事实）。请核对已复核 SHA 与 PR head，按仓库规则合并并记录实际合并提交与部署证据；不要重复合并。\n${decisionSummary}\n${evidenceSummary}`
      : priority === 'verification_pending'
        ? `${head}：已提交，当前待独立验证。请按冻结验收矩阵独立复核提交证据与当前版本裁决，给出通过或退回裁决。\n${decisionSummary}\n${evidenceSummary}\n${matrixSummary}`
        : priority === 'qa_return_adjudication'
          ? `${head}：QA 退回后处于 ready，待裁决。请阅读下方脱敏裁决正文与证据状态，决定返工/补证/重派；不要代替独立 QA 通过。\n${decisionSummary}\n${evidenceSummary}\n${matrixSummary}`
          : `${head}：在 ready 队列，无有效员工租约与在途派工。请按冻结验收矩阵派工或领取。\n${matrixSummary}\n${decisionSummary}\n${evidenceSummary}`;
    const item: Record<string, unknown> = {
      priority, priorityRank: WORK_PRIORITY_RANK[priority]!,
      taskId, title, project: project ?? null, executorRole, reviewerRole, state, version,
      claimable: false,
      lease: { active: false, expiresAt: typeof row.lease_expires_at === 'number' ? row.lease_expires_at : null },
      decisions: decisions.map((decision) => ({ ...decision })),
      evidence: {
        status: evidence.length ? 'available' : 'unknown',
        currentCount: currentEvidence.length, historicalCount: historicalEvidence.length,
        current: currentEvidence.slice(0, 10), historical: historicalEvidence.slice(0, 10),
      },
      acceptanceMatrix: matrixValue,
      ...(mergeStatus ? { mergeStatus } : {}),
      prompt,
    };
    candidates.push({ priority, taskId, item });
  }
  candidates.sort((a, b) => WORK_PRIORITY_RANK[a.priority]! - WORK_PRIORITY_RANK[b.priority]! ||
    (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  const queue = candidates.slice(0, WORK_QUEUE_LIMIT).map((candidate) => candidate.item);
  return {
    status: queue.length ? 'actionable' : 'idle',
    priorityOrder: ['merge_pending', 'verification_pending', 'qa_return_adjudication', 'ready_task'],
    next: queue[0] ?? null,
    queue,
    excluded: excluded.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)).slice(0, 20),
    unknowns: [...unknowns].sort(),
    scope,
    claim,
  };
}

/** Explicit dual identities use the role protocol, never legacy shared employee leases.
 * Non-collaboration utilities keep their original scenario and project grants.
 */
const DUAL_UTILITY_TOOLS = new Set(['repo_access','verify_auth_ticket','cloud_diagnose','device_verify','company_landscape']);
const DUAL_COORDINATOR_TOOLS = new Set(['coordination_seat','coordination_team','work_next','coordination_create','coordination_dispatch','coordination_task','coordination_progress']);
const DUAL_EXECUTOR_TOOLS = new Set(['work_next','task_submit','task_block','report_assets_prepare']);
const DUAL_COORDINATOR_INSTRUCTIONS = '协调者：新会话先用 coordination_seat(action=open,scope,projects,requestKey) 打开无租期席位，优先提供自己的 Antigravity/Codex/Claude Code 会话 ID（不可见则省略，由服务端分配）；保存 coordinatorId，遵循返回的 playbookMarkdown。项目经理先用 coordination_team discover/add 拉团、inspect 核对、recommend 提供可解释排序再派单；新任务 participantSessions 默认团队快照，显式 executorSessionId 必须属于本席及本任务；Session 仅老板可建，不能占用其他席位。其余协调工具和历史日报查询必须传同一 coordinatorId；只在实时获准场景及项目内派工，规范不是权限。压缩后或 playbook.hash 变化时用 get 重读全文。default 仅用于无席位字段的存量任务与日报。通过 work_next 查看老板任务及待回复报告，coordination_task / coordination_progress 查阅自己协调的任务、实时心跳及历史；daily_report 仅可回看本人席位的历史日报，不再按席写报告，coordination_create 创建项目内任务，coordination_dispatch 发单向指令（dispatch、supplement）或回复（accept、rework、next）；reply_owner 只回复老板最新留言，不处置执行报告。催办调用 coordination_dispatch(action=nudge,expectedVersion,requestKey)，通知失败不会撤回指令；dispatchable 仅表示可入队，不代表在线或已收到通知；pull_only 须主动拉取，Events 订阅须匹配项目和场景。仅老板可设渠道，查 lastWake 及最近工具活动。禁止转派其他公司 Agent 独立复验。必须明确回复每份执行报告后才能结案。全公司唯一日报由老板单独指定的执行者主笔根据日报专用事件编写，结案不催报。';
const DUAL_EXECUTOR_INSTRUCTIONS = '执行者：使用 work_next(claim=true) 原子认领下一份指令；统一入口在当前令牌与登记均授权的场景内拉取定向任务，显式 project 只查该项目，场景别名只查本场景。首次领单按返回的 playbook.markdown 执行；下次提交 knownPlaybookHash，未变则只回指纹，丢失全文可省略指纹重读。保留返回的 taskId、leaseId 和可选 executorSessionId；未传 executorSessionId 默认本人云常驻会话，已由老板绑定的 Paseo 才可显式选择。同账号多个会话需按各自 executorSessionId 领取、汇报进度，不混用租约。收到自动提醒仍以 work_next 为准，提醒本身不授予租约。工具活动只记录时间与工具名。单个明确匹配的有效租约由合法工具调用顺延至 2 小时；同 OAuth 下多个在途时使用带明确会话和租约的进度调用，work_next 可选 progressTaskId + leaseId + progressNote（最多 500 字）上报自然节点进度；按要求真实自测后调用 task_submit（reportMarkdown 测试报告、requestKey、可选 touchedModules），受阻时调用 task_block（reason、requestKey）。禁止自由聊天或访问他人的队列。只可在自己的有效租约内回执。协调者回复前报告仍待处理。图文报告：使用 report_assets_prepare 批量登记截图（最多 10 张、单张 2 MiB、任务累计 10 MiB），按返回 URL 与全部必需 headers 在 10 分钟内 PUT 直传 R2；正文以 asset://<assetId> 引用，task_submit 附 assetIds；勿把签名链接或凭据写入报告。';

function dualToolDefinitions(identity: DualActor['identity']) {
  const id = z.string().min(1).max(128);
  const coordinatorId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/).describe('本次协调席位 ID；default 仅兼容存量。');
  const workNext = { name:'work_next', description:'读取本人下一项工作；执行者 claim=true 原子认领，有效租约内合法工具调用自动续期；可用 progressTaskId + leaseId + progressNote 更新自然进度且不新增主事件，超时或吊销释放；无工作返回 idle。', input:identity==='executor' ? z.object({claim:z.boolean().optional(),knownPlaybookHash:z.string().regex(/^[a-f0-9]{16}$/).optional(),project:id.optional(),lane:id.optional(),executorSessionId:z.string().min(7).max(135).optional(),progressTaskId:id.optional(),leaseId:id.optional(),progressNote:z.string().min(1).max(500).optional()}).strict() : z.object({coordinatorId,claim:z.literal(false).optional(),project:id.optional()}).strict() };
  if (identity === 'coordinator') return [
    {name:'coordination_seat',description:'打开/恢复无租期席位并读取最新规范；list 找回，rebind 同主体交接，close 仅可关闭无未结案任务的席位。会话 ID 可用 UUID、thread_、session_ 等不透明标识；无 ID 时自动分配。',input:z.object({
      action:z.enum(['open','get','list','rebind','close']),coordinatorId:coordinatorId.optional(),fromCoordinatorId:coordinatorId.optional(),
      scope:z.enum(MCP_SCENARIO_SCOPES).optional(),projects:z.array(id).min(1).max(100).optional(),
      clientKind:z.enum(['antigravity','claude_code','codex','other']).optional(),label:z.string().max(100).optional(),
      requestKey:id.optional(),expectedRevision:z.number().int().positive().optional(),includeClosed:z.boolean().optional(),limit:z.number().int().min(1).max(100).optional(),cursor:z.string().max(500).optional(),
    }).strict()},
    {name:'coordination_team',description:'在本人活跃席位和实时场景/项目范围内发现或查看执行者名册、独占拉团或移出；只读已有会话，不新建、不启动；移出须无有效租约。history 跨席位分页查该会话在授权项目/场景内实际收到或被定向发送的公司指令；eventKey 单条全文，不读取私人对话。',input:z.object({
      action:z.enum(['discover','add','remove','inspect','recommend','history']),coordinatorId,executorSessionId:z.string().min(7).max(135).optional().describe('history：精确逻辑会话 ID；不是登录会话或主体 ID'),
      eventAction:z.enum(['dispatch','supplement','rework','next','accept','nudge']).optional(),eventKey:z.string().max(200).optional(),limit:z.number().int().min(1).max(100).optional(),cursor:z.string().max(320).optional(),sessionId:z.string().min(7).max(135).optional().describe('add/remove 必填；recommend 可选指定候选：discover 返回的 cloud:<identityKey> 或 paseo:<完整已登记 UUID>'),project:id.optional(),modules:z.array(z.string().max(100)).max(32).optional(),taskType:z.string().max(64).optional(),message:z.string().max(20000).optional(),
    }).strict()},
    workNext,
    { name:'coordination_create', description:'在本席位授权项目内创建协调任务（不进入旧员工队列），使用唯一 requestKey。', input:z.object({coordinatorId,project:id,title:z.string().min(3).max(200),message:z.string().min(1).max(20000),requestKey:id,parentTaskId:id.optional(),participantSessions:z.array(z.string().min(7).max(135)).max(100).optional()}).strict() },
    { name:'coordination_dispatch', description:'发布单向指令、回复老板最新留言（reply_owner）或回复同一任务报告（accept/rework/next）。dispatch/supplement/rework/next 提交后按预设渠道通知；nudge 仅提醒已分配执行者，不改业务版本或租约，40 秒内重复返回 cooldown。除 nudge 外 message 必填。', input:z.object({
      coordinatorId,taskId:id,action:z.enum(['dispatch','supplement','accept','rework','next','reply_owner','nudge']),message:z.string().min(1).max(20000).optional(),
      requestKey:id,expectedVersion:z.number().int().nonnegative(),executorSub:id.optional(),lane:id.optional(),reportId:id.optional(),executorSessionId:z.string().min(7).max(135).optional(),modules:z.array(z.string().max(100)).max(32).optional(),taskType:z.string().max(64).optional(),
    }).strict() },
    { name:'coordination_task', description:'查询本人协调任务的指令、阻塞、报告正文、回复及最近工具活动 lastActivityAt/lastActivityTool/recentActivity 与唤醒结果 lastWake。',input:z.object({coordinatorId,taskId:id,after:id.optional(),limit:z.number().int().min(1).max(100).optional()}).strict() },
    { name:'coordination_progress', description:'查询本人协调任务及待回复进度，含真实租约、自然节点心跳、lastActivityAt/lastActivityTool/recentActivity、lastWake 与当前报告ID；按授权项目/状态/ISO时间窗过滤，includeDone=true 可查历史已结案，limit 1..50 与 cursor 有界分页。返回本席位的规范版本与 hash。',input:z.object({coordinatorId,project:id.optional(),includeDone:z.boolean().optional(),states:z.array(z.enum(['open','queued','claimed','blocked','awaiting_reply','done'])).min(1).max(6).optional(),since:z.string().max(40).optional(),until:z.string().max(40).optional(),limit:z.number().int().min(1).max(50).optional(),cursor:z.string().max(500).optional()}).strict() },
  ];
  return [
    workNext,
    { name:'report_assets_prepare', description:'持本人有效租约批量申请截图直传。按返回 headers 原样 PUT，签名有效 10 分钟；报告只引用 asset://<assetId>，禁止持久化签名链接。',input:z.object({
      taskId:id,leaseId:id,requestKey:id,files:z.array(z.object({
        filename:z.string().min(1).max(255),contentType:z.enum(['image/png','image/webp','image/jpeg']),
        sizeBytes:z.number().int().min(1).max(2*1024*1024),sha256:z.string().regex(/^[0-9a-f]{64}$/),
      }).strict()).min(1).max(10),
    }).strict() },
    { name:'task_submit', description:'持本人有效租约交真实测试报告（Markdown）；协调者回复前不结案。',input:z.object({
      taskId:id,leaseId:id,requestKey:id,reportMarkdown:z.string().min(1).max(60000),
      touchedModules:z.array(z.string().max(100)).max(32).optional(),assetIds:z.array(id).max(10).optional(),localHint:z.object({hostId:id,path:z.string().min(1).max(1024)}).strict().optional(),assetHints:z.array(z.object({assetId:id,localHint:z.object({hostId:id,path:z.string().min(1).max(1024)}).strict()}).strict()).max(10).optional(),
    }).strict() },
    { name:'task_block', description:'持本人有效租约上报具体阻塞，等待协调者补充指令。',input:z.object({
      taskId:id,leaseId:id,requestKey:id,reason:z.string().min(1).max(8000),
    }).strict() },
  ];
}

const executorPermissionKey=z.string().min(1).max(128);
const executorManageInput=z.object({
  action:z.enum(['inspect','onboard','update']),identityKey:executorPermissionKey.optional(),sub:executorPermissionKey.optional(),
  requestKey:executorPermissionKey.optional(),expectedRevision:z.number().int().nonnegative().optional(),
  identity:z.enum(['executor','coordinator']).optional(),scope:z.enum(MCP_SCENARIO_SCOPES).optional(),
  defaultScope:z.enum(MCP_SCENARIO_SCOPES).optional(),allowedScopes:z.array(z.enum(MCP_SCENARIO_SCOPES)).max(3).optional(),
  projects:z.array(executorPermissionKey).max(100).optional(),codeProjects:z.array(executorPermissionKey).max(100).optional(),
  roles:z.array(executorPermissionKey).max(100).optional(),coordinatorSub:executorPermissionKey.nullable().optional(),
  lanes:z.array(executorPermissionKey).max(100).optional(),label:z.string().max(80).optional(),issueLogin:z.boolean().optional()
}).strict();

function buildServer(ctx: ToolContext, access: McpAccess,modern=false,profile:EventProfile='draft'): McpServer {
  const Server=modern?ModernMcpServer:McpServer;
  const server = new Server(
    { name: 'sck-company', version: '1.0.0' },
    {
      capabilities: { tools: { listChanged: false } },
      ...(modern?{logger:{}}:{}),
      ...(modern&&ctx.dualActor?.identity==='executor'&&ctx.deps.eventsHost?{extensions:[modernEventsExtension(ctx.db,ctx.dualActor,ctx.deps.eventsHost,profile)]}:{}),
      instructions: ctx.dualActor ? (ctx.dualActor.identity === 'coordinator' ? DUAL_COORDINATOR_INSTRUCTIONS : DUAL_EXECUTOR_INSTRUCTIONS+(ctx.dailyReporter?' 独立主笔：收到 daily_report.due 时不执行 work_next、不领编码任务。将事件 idempotencyKey 原样传给 daily_report collect→publish；另传唯一提交 requestKey、expectedVersion、原样 stats/taskIds。按项目分节，验收与待回复、取消分列，时间写 ISO UTC。无活动不出报。':'')) : '读用 task_current / task_context / company_landscape / company_job；交卷用 task_submit（执行阶段）、task_review（复核阶段）、task_block（受阻）；只读运维用 company_ops。需要任务的工具要求任务派给你（员工 provider 在你主体的 providers 内）且租约未过期。',
    },
  ) as unknown as McpServer;

  // #2355 领域工具；正式身份签发与范围授权由 #2357 的公司工具配置。
  // 不复用老板会话，不扩充普通员工的 owner-api 权限。
  // 单 MCP 实现按本次 scope/路径动态裁剪：只注册允许的工具；直接调用未注册工具由 SDK 拒绝，
  // guard 里再做一次允许集合校验（双保险，不只隐藏列表）。
  const register = (name: string, config: unknown, handler: unknown): void => {
    if (ctx.dualActor && !DUAL_UTILITY_TOOLS.has(name)) return;
    if (!mcpAccessAllows(access, name)) return;
    server.registerTool(name, config as never, handler as never);
  };
  if (ctx.dualActor) {
    const actor = ctx.dualActor;
    const allowed = actor.identity === 'coordinator' ? DUAL_COORDINATOR_TOOLS : DUAL_EXECUTOR_TOOLS;
    for (const tool of dualToolDefinitions(actor.identity)) {
      if (!allowed.has(tool.name)) continue;
      server.registerTool(tool.name, { description:tool.description,inputSchema:tool.input } as never,
        (async (args:Record<string,unknown>) => {
          try {
            if (!allowed.has(tool.name)) throw forbidden('身份不允许该工具');
            // Domain transaction records immutable successful events; do not duplicate report bodies
            // or unvalidated/unowned request contents into generic ops audit.
            if(tool.name==='coordination_team')return toolSuccess(await coordinationTeam(ctx.db,actor,args));
            if(tool.name==='coordination_seat')return toolSuccess(await coordinationSeat(ctx.db,actor,args));
            return toolSuccess(await dualCall(ctx.db,actor,tool.name,args,ctx.deps.reportStore,ctx.deps.executorWake,ctx.deps.eventsHost));
          } catch (error) { return toolError(error); }
        }) as never);
    }
  }
  if(ctx.dualActor&&(ctx.dualActor.identity==='coordinator'||ctx.dailyReporter)){
    const actor=ctx.dualActor, historical=actor.identity==='coordinator';
    server.registerTool('daily_report',{description:historical
      ? '只读回看本人席位历史日报 (list/get)；不再按席位或项目生成碎片日报。'
      : '独立主笔专用。收到 daily_report.due 后带 idempotencyKey 采集固定窗口真实全公司事实并按项目分节归档。publish 另需 requestKey/expectedVersion 及原样 stats/taskIds。仅归档文字，不操作任务。',inputSchema:historical?dailyReportInput.pick({coordinatorId:true,action:true,dateFrom:true,dateTo:true,project:true,keyword:true,reportId:true,version:true,after:true,limit:true}).extend({coordinatorId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/),action:z.enum(['list','get'])}):dailyReportInput
    } as never,(async(args:Record<string,unknown>)=>{
      try{
        if(historical){
          if(args.action!=='list'&&args.action!=='get')throw forbidden('协调者仅可回看本人席位历史日报');
          const seat=await resolveDualSeat(ctx.db,actor,{coordinatorId:args.coordinatorId});
          return toolSuccess(await dailyReport(ctx.db,{...actor,coordinatorId:seat.coordinatorId,scope:seat.scope,projects:seat.projects},args));
        }
        return toolSuccess(await dailyReport(ctx.db,actor,args));
      }catch(error){return toolError(error);}
    }) as never);
  }
  if(ctx.dualActor?.identity==='coordinator'&&ctx.executorManager){
    const actor=ctx.dualActor;
    server.registerTool('executor_manage',{description:'仅在老板明确委派上限内查看、开通或更新归属自己的执行者。inspect 可看脱敏 wakeChannel，不能设置或清除唤醒渠道。inspect 后以 requestKey / expectedRevision 更新；禁止修改协调者、老板、自己及他人执行者。登录链接仅本次回执，勿写入报告或日志。',
      inputSchema:executorManageInput
      } as never,(async(args:Record<string,unknown>)=>{
      try{return toolSuccess(await mcpExecutorManage(ctx.db,args,ctx.deps.cfg.admin&&{...ctx.deps.cfg.admin,fetch:ctx.deps.fetch,ownerSubjects:ctx.deps.cfg.ownerSubjects},
        {kind:'coordinator',sub:actor.sub,sessionId:actor.sessionId,scope:actor.scope}));}
      catch(error){return toolError(error);}
    }) as never);
  }
  const coordinationKey = z.string().min(1).max(128);
  const coordinationTools = [
    { name: 'coordination_progress', input: z.object({}).strict(), description: '读取授权范围内事实进度；活动、自报、独立验收分开，无记录为未知。' },
    { name: 'coordination_seat', input: z.object({ seat: coordinationKey }).strict(), description: '读取当前协调会话和可复用交接，换会话前先读修订号。' },
    { name: 'coordination_takeover', input: z.object({ seat: coordinationKey, session: coordinationKey,
      expectedRevision: z.number().int().nonnegative(), handoff: z.string().min(1).max(8000), requestKey: coordinationKey }).strict(),
      description: 'CAS 登记或交接协调席；不改员工租约，不中断在途执行。' },
    { name: 'coordination_unblock', input: z.object({ taskId: coordinationKey, seat: coordinationKey, session: coordinationKey,
      seatRevision: z.number().int().nonnegative(), expectedVersion: z.number().int().nonnegative(), reason: z.enum(UNBLOCK_REASONS).default('unknown'),
      explanation: z.string().min(1).max(4000), supplement: z.string().min(1).max(8000),
      references: z.array(z.string().min(1).max(500)).max(20).default([]), verification: coordinationKey.optional(), requestKey: coordinationKey }).strict(),
      description: '授权内原子恢复真实阻塞并留痕；不代生产批准、高影响操作或独立 QA。无已核验模型依据时分类为 unknown。' },
    { name: 'coordination_resolutions', input: z.object({ taskId: coordinationKey }).strict(), description: '只读实际成功解阻记录（含已完工任务），不生成模型推断的复盘。' },
    { name: 'coordination_create', input: z.object({ project: coordinationKey, title: z.string().min(3).max(200),
      context: z.string().min(1).max(20000), executorRole: coordinationKey, reviewerRole: coordinationKey,
      requirement: z.string().min(1).max(20000).optional(), acceptanceText: z.string().min(1).max(20000).optional(),
      tag: coordinationKey.optional(), experimentTag: coordinationKey.optional(), baselineTaskId: coordinationKey.optional(), code: z.boolean().optional(),
      /** Optional Magpie route pin; only allowlisted low-cost routes (currently auto/deepseek-v4.1-flash). Omit = legacy group/sck-* behavior. */
      model: z.enum(['auto/deepseek-v4.1-flash']).optional(),
      requestKey: coordinationKey }).strict(),
      description: '在授权项目内建普通工单。默认只读；code=true 仅在老板显式授权的 codeProjects 项目内可建工程写权工单，须独立 QA、改动范围与自测标准。可选 model 仅允许已放行低价路由（auto/deepseek-v4.1-flash），按任务透传工程/独立 QA，失败不回退默认组。不建发布/部署或老板复核工单。' },
    { name: 'coordination_dispatch', input: z.object({ taskId: coordinationKey, expectedVersion: z.number().int().nonnegative(),
      reason: z.string().min(2).max(2000), requestKey: coordinationKey }).strict(),
      description: '对授权内、ready、无有效员工租约的工单派工：版本相符才推进版本并留痕，不碰员工租约。' },
    { name: 'coordination_return', input: z.object({ taskId: coordinationKey, expectedVersion: z.number().int().nonnegative(),
      mode: z.enum(['rework', 'supplement']).default('rework'), reason: z.string().min(2).max(4000),
      references: z.array(z.string().min(1).max(500)).max(20).default([]),
      acIds: z.array(z.string().min(1).max(80)).max(20).default([]), requestKey: coordinationKey }).strict(),
      description: '对授权内 review 工单作非审批性质的返工/补证裁决：写回因与引用并退回 ready；不通过验收、不代老板放行。' },
    { name: 'coordination_task', input: z.object({ taskId: coordinationKey }).strict(),
      description: '只读授权范围内一张工单的进度、报告、不可变交卷证据（acceptance_evidence）、解阻记录，以及真实 return/accept/owner_approve 审计的有界脱敏裁决摘要（decisions，含 actor/action/at/version/来源；协调席返工不记为独立 QA，历史裁决不替代当前状态）。' },
  ] as const;
  for (const tool of coordinationTools) {
    register(tool.name, { description: tool.description,
      inputSchema: tool.input,
    }, guard<Record<string, unknown>>(ctx, `mcp.${tool.name}`, async args => {
      await principalOf(ctx, true);
      const desk = new CoordinationDesk(ctx.db, ctx.token.sub);
      let value: unknown;
      if (tool.name === 'coordination_progress') value = await desk.snapshot();
      else if (tool.name === 'coordination_seat') value = await desk.seat(String(args.seat ?? ''));
      else if (tool.name === 'coordination_takeover') value = await desk.takeover(args);
      else if (tool.name === 'coordination_resolutions') value = { resolutions: await desk.resolutions(String(args.taskId ?? '')) };
      else if (tool.name === 'coordination_create') value = await desk.create(args);
      else if (tool.name === 'coordination_dispatch') value = await desk.dispatch(args);
      else if (tool.name === 'coordination_return') value = await desk.rework(args);
      else if (tool.name === 'coordination_task') value = await desk.detail(String(args.taskId ?? ''));
      else {
        value = await desk.unblock(args);
        const taskId = String(args.taskId).replace(/^task:/, '');
        // 解阻已落库并留痕；草稿重算失败只记日志，下一次派工仍按审计事实组装补充。
        await new OutboundMessageStore(ctx.db).refreshDrafts(taskId).catch(error => console.warn(`draft refresh failed for ${taskId}: ${(error as Error).message}`));
      }
      return { actor: ctx.token.sub,
        ...(typeof args.taskId === 'string' ? { task: args.taskId.replace(/^task:/, '') } : {}), value };
    }));
  }

  register(
    'company_landscape',
    {
      title: '公司服务全景',
      description: '仓库、服务、主机、部署与回滚登记表，以及最近一次实机核对（host 过滤只看该主机）。',
      inputSchema: z.object({ host: z.string().optional(), repo: z.string().optional() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.company_landscape', async (args) => {
      const candidate = await workPrincipalOf(ctx);
      if (candidate.cloudAgent) {
        const grant = await workGrantOf(ctx);
        if (!grant) throw forbidden('主体缺少有效的项目/岗位授权');
        const landscape = optionalDeploymentLandscape();
        if (!landscape) throw new CompanyError('not_configured','项目服务登记不可用');
        const repos = landscape.repos.filter(repo => repo.project !== undefined && grant.projects.includes(repo.project) &&
          (args.repo === undefined || args.repo === repo.id));
        const allowedRepos = new Set(repos.map(repo=>repo.id));
        const services = landscape.services.filter(service=>allowedRepos.has(service.repo) &&
          (args.host === undefined || args.host === service.host));
        const approvedProjects=args.repo===undefined?grant.projects:[...new Set(repos.flatMap(r=>r.project?[r.project]:[]))];
        const hostAssetIds=typeof args.host==='string'?computeAssetIdsForLandscapeHost(args.host):undefined;
        const assets=ctx.dualActor?(await listComputeAssets(ctx.db,approvedProjects,ctx.dualActor.scope)).filter(a=>!hostAssetIds||hostAssetIds.includes(a.assetId)):undefined;
        // No shared host inventory, observations, localPath, deployment commands or unrelated project names.
        return {actor:`mcp:${ctx.token.sub}`,value:{scope:{projects:grant.projects},landscape:{
          version:landscape.version,updatedAt:landscape.updatedAt,
          repos:repos.map(repo=>({id:repo.id,github:repo.github,project:repo.project,status:repo.status})),
          services:services.map(service=>({id:service.id,repo:service.repo,kind:service.kind,status:service.status,verified:service.verified})),
          ...(assets?{assets}:{}),
        },observations:[]}};
      }
      if (candidate.providers.includes('company-coordinator')) throw forbidden('该身份只能使用已授权的协调工具');
      if (candidate.providers.includes(DOT_PROVIDER)) throw forbidden('此工具不在一期范围');
      const value = await runOwnerApi(ctx.db, 'landscape.get', args, 'mcp');
      return { actor: `mcp:${ctx.token.sub}`, value };
    }),
  );

  register(
    'task_current',
    {
      title: '当前在租任务',
      description: '列出当前租约持有者实例 provider 属于你主体 providers 且租约未过期的任务（最多 20 条）。',
      inputSchema: z.object({}),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.task_current', async () => {
      const principal = await principalOf(ctx);
      // Apply the provider boundary before LIMIT: unrelated tenants must neither crowd out
      // eligible work nor have their task titles loaded into this request.
      const dot = principal.providers.includes(DOT_PROVIDER);
      if (dot && !await dotEnabled(ctx.db)) return { actor: 'mcp:' + ctx.token.sub, value: {tasks: []} };
      const [employees] = await ctx.db.query<[Array<{ id: unknown; provider?: unknown }>]>(
        'SELECT id, provider FROM employee WHERE provider IN $providers' +
          (principal.providers.includes(DOT_PROVIDER) ? ' AND def = $def' : '') + ';',
        { providers: principal.providers, def: new RecordId('employee_def', DOT_DEF) });
      const providers = new Map<string, string>();
      for (const row of employees ?? []) {
        const id = keyOfRecord(row.id) ?? keyOfRecord(row);
        if (id && typeof row.provider === 'string') providers.set(id, row.provider);
      }
      const [tasks] = await ctx.db.query<[TaskRow[]]>(
        'SELECT id, title, state, project, current_employee, lease_expires_at, type, delivery_id, fence, dot_offer FROM task WHERE current_employee IN $holders AND lease_expires_at > $now' +
          (dot ? " AND state = 'doing' AND type = 'ops-origin-backup-summary' AND project = $project AND dot_offer.expires_at > $now AND dot_offer.delivery = delivery_id AND dot_offer.fence = fence" : '') +
          ' ORDER BY lease_expires_at ASC LIMIT 20;',
        { project: new RecordId('project','surreal_ck'), holders: [...providers.keys()], now: ctx.nowSeconds });
      const value = {
        tasks: (tasks ?? [])
          .filter((task) => {
            const provider = providers.get(String(task.current_employee));
            return provider !== undefined && principal.providers.includes(provider) && (!dot || !!dotOffer(task, ctx.nowSeconds));
          })
          .slice(0, 20)
          .map((task) => ({
            taskId: keyOfRecord(task.id) ?? String(task.id ?? ''),
            ...(dot ? {offer: dotOffer(task, ctx.nowSeconds)} : {title: task.title}),
            state: task.state,
            project: keyOfRecord(task.project),
            leaseExpiresAt: task.lease_expires_at,
          })),
      };
      return { actor: `mcp:${ctx.token.sub}`, value };
    }),
  );

  register('task_accept', {
    title: '接受本轮派单', description: 'Dot 专用；仅接受当前轮次，返回该轮工作句柄。',
    inputSchema: z.object({taskId: z.string(), offer: z.string().uuid()}),
  }, guard<Record<string,unknown>>(ctx, 'mcp.task_accept', async args => {
    const principal = await principalOf(ctx);
    if (!principal.providers.includes(DOT_PROVIDER)) throw forbidden('此工具不对本身份开放');
    const taskId = taskKeyOf(args.taskId);
    const {task, employee} = await bindTask(ctx.db, principal, taskId, ctx.nowSeconds);
    const policy = await decide(ctx.db, {actorKind:'agent', actor:employee, task:taskId, command:'mcp_tool.task_accept',now:ctx.nowSeconds});
    if (!policy.allow) throw forbidden('本轮接单未获准');
    const roundHandle = await acceptOffer(ctx.db, task, taskId, principal.sub, args.offer, ctx.nowSeconds);
    return {actor:employee, task:taskId, value:{accepted:true,roundHandle}};
  }));
  register(
    'task_context',
    {
      title: '任务上下文',
      description: '任务投影：需求、验收、分支、项目档案（不含本机路径与密钥）、最近一次退回与提交证据。需任务绑定。',
      inputSchema: z.object({ roundHandle: z.string().uuid().optional(), taskId: z.string() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.task_context', async (args) => {
      const principal = await principalOf(ctx);
      const taskId = taskKeyOf(args.taskId);
      const {task, employee} = await boundAndDecided(ctx, principal, taskId, 'mcp_tool.task_context',args.roundHandle);
      if (principal.providers.includes(DOT_PROVIDER)) return {actor:employee,task:taskId,value:{taskId,project:'surreal_ck',tool:DOT_TOOL,environment:'production',state:'doing'}};
      return { actor: employee, task: taskId, value: await taskContextValue(ctx, task, taskId) };
    }),
  );

  register(
    'company_ops',
    {
      title: '公司运维命令',
      description: `把白名单内的受控运维命令排队为执行端作业（${MCP_OPS_ALLOW.join('、')}）。需任务绑定。`,
      inputSchema: z.object({ roundHandle: z.string().uuid().optional(), taskId: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.company_ops', async (args) => {
      const principal = await principalOf(ctx);
      const taskId = taskKeyOf(args.taskId);
      const tool = typeof args.tool === 'string' ? args.tool : '';
      if (!(MCP_OPS_ALLOW as readonly string[]).includes(tool)) throw forbidden('该工具不在公司 MCP 白名单内');
      const { task, employee } = await boundAndDecided(ctx, principal, taskId, tool,args.roundHandle);
      const facts = leaseFacts(task);
      if (!facts) throw new McpToolRefusal('forbidden', '任务租约信息不完整', employee, taskId);
      // 服务端次数预算：入队前扣次（条件 UPDATE 防并发），达上限不入队。
      const input = isRecord(args.args) ? args.args : {};
      const dot = principal.providers.includes(DOT_PROVIDER);
      let jobId: string;
      if (dot) {
        const counts=opsCountsOf(task,facts.delivery);
        jobId=await queueDotJob(ctx.db,task,taskId,principal.sub,args.roundHandle,ctx.nowSeconds,input,opsBudgetOf(task,tool),counts[tool]??0,counts);
      } else {
        await spendOpsBudget(ctx, task, taskId, employee, facts.delivery, tool);
        jobId = await enqueueJob(ctx.db, {command:tool,input,actorKind:'agent',actor:employee,task:taskId},ctx.deps.now?.());
      }
      const outcome = await waitForJob(ctx.db, jobId, ctx.deps.waitMs);
      if (dot) {
        const fresh=await bindTask(ctx.db,principal,taskId,Math.floor((ctx.deps.now?.() ?? new Date()).getTime()/1000));
        checkRound(fresh.task,principal.sub,args.roundHandle,Math.floor((ctx.deps.now?.() ?? new Date()).getTime()/1000));
      }
      if (outcome.state === 'error') {
        const failure = jobFailure(outcome);
        throw new McpToolRefusal(failure.code, failure.message, employee, taskId, failure.details);
      }
      return { actor: employee, task: taskId, value: outcome.state === 'pending' ? { pending: true, jobId } : outcome.result };
    }),
  );

  register(
    'company_job',
    {
      title: '执行端作业详情',
      description: '查本身份（作业 actor 的 provider 在你主体 providers 内）发起的执行端作业。',
      inputSchema: z.object({ jobId: z.string(), taskId:z.string().optional(), roundHandle:z.string().uuid().optional() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.company_job', async (args) => {
      const principal = await principalOf(ctx);
      const dot=principal.providers.includes(DOT_PROVIDER);
      if (dot) {
        const taskId=taskKeyOf(args.taskId);
        const {task}=await boundAndDecided(ctx,principal,taskId,DOT_TOOL,args.roundHandle);
        if (!isRecord(task.dot_accept) || !Array.isArray(task.dot_accept.jobs) || !task.dot_accept.jobs.includes(args.jobId))
          throw forbidden('仅允许本轮的备份回执作业');
      }
      const jobId = typeof args.jobId === 'string' ? args.jobId : '';
      if (!jobId || jobId.length > 200) throw invalid('jobId invalid');
      const job: JobRecord | undefined = await readJob(ctx.db, jobId);
      if (!job) throw forbidden('查不到该作业');
      if (dot && (job.command!==DOT_TOOL || keyOfRecord((job as unknown as Record<string,unknown>).task)!==taskKeyOf(args.taskId))) throw forbidden('没有本轮已授权的任务');
      const holder = typeof job.actor === 'string' ? job.actor : '';
      let allowed = false;
      if (job.actor_kind === 'agent' && holder) {
        const employee = await ctx.db.select<{ provider?: unknown }>(new RecordId('employee', holder));
        const provider = typeof employee?.provider === 'string' ? employee.provider : '';
        allowed = principal.providers.includes(provider);
      }
      if (!allowed) throw forbidden('只能查看本身份任务员工发起的作业');
      const row = job as unknown as Record<string, unknown>;
      const value: Record<string, unknown> = { id: job.id, state: job.state, command: job.command };
      if (row.task !== undefined) value.task = String(row.task);
      if (job.result !== undefined) value.result = job.result;
      if (job.error !== undefined) {
        const text = typeof job.error === 'string' ? job.error : JSON.stringify(job.error);
        value.error = clip(redactText(text), 500);
      }
      if (job.created_at !== undefined) value.created_at = job.created_at;
      if (job.finished_at !== undefined) value.finished_at = job.finished_at;
      return { actor: holder || `mcp:${ctx.token.sub}`, task: undefined, value };
    }),
  );

  register(
    'task_submit',
    {
      title: '任务交卷（执行阶段）',
      description: '执行阶段（state=doing）交卷：把结构化结论写到任务上，由持租约的执行端按原收尾流程推进。需任务绑定。summary 20..8000 字符。可选 reportUrl/reportSha 必须成对，指向该项目已批准私有报告仓里的不可变 /blob/<40位commit>/reports/<project>/<YYYY-MM>/<taskId>/report.md；省略两者即旧式交卷。' + REPORT_DOCUMENT_GUIDANCE,
      inputSchema: z.object({ roundHandle: z.string().uuid().optional(), taskId: z.string(), summary: z.string(), pr: z.string().optional(), sha: z.string().optional(),
        reportUrl: z.string().optional(), reportSha: z.string().optional() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.task_submit', async (args) => {
      const principal = await principalOf(ctx);
      const taskId = taskKeyOf(args.taskId);
      const summary = outcomeText(args.summary, 20, 8000, 'summary');
      if (principal.providers.includes(DOT_PROVIDER) && (args.pr !== undefined || args.sha !== undefined)) throw forbidden('Dot 只交只读摘要');
      const pr = args.pr === undefined ? undefined : (() => {
        const value = String(args.pr);
        if (!MCP_PR_RE.test(value)) throw invalid('pr 必须是 GitHub PR 链接（https://github.com/<owner>/<repo>/pull/<n>）');
        return value;
      })();
      const sha = args.sha === undefined ? undefined : (() => {
        const value = String(args.sha).toLowerCase();
        if (!MCP_SHA_RE.test(value)) throw invalid('sha 必须是 7..40 位十六进制');
        return value;
      })();
      const { task, employee } = await boundAndDecided(ctx, principal, taskId, 'mcp_tool.task_submit',args.roundHandle);
      if (task.state !== 'doing') throw new McpToolRefusal('invalid', '复核阶段请用 task_review', employee, taskId);
      // 报告引用在这里解析并收紧一次（不是简单透传）：项目/任务/月份取自服务端事实，
      // 仓只认既有 github.repo_map 的按项目精确映射；没有已批准仓时明确 not_configured（不猜仓名）。
      const project = keyOfRecord(task.project);
      let report: { url: string; sha: string } | undefined;
      if (project) {
        const resolved = await resolveReportReference(ctx.db, { reportUrl: args.reportUrl, reportSha: args.reportSha },
          { project, taskId });
        report = resolved.provided ? { url: resolved.value.url, sha: resolved.value.sha } : undefined;
      } else if (args.reportUrl !== undefined || args.reportSha !== undefined) {
        throw new McpToolRefusal('invalid', '任务没有稳定项目归属，无法接受报告引用', employee, taskId);
      }
      await recordMcpOutcome(ctx, task, taskId, employee, { kind: 'submit', text: summary, pr, sha, report });
      return { actor: employee, task: taskId, value: { recorded: true, kind: 'submit',
        ...(report ? { report } : {}) } };
    }),
  );

  register(
    'task_review',
    {
      title: '任务复核结论（复核阶段）',
      description: '复核阶段（state=review）提交复核结论：verdict pass/return + findings（20..8000 字符）。需任务绑定。',
      inputSchema: z.object({ roundHandle: z.string().uuid().optional(), taskId: z.string(), verdict: z.enum(['pass', 'return']), findings: z.string() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.task_review', async (args) => {
      const principal = await principalOf(ctx);
      const taskId = taskKeyOf(args.taskId);
      const verdict = args.verdict;
      if (verdict !== 'pass' && verdict !== 'return') throw invalid('verdict 必须是 pass 或 return');
      const findings = outcomeText(args.findings, 20, 8000, 'findings');
      const { task, employee } = await boundAndDecided(ctx, principal, taskId, 'mcp_tool.task_review');
      if (task.state !== 'review') throw new McpToolRefusal('invalid', '执行阶段请用 task_submit', employee, taskId);
      await recordMcpOutcome(ctx, task, taskId, employee, { kind: 'review', text: findings, verdict });
      return { actor: employee, task: taskId, value: { recorded: true, kind: 'review' } };
    }),
  );

  register(
    'task_block',
    {
      title: '任务受阻（执行/复核阶段）',
      description: '执行或复核阶段声明受阻：reason 20..4000 字符，执行端按受阻收尾。需任务绑定。',
      inputSchema: z.object({ roundHandle: z.string().uuid().optional(), taskId: z.string(), reason: z.string() }),
    },
    guard<Record<string, unknown>>(ctx, 'mcp.task_block', async (args) => {
      const principal = await principalOf(ctx);
      const taskId = taskKeyOf(args.taskId);
      const reason = outcomeText(args.reason, 20, 4000, 'reason');
      const { task, employee } = await boundAndDecided(ctx, principal, taskId, 'mcp_tool.task_block',args.roundHandle);
      if (task.state !== 'doing' && task.state !== 'review') {
        throw new McpToolRefusal('invalid', '只有执行中或复核中的任务可以声明受阻', employee, taskId);
      }
      await recordMcpOutcome(ctx, task, taskId, employee, { kind: 'block', text: reason });
      return { actor: employee, task: taskId, value: { recorded: true, kind: 'block' } };
    }),
  );

  register('repo_access', {
    title: '项目限定 GitHub 仓库短期访问',
    description: '在当前主体已授权项目且具备显式 codeProjects 写权时，经老板配置的 GitHub App 向已批准的确切仓库签发短期安装凭据（contents/pull_requests/actions/checks/workflows:write + metadata:read）。仓库来自 landscape 绑定与 github.repo_map 追加白名单，禁止通配/组织级/调用者自报扩大。返回供应商实际 expires_at（通常约 1 小时）；两小时作业窗口请再次调用本工具重新签发。token 仅本次回执可见，不得写入报告/审计/日志。',
    inputSchema: z.object({
      project: z.string().min(1).max(41),
      repositories: z.array(z.string().min(3).max(200)).min(1).max(100).optional(),
    }).strict(),
  }, guard<Record<string, unknown>>(ctx, 'mcp.repo_access', async (args) => {
    const principal = await workPrincipalOf(ctx);
    const grant = await workGrantOf(ctx);
    if (!grant) throw forbidden('主体缺少有效的项目/岗位授权');
    const value = await issueRepoAccess(ctx.db, args, {
      subject: ctx.token.sub,
      enabled: principal.enabled && grant.enabled,
      projects: grant.projects,
      codeProjects: grant.codeProjects ?? [],
    }, { client: ctx.deps.githubApp, now: ctx.nowSeconds * 1000 });
    return { actor: `mcp:${ctx.token.sub}`, value };
  }));

  register('verify_auth_ticket', {
    title: '隔离合成账号登录验证票据',
    description: '在当前主体已授权项目内，按服务端配置的 MCP_SYNTH_ 隔离合成账号经既有 ops_account_ensure/ops_login 签发短效登录验证票据。不要求员工任务租约；禁止调用方自报邮箱/密码/用户名/真实客户或老板身份。ticket 仅本次回执可见，不得写入报告/审计/日志/聊天。缺合成账号配置或签发能力时明确 not_configured。',
    inputSchema: z.object({
      project: z.string().min(1).max(41),
      env: z.string().min(1).max(41).optional(),
    }).strict(),
  }, guard<Record<string, unknown>>(ctx, 'mcp.verify_auth_ticket', async (args) => {
    const principal = await workPrincipalOf(ctx);
    const grant = await workGrantOf(ctx);
    if (!grant) throw forbidden('主体缺少有效的项目/岗位授权');
    const value = await issueVerifyAuthTicket(ctx.db, args, {
      ...(ctx.token.authRevision?{authRevision:ctx.token.authRevision}:{}),
      subject: ctx.token.sub,
      enabled: principal.enabled && grant.enabled,
      projects: grant.projects,
      roles: grant.roles,
    }, { runner: ctx.deps.verifyAuthTicket });
    return { actor: `mcp:${ctx.token.sub}`, value };
  }));

  register('cloud_diagnose', {
    title:'项目内受控云诊断',
    description: `在当前主体已授权项目内执行固定只读诊断动作（${CLOUD_DIAGNOSE_ACTION_NAMES.join(' | ')}），由服务端项目绑定解析目标。禁止密钥转储。${ctx.dualActor?' assets 列出已批准资产及诊断源（project可省略），绑定 release 可返回版本、完整 SHA 与 updateState；exec 需要 project/asset/command，可用 timeoutSec 1..120。日志、目录、仓库仅接受明确登记源，纯文本管道在安全投影上执行；仅 company.self_upgrade/product.ops 可请求明确登记的非核心服务受控重启。禁止任意解释器、外传、读取秘密及提权；缺执行隔离或系统权限即拒绝。':''}`,
    inputSchema:ctx.dualActor?cloudDiagnoseInput:legacyCloudDiagnoseInput,
  }, guard<Record<string, unknown>>(ctx, 'mcp.cloud_diagnose', async (args) => {
    const principal = await workPrincipalOf(ctx);
    const grant = await workGrantOf(ctx);
    if (!grant) throw forbidden('主体缺少有效的项目/岗位授权');
    if(isCloudAssetAttempt(args)){
      const a=ctx.dualActor;
      if(!a||ctx.access.mode!=='scenario'||ctx.access.scenarioScopes.length!==1||!await mcpAgentSessionAllowed(ctx.db,a.sub,a.sessionId,a.authRevision??0))
        throw forbidden('asset_session_denied');
      let assetDeadline:number|undefined;
      const value=await runCloudAssetAction(args,{subject:a.sub,...(a.authRevision?{authRevision:a.authRevision}:{}),enabled:principal.enabled&&grant.enabled,
        projects:grant.projects,roles:grant.roles,sessionId:a.sessionId,tenantId:ctx.deps.cfg.idp.tenantId,
        scope:a.scope,tokenExpiresAt:ctx.token.exp*1000},{db:ctx.db,exec:ctx.deps.cloudAssetExec,
        now:()=>(ctx.deps.now?.()??new Date()).getTime(),onDeadline:deadline=>{assetDeadline=deadline;},
        beforeExec:entry=>auditCloudAsset(ctx,args,'ok','authorized',entry)});
      const livePrincipal=await workPrincipalOf(ctx),liveGrant=await workGrantOf(ctx);
      if(!livePrincipal.cloudAgent||livePrincipal.cloudAgent.identity!==a.identity||
        livePrincipal.cloudAgent.tenantId!==ctx.deps.cfg.idp.tenantId||
        !cloudAgentScopes(livePrincipal.cloudAgent).allowedScopes.includes(a.scope)||!liveGrant||
        !grant.roles.some(role=>liveGrant.roles.includes(role))||
        (typeof args.project==='string'?!liveGrant.projects.includes(args.project):!grant.projects.every(p=>liveGrant.projects.includes(p)))||
        !await mcpAgentSessionAllowed(ctx.db,a.sub,a.sessionId,a.authRevision??0)||
        Math.min(ctx.token.exp*1000,assetDeadline??Infinity)<=(ctx.deps.now?.()??new Date()).getTime())
        throw forbidden('asset_authorization_changed');
      return {actor:`mcp:${ctx.token.sub}`,value};
    }
    if (args.action === OAUTH_INCIDENT_ACTION) {
      if (Object.keys(args).some(k => k !== 'project' && k !== 'action') ||
          ctx.access.mode !== 'scenario' || ctx.access.scenarioScopes.length !== 1 ||
          ctx.access.scenarioScopes[0] !== 'product.ops' || ctx.dualActor?.scope !== 'product.ops' ||
          !principal.enabled || !grant.enabled || !grant.projects.includes('sck_company') ||
          args.project !== 'sck_company') throw forbidden('OAuth incident requires its owner-approved product.ops project/session');
      if (!ctx.deps.oauthIncident) throw new CompanyError('not_configured', 'OAuth incident owner permit not configured');
      const value = await ctx.deps.oauthIncident.read({sub:ctx.token.sub,sessionId:ctx.dualActor.sessionId,
        tenantId:ctx.deps.cfg.idp.tenantId,projects:grant.projects,roles:grant.roles,
        scopeIsProductOps:true,enabled:true}, 'sck_company', ctx.deps.now?.() ?? new Date(), ctx.db);
      return { actor: `mcp:${ctx.token.sub}`, value };
    }
    if(ctx.dualActor&&args.action==='health'&&args.project==='sck_company'&&(args.env===undefined||args.env==='production')&&
        Object.keys(args).every(k=>['project','action','env'].includes(k))){
      const a=ctx.dualActor;
      if(!grant.enabled||!grant.projects.includes('sck_company')||!grant.roles.length||!await mcpAgentSessionAllowed(ctx.db,a.sub,a.sessionId,a.authRevision??0))
        throw forbidden('asset_health_denied');
      const observation=await registeredComputeHealth(ctx.db,'sck_company',a.scope);
      const probes=[];
      for(const entry of observation.assets.filter(v=>v.assetId==='arm-free-1'||v.assetId==='mac-native')){
        const bound=resolveComputeAsset('sck_company',entry.assetId,a.scope);
        if(bound.policy.healthUrls.length!==1){probes.push({asset:entry.assetId,status:'not_configured'});continue;}
        // The URL and operation are derived exclusively from the registry, not the caller.
        const params={project:'sck_company',action:'exec',asset:entry.assetId,command:'health',timeoutSec:10};
        try {
          const probe=await runCloudAssetAction(params,{subject:a.sub,...(a.authRevision?{authRevision:a.authRevision}:{}),enabled:true,projects:grant.projects,roles:grant.roles,sessionId:a.sessionId,
            tenantId:ctx.deps.cfg.idp.tenantId,scope:a.scope,tokenExpiresAt:ctx.token.exp*1000},
            {db:ctx.db,exec:ctx.deps.cloudAssetExec,now:()=>(ctx.deps.now?.()??new Date()).getTime(),
              beforeExec:v=>auditCloudAsset(ctx,params,'ok','health_probe_authorized',v)});
          const result=probe as import('../../src/mcp-cloud-diagnose.ts').CloudAssetExecResult;
          probes.push({status:result.exitCode===0&&!result.timedOut?'probe_succeeded':'probe_failed',
            ...result,stdout:clip(redactText(result.stdout),2048),stderr:clip(redactText(result.stderr),512)});
        } catch(error){
          const code=cloudAssetErrorCode(error);
          await auditCloudAsset(ctx,params,code==='forbidden'||code==='invalid'?'denied':'error',code).catch(()=>undefined);
          probes.push({asset:entry.assetId,status:code,...(cloudAssetNeedOf(error)?{need:cloudAssetNeedOf(error)}:{})});
        }
      }
      const livePrincipal=await workPrincipalOf(ctx),liveGrant=await workGrantOf(ctx);
      if(!livePrincipal.cloudAgent||livePrincipal.cloudAgent.identity!==a.identity||
        livePrincipal.cloudAgent.tenantId!==ctx.deps.cfg.idp.tenantId||!cloudAgentScopes(livePrincipal.cloudAgent).allowedScopes.includes(a.scope)||
        !liveGrant?.projects.includes('sck_company')||!grant.roles.some(role=>liveGrant.roles.includes(role))||
        ctx.token.exp*1000<=(ctx.deps.now?.()??new Date()).getTime()||!await mcpAgentSessionAllowed(ctx.db,a.sub,a.sessionId,a.authRevision??0))throw forbidden('asset_health_denied');
      // A recent runner heartbeat is not a successful application probe.
      return {actor:`mcp:${ctx.token.sub}`,value:{project:'sck_company',env:'production',action:'health',opsTool:'ops_health',
        status:probes.length&&probes.every(p=>p.status==='probe_succeeded')?'ok':'unknown',
        summary:{...observation,probes,coverage:'真实资产心跳/观测 + 已登记固定健康探针；未配置或未成功的应用不宣称健康'}}};
    }
    const value = await runCloudDiagnose(args, {
      ...(ctx.token.authRevision?{authRevision:ctx.token.authRevision}:{}),
      subject: ctx.token.sub,
      enabled: principal.enabled && grant.enabled,
      projects: grant.projects,
      roles: grant.roles,
    }, { runner: ctx.deps.cloudDiagnose });
    return { actor: `mcp:${ctx.token.sub}`, value };
  }));

  register('device_verify', {
    title: '隔离设备客户端真实验证',
    description: `在当前主体已授权项目内，对服务端固定发布源执行固定设备动作（${DEVICE_VERIFY_ACTION_NAMES.join(' | ')}）：真实下载、安装、启动并用服务端批准的独立合成账号登录验证，随后只清理本轮合成测试物料与安装。目标设备/发布源/版本/摘要全部来自老板批准配置；禁止调用方自报 URL/路径/主机/命令/包名或身份。仅 QA 岗位可用；缺设备代理或安全测试配置时明确 not_configured，仿真不会被当作通过。证据不含截图与秘密。`,
    inputSchema: z.object({
      project: z.string().min(1).max(41),
      action: z.enum([...DEVICE_VERIFY_ACTION_NAMES] as [string, ...string[]]),
      env: z.string().min(1).max(41).optional(),
    }).strict(),
  }, guard<Record<string, unknown>>(ctx, 'mcp.device_verify', async (args) => {
    const principal = await workPrincipalOf(ctx);
    const grant = await workGrantOf(ctx);
    if (!grant) throw forbidden('主体缺少有效的项目/岗位授权');
    const value = await runDeviceVerify(args, {
      ...(ctx.token.authRevision?{authRevision:ctx.token.authRevision}:{}),
      subject: ctx.token.sub,
      enabled: principal.enabled && grant.enabled,
      projects: grant.projects,
      roles: grant.roles,
      db: ctx.db,
    }, { runner: ctx.deps.deviceVerify });
    return { actor: `mcp:${ctx.token.sub}`, value };
  }));

  register('work_next', {
    title: '下一件可做的事（只读）',
    description: '按当前主体 scope 与既有项目/岗位/任务 grant 计算真实后续可执行提示词：优先在途待合并、待验证、QA 退回裁决（附脱敏裁决正文与证据当前/历史状态），其次 ready 队列（现有冻结验收矩阵），没有则 idle。默认只读，不编造任务，不抢持有有效员工租约或在途派工的工单；本轮不支持 claim（传 claim=true 会明确拒绝且不写库）。',
    inputSchema: z.object({ claim: z.boolean().optional() }).strict(),
  }, guard<Record<string, unknown>>(ctx, 'mcp.work_next', async (args) => {
    const value = await workNextValue(ctx, args);
    return { actor: `mcp:${ctx.token.sub}`, value };
  }));

  const docs = ctx.deps.docs;
  if (docs && ctx.deps.cfg.docsGrants?.length) {
    // Advertise the strict service contract via Zod JSON Schema metadata. Keep
    // protocol parsing lenient so SDK-generated errors never echo submitted data
    // or bypass the grant check and document audit. InternalDocs alone validates.
    const caps = DOCS_INPUT_LIMITS;
    const uuid = (description: string) => ({ type: 'string', minLength: 36, maxLength: 36, pattern: caps.uuidPattern, description });
    // maxLength is JSON Schema's character ceiling, not a UTF-8 byte check. The
    // extension and description advertise the actual byte limit; the service enforces it.
    const plainText = (maxLength: number, description: string) => ({ type: 'string', minLength: 1, maxLength, 'x-maxUtf8Bytes': maxLength, description });
    const schema = (fields: Record<string, Record<string, unknown>>, required: string[]) => {
      const shape = Object.fromEntries(Object.entries(fields).map(([field, meta]) => [field, z.unknown().optional().meta(meta)]));
      return z.object(shape).passthrough().meta({ required, additionalProperties: false });
    };
    const tools = [
      { name: 'docs_search', description: '按关键词搜索已发布的内部文档。query 必填；limit 可选（默认 5，最多 5）。', run: docs.search.bind(docs), inputSchema: schema({
        query: plainText(caps.query, '必填非空关键词。原文最多 512 UTF-8 字节；规范化后最多 256 个 UTF-16 码元，须含有效检索词，去重后最多 64 个。'),
        limit: { type: 'integer', minimum: 1, maximum: caps.searchLimit, default: caps.searchLimit, description: '返回条数，1..5，省略为 5。' },
      }, ['query']) },
      { name: 'docs_get', description: '以小写 UUID 读取已发布文档。docId 必填。', run: docs.get.bind(docs), inputSchema: schema({
        docId: uuid('已发布文档 ID，小写 UUID。'),
      }, ['docId']) },
      { name: 'docs_put', description: '提交内部决策或派工草稿，待老板审核。新建时省略 docId 并传 baseVersion=0；更新时传 docId 与当前版本。ledger 只能为 decision 或 dispatch。requestKey 为小写 UUID，同次请求重试使用同一值。', run: docs.put.bind(docs), inputSchema: schema({
        docId: uuid('更新已有文档时必填的小写 UUID；新建时省略。'),
        baseVersion: { type: 'integer', minimum: 0, maximum: caps.version, description: '必填，新建传 0；更新传当前版本。' },
        ledger: { type: 'string', enum: ['decision', 'dispatch'], description: '必填：decision 决策或 dispatch 派工。' },
        title: plainText(caps.title, '必填非空标题，原文最多 240 UTF-8 字节，规范化后为单行且不含制表符。'),
        body: plainText(caps.body, '必填非空正文，原文最多 65536 UTF-8 字节。须通过既有文档安全校验。'),
        requestKey: uuid('必填小写 UUID；同一请求重试使用同一键。'),
      }, ['baseVersion', 'ledger', 'title', 'body', 'requestKey']) },
    ] as const;
    for (const tool of tools) {
      register(tool.name, {
        description: tool.description, inputSchema: tool.inputSchema,
      }, guard<Record<string, unknown>>(ctx, `mcp.${tool.name}`, async args => {
        const principal = await principalOf(ctx);
        const grant = requireDocsGrant(ctx.deps.cfg.docsGrants ?? [], ctx.token.sub, principal);
        const value = await docsCall<unknown>(() => tool.run({
          subject: grant.sub, registered: true, allowed: true,
        }, args));
        return { actor: `mcp:${grant.sub}`, value };
      }));
    }
  }

  return server;
}

/**
 * /api/mcp 的请求处理器：
 * - OAuth 路径：先验签（401 带 resource_metadata 挑战），再无状态跑 SDK 传输；
 * - 静态授权路径已退役（410），不再读取凭据。
 * 主体登记与任务绑定在每个工具内判定，被拒调用写 ops_audit。
 */
export async function handleCompanyMcp(request: Request, deps: McpDeps): Promise<Response> {
  const url = new URL(request.url);
  if (isMcpGrantPath(url.pathname)) return retiredGrantResponse();

  const resource = mcpResourceOf(request.url);
  const header = request.headers.get('authorization');
  const match = header === null ? null : BEARER.exec(header.trim());
  if (!match) return unauthorized(resource);
  let token: McpToken;
  try {
    token = await verifyMcpToken(match[1]!, deps.cfg, resource, deps.keys);
  } catch {
    return unauthorized(resource);
  }
  let access: McpAccess;
  try {
    access = resolveMcpAccess(token.scopes, url.pathname);
  } catch (error) {
    if (error instanceof McpScopeError) {
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
      if (error.status === 403) {
        const binding = url.pathname;
        if (binding !== '/api/mcp' && binding.startsWith('/api/mcp/')) {
          const scope = binding === '/api/mcp/self-upgrade' ? 'company.self_upgrade'
            : binding === '/api/mcp/product-dev' ? 'product.iterate' : binding === '/api/mcp/product-ops' ? 'product.ops' : undefined;
          if (scope) headers['www-authenticate'] =
            `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${mcpMetadataUrlOf(resource)}"`;
        }
      }
      return Response.json(
        { error: { code: error.status === 401 ? 'unauthorized' : 'forbidden', message: error.message } },
        { status: error.status, headers },
      );
    }
    throw error;
  }

  // 请求体上限沿用 256KB：先量再交给 SDK 传输。
  const body = await request.clone().arrayBuffer().catch(() => null);
  if (body !== null && body.byteLength > MAX_BODY_BYTES) {
    return Response.json({ error: { code: 'invalid', message: '请求体过大' } }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }

  const db = await deps.sessions.gateway();
  const nowSeconds = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  try {
    const principal = (await mcpPrincipalsOf(db)).find(p=>p.sub===token.sub);
    let dualActor: DualActor | undefined;
    if (principal?.cloudAgent) {
      if(!principal.enabled||principal.cloudAgent.tenantId!==deps.cfg.idp.tenantId)return unauthorized(resource);
      try{ access=resolveOnboardedMcpAccess(token.scopes,url.pathname,principal.cloudAgent); }
      catch{return unauthorized(resource);}
      let admission:number;try{admission=await loginEnableEpoch(db,principal.cloudAgent.tenantId,token.sub);}catch{return unauthorized(resource);}
      const introspection = await mcpIntrospection(deps.cfg.idp.issuer,deps.cfg.gateway,match[1]!,deps.fetch);
      if (!introspection.active || !await mcpAgentSessionAllowed(db,token.sub,introspection.sessionId,admission)) return unauthorized(resource);
      if(admission) token={...token,authRevision:admission};
      const identity = principal.cloudAgent.identity;
      if (identity === 'coordinator' || identity === 'executor') {
        const grant = await workGrantOf({db,deps,token,nowSeconds,access});
        if (!grant || !introspection.sessionId) return unauthorized(resource);
        dualActor = {sub:token.sub,tenantId:principal.cloudAgent.tenantId,sessionId:introspection.sessionId,identity,projects:grant.projects,
          scope:access.scenarioScopes[0]!,tokenExp:token.exp,...(token.authRevision?{authRevision:token.authRevision}:{}),
          ...(identity==='coordinator'?{seatScopes:access.pathScope?[access.pathScope]:token.scopes.filter(isMcpScenarioScope)}:
            {queueScopes:access.pathScope?[access.pathScope]:token.scopes.filter(isMcpScenarioScope)}),
          ...(principal.cloudAgent.coordinatorSub ? {coordinatorSub:principal.cloudAgent.coordinatorSub} : {}),
          ...(principal.cloudAgent.lanes ? {lanes:principal.cloudAgent.lanes} : {})};
      }
    } else if (access.mode === 'scenario' && deps.cfg.gateway &&
      !await mcpAccessActive(deps.cfg.idp.issuer,deps.cfg.gateway,match[1]!,deps.fetch)) return unauthorized(resource);
    const executorManager=dualActor?.identity==='coordinator'&&deps.cfg.admin?.tenantId===deps.cfg.idp.tenantId&&
      !deps.cfg.ownerSubjects.includes(token.sub)&&await executorManagerEnabled(db,
      {kind:'coordinator',sub:dualActor.sub,sessionId:dualActor.sessionId,scope:dualActor.scope},deps.cfg.idp.tenantId);
    let rpcValue:Record<string,unknown>={},dailyReporter=false;
    if(body!==null){
      // Persist a safe denied management attempt, never arbitrary RPC or credential contents.
      let rpc:unknown;try{rpc=JSON.parse(new TextDecoder().decode(body));if(isRecord(rpc))rpcValue=rpc;}catch{}
      if(request.method==='POST'&&isRecord(rpc)&&rpc.jsonrpc==='2.0'){
        const called=rpc.method==='tools/call'&&isRecord(rpc.params)?rpc.params.name:undefined;
        const params=isRecord(rpc.params)&&isRecord(rpc.params.arguments)?rpc.params.arguments:{};
        const coordOnly=typeof called==='string'&&['coordination_seat','coordination_team','coordination_create','coordination_dispatch'].includes(called);
        if(dualActor?.identity==='executor'&&(['initialize','tools/list','server/discover'].includes(String(rpc.method))||called==='daily_report'||coordOnly)){
          dailyReporter=await isDailyReporter(db,dualActor);
        }
        // Preserve the existing coordinator archive, but never open a tenant-wide
        // report to an ordinary executor or a legacy identity.
        const noReport=called==='daily_report'&&(!dualActor||dualActor.identity==='executor'&&!dailyReporter||
          dualActor.identity==='coordinator'&&params.action!=='list'&&params.action!=='get');
        if((noReport||coordOnly&&dailyReporter)&&(typeof rpc.id==='string'||typeof rpc.id==='number'))return Response.json({
          jsonrpc:'2.0',id:rpc.id,result:toolError(forbidden('该身份不具备此权限'))},{status:403,headers:{'cache-control':'no-store'}});
      }
      if(request.method==='POST'&&isRecord(rpc)&&rpc.jsonrpc==='2.0'&&rpc.method==='tools/call'&&isRecord(rpc.params)&&rpc.params.name==='cloud_diagnose'
        &&(typeof rpc.id==='string'||typeof rpc.id==='number')&&isCloudAssetAttempt(rpc.params.arguments)){
        if(!dualActor||!cloudDiagnoseInput.safeParse(rpc.params.arguments).success){
          const code=dualActor?'invalid':'forbidden';
          await auditCloudAsset({db,deps,token,nowSeconds,access,dualActor},rpc.params.arguments,'denied',code).catch(()=>undefined);
          return Response.json({jsonrpc:'2.0',id:rpc.id,result:toolError(new CompanyError(code,'受控资产诊断请求被拒绝'))},
            {headers:{'cache-control':'no-store'}});
        }
      }
      if(isRecord(rpc)&&rpc.method==='tools/call'&&isRecord(rpc.params)&&rpc.params.name==='executor_manage'){
        const args=isRecord(rpc.params.arguments)?rpc.params.arguments:{};
        if(request.method==='POST'&&rpc.jsonrpc==='2.0'&&(typeof rpc.id==='string'||typeof rpc.id==='number')
           &&(args.action==='onboard'||args.action==='update')&&Object.hasOwn(args,'wakeChannel')){
          await auditExecutorManagementDenial(db,token.sub,dualActor?.identity??'unknown',args,'forbidden');
          return Response.json({jsonrpc:'2.0',id:rpc.id,result:toolError(forbidden('唤醒渠道仅老板可配置'))},{headers:{'cache-control':'no-store'}});
        }
        if(!executorManager||!executorManageInput.safeParse(args).success)
          await auditExecutorManagementDenial(db,token.sub,dualActor?.identity??'unknown',args,executorManager?'invalid':'forbidden');
      }
    }
    // This transport is request-scoped and closes after each HTTP request.
    // Do not advertise a standalone SSE stream which would disconnect empty.
    // A valid Streamable HTTP client can continue with POST after HTTP 405.
    // Keep this after authentication, audience, grant and session checks.
    if (request.method === 'GET') {
      return new Response(null, {status:405,headers:{
        'allow':'POST, OPTIONS','cache-control':'no-store',
      }});
    }
    const modern=isModernMcp(request,rpcValue),profile=eventProfile(modern,rpcValue);
    const eventsActive=dualActor?.identity==='executor'&&!!deps.eventsHost;
    if(request.method==='POST'&&isEventMethod(rpcValue.method)){
      const bad=checkEventsRouting(request,rpcValue,modern);if(bad)return bad;
      if(!modern)return await legacyEvents(request,rpcValue,db,dualActor,deps.eventsHost);
    }
    const context={db,deps,token,nowSeconds,access,dualActor,executorManager,dailyReporter};
    const finishResponse=async(response:Response)=>{
      const result=await appendDraftDiscovery(response,rpcValue,eventsActive);
      // Results may contain revocable documents; don't let any cache replay a prior result.
      const headers=new Headers(result.headers);
      headers.set('cache-control','no-store');
      headers.delete('etag');headers.delete('last-modified');
      return new Response(result.body,{status:result.status,statusText:result.statusText,headers});
    };
    if(modern){
      const handler=createMcpHandler(()=>buildServer(context,access,true,profile) as unknown as ModernMcpServer,
        {legacy:'reject',responseMode:'json',maxRequestBodySize:MAX_BODY_BYTES,logger:{},onerror:()=>{}});
      try{return await finishResponse(await handler.fetch(request));}finally{await handler.close();}
    }
    const server=buildServer(context,access);
    const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    await server.connect(transport);
    try{return await finishResponse(await transport.handleRequest(request));}finally{await server.close();}

  } finally {
    await db.close().catch(() => undefined);
  }
}
