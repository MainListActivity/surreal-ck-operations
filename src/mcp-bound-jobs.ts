import {safeWakeResult,type WakeResult} from './executor-wake-result.ts';
export {safeWakeResult,WAKE_OUTCOMES,type WakeResult,type WakeStatus} from './executor-wake-result.ts';
/**
 * MCP verify_auth_ticket / cloud_diagnose 的执行端作业契约（v0.13.153）。
 *
 * VPS Bun 入口经 ops_job 把固定动作交给 Mac 原生执行端（OpsBroker / origin），
 * 不伪造员工租约；作业 input 由服务端在已核验的 MCP grant 下绑定，执行端再次核验后才交付。
 * 本模块保持 Worker 依赖图干净：无 node:fs / child_process / broker / origin。
 */
import { CompanyError } from './core-errors.ts';
import { CLOUD_DIAGNOSE_ACTIONS, cloudDiagnoseAuditSafe, boundedCloudAssetTimeout, cloudAssetJobPlan, type CloudDiagnoseAction, type CloudAssetJobRequest } from './mcp-cloud-diagnose.ts';
import {
  DEVICE_VERIFY_ACTIONS,
  deviceVerifyAuditSafe,
  type DeviceVerifyAction,
} from './mcp-device-verify.ts';
import { mcpTicketDeliverySealOf, type McpTicketDeliverySeal } from './mcp-ticket-seal.ts';
import { SYNTHETIC_ALIAS_PREFIX, verifyAuthTicketAuditSafe } from './mcp-verify-auth-ticket.ts';
import { ROLES, type Role } from './contracts.ts';
import { isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';

/** 执行端认领的固定命令名（非 ops_*，不要求员工任务租约）。 */
export const MCP_VERIFY_AUTH_JOB = 'mcp.verify_auth.issue';
export const MCP_CLOUD_DIAGNOSE_JOB = 'mcp.cloud_diagnose.run';
export const MCP_CLOUD_ASSET_JOB = 'mcp.cloud_asset.exec';
// Historic queued command / audit discriminator. Never a callable bound command.
export const MCP_EXECUTOR_WAKE_JOB = 'mcp.executor_wake.run';
/** v0.13.157：隔离设备验证（下载/安装/启动/synthetic-登录验证/清理）经既有绑定作业通道交给执行端。 */
export const MCP_DEVICE_VERIFY_JOB = 'mcp.device_verify.run';

export const MCP_BOUND_JOB_COMMANDS = [
  MCP_VERIFY_AUTH_JOB, MCP_CLOUD_DIAGNOSE_JOB, MCP_DEVICE_VERIFY_JOB, MCP_CLOUD_ASSET_JOB,
] as const;
export type McpBoundJobCommand = (typeof MCP_BOUND_JOB_COMMANDS)[number];

/** verify_auth / diagnose 允许复用的 ops 工具白名单。 */
export const MCP_BOUND_OPS_TOOLS = [
  'ops_account_ensure',
  'ops_login',
  'ops_origin_status',
  'ops_origin_health',
  'ops_origin_logs',
  'ops_origin_backup_summary',
  'ops_release_diagnose',
  'ops_health',
] as const;
export type McpBoundOpsTool = (typeof MCP_BOUND_OPS_TOOLS)[number];

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const SUBJECT = /^[A-Za-z0-9:_-]{3,200}$/;
const ROLE_SET = new Set<string>(ROLES);

export interface McpBoundAuth {
  /** Trusted gateway generation captured before issuer introspection. Legacy: 0. */
  authRevision?:number;
  /** MCP 主体（OAuth sub 或 mcp-grant:…）。 */
  subject: string;
  /** 已批准项目（执行端再次核验仍须包含 project）。 */
  projects: readonly string[];
  /** 已批准岗位（与项目 broker.roles 求交）。 */
  roles: readonly string[];
  /** 授权截止（ISO）；缺省或过期 → 拒绝交付。 */
  expiresAt: string;
}

export interface McpVerifyAuthJobInput extends McpBoundAuth {
  project: string;
  alias: string;
  env?: string;
  /** VPS 短效密封公钥；缺省则执行端拒绝落库明文票据。 */
  deliverySeal: McpTicketDeliverySeal;
}

export interface McpCloudDiagnoseJobInput extends McpBoundAuth {
  project: string;
  action: CloudDiagnoseAction;
  opsTool: McpBoundOpsTool;
  args: Record<string, unknown>;
  env?: string;
}

function fail(code: 'invalid' | 'forbidden' | 'not_configured', message: string, details?: Record<string, unknown>): never {
  throw new CompanyError(code, message, false, details);
}

function projectIdOf(value: unknown, field = 'project'): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', `${field} 必须是稳定项目 ID`);
  return value;
}

function subjectOf(value: unknown): string {
  if (typeof value !== 'string' || !SUBJECT.test(value)) fail('invalid', 'subject 不合法');
  return value;
}

function rolesOf(value: unknown): Role[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) fail('invalid', 'roles 必须是非空岗位列表');
  const roles: Role[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !ROLE_SET.has(item)) fail('invalid', `岗位 ${String(item)} 不在允许名单`);
    if (!roles.includes(item as Role)) roles.push(item as Role);
  }
  return roles;
}

function projectsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) fail('invalid', 'projects 必须是非空项目列表');
  const projects: string[] = [];
  for (const item of value) {
    const id = projectIdOf(item, 'projects[]');
    if (!projects.includes(id)) projects.push(id);
  }
  return projects;
}

function expiresAtOf(value: unknown): string {
  if (typeof value !== 'string' || !value) fail('invalid', 'expiresAt 必须是 ISO 时间');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail('invalid', 'expiresAt 必须是合法 ISO 时间');
  return new Date(ms).toISOString();
}

function boundAuthOf(raw: Record<string, unknown>): McpBoundAuth {
  if(raw.authRevision!==undefined&&(typeof raw.authRevision!=='number'||!Number.isSafeInteger(raw.authRevision)||raw.authRevision<0))fail('invalid','invalid lifecycle generation');
  return {
    ...(typeof raw.authRevision==='number'?{authRevision:raw.authRevision}:{}),
    subject: subjectOf(raw.subject),
    projects: projectsOf(raw.projects),
    roles: rolesOf(raw.roles),
    expiresAt: expiresAtOf(raw.expiresAt),
  };
}

/** 解析并收紧 verify_auth 作业 input；拒绝未知键。 */
export function parseMcpVerifyAuthJobInput(raw: unknown): McpVerifyAuthJobInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid', 'input 必须是对象');
  const row = raw as Record<string, unknown>;
  const allowed = new Set(['authRevision', 'subject', 'projects', 'roles', 'expiresAt', 'project', 'alias', 'env', 'deliverySeal']);
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) fail('invalid', `禁止参数 ${key}`);
  }
  const auth = boundAuthOf(row);
  const project = projectIdOf(row.project);
  if (!auth.projects.includes(project)) fail('forbidden', '项目不在作业绑定授权范围内');
  if (typeof row.alias !== 'string' || !row.alias.startsWith(SYNTHETIC_ALIAS_PREFIX)) {
    fail('forbidden', `合成账号别名必须以 ${SYNTHETIC_ALIAS_PREFIX} 开头`);
  }
  const alias = row.alias.trim().toUpperCase().replaceAll('-', '_');
  if (!/^[A-Z0-9][A-Z0-9_]{0,39}$/.test(alias)) fail('invalid', 'alias 形态不合法');
  const env = row.env === undefined ? undefined : projectIdOf(row.env, 'env');
  const deliverySeal = mcpTicketDeliverySealOf(row.deliverySeal);
  if (!deliverySeal) fail('invalid', 'deliverySeal 必须是短效 ECDH 公钥密封描述');
  return { ...auth, project, alias, deliverySeal, ...(env ? { env } : {}) };
}

/** 解析并收紧 cloud_diagnose 作业 input；拒绝未知键与任意命令。 */
export function parseMcpCloudDiagnoseJobInput(raw: unknown): McpCloudDiagnoseJobInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid', 'input 必须是对象');
  const row = raw as Record<string, unknown>;
  const allowed = new Set(['authRevision', 'subject', 'projects', 'roles', 'expiresAt', 'project', 'action', 'opsTool', 'args', 'env']);
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) fail('invalid', `禁止参数 ${key}`);
  }
  const auth = boundAuthOf(row);
  const project = projectIdOf(row.project);
  if (!auth.projects.includes(project)) fail('forbidden', '项目不在作业绑定授权范围内');
  if (typeof row.action !== 'string' || !Object.hasOwn(CLOUD_DIAGNOSE_ACTIONS,row.action)) {
    fail('invalid', 'action 不在固定诊断名单');
  }
  const action = row.action as CloudDiagnoseAction;
  const expectedTool = CLOUD_DIAGNOSE_ACTIONS[action];
  if (row.opsTool !== expectedTool) fail('invalid', 'opsTool 与 action 映射不一致');
  if (typeof row.args !== 'object' || row.args === null || Array.isArray(row.args)) {
    fail('invalid', 'args 必须是对象');
  }
  const env = row.env === undefined ? undefined : projectIdOf(row.env, 'env');
  return {
    ...auth,
    project,
    action,
    opsTool: expectedTool,
    args: row.args as Record<string, unknown>,
    ...(env ? { env } : {}),
  };
}

/**
 * v0.13.157 device_verify 作业 input：动作与环境由服务端在已核验授权下绑定；
 * 发布源/摘要/隔离设备由执行端从 company_meta:device_verify_config 重读，不接受调用方带来。
 */
export interface McpDeviceVerifyJobInput extends McpBoundAuth {
  project: string;
  action: DeviceVerifyAction;
  env?: string;
}

/** 解析并收紧 device_verify 作业 input；拒绝未知键与任意目标/命令/身份。 */
export function parseMcpDeviceVerifyJobInput(raw: unknown): McpDeviceVerifyJobInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid', 'input 必须是对象');
  const row = raw as Record<string, unknown>;
  const allowed = new Set(['authRevision', 'subject', 'projects', 'roles', 'expiresAt', 'project', 'action', 'env']);
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) fail('invalid', `禁止参数 ${key}`);
  }
  const auth = boundAuthOf(row);
  const project = projectIdOf(row.project);
  if (!auth.projects.includes(project)) fail('forbidden', '项目不在作业绑定授权范围内');
  if (typeof row.action !== 'string' || !(row.action in DEVICE_VERIFY_ACTIONS)) {
    fail('invalid', 'action 不在固定设备验证名单');
  }
  const action = row.action as DeviceVerifyAction;
  const env = row.env === undefined ? undefined : projectIdOf(row.env, 'env');
  return { ...auth, project, action, ...(env ? { env } : {}) };
}

export function isMcpBoundJobCommand(command: string): command is McpBoundJobCommand {
  return (MCP_BOUND_JOB_COMMANDS as readonly string[]).includes(command);
}

/** 授权是否仍在有效期内（执行端交付前再核）。 */
export function mcpBoundAuthAlive(auth: McpBoundAuth, now = Date.now()): boolean {
  const exp = Date.parse(auth.expiresAt);
  return Number.isFinite(exp) && exp > now;
}

/** 作业结果落库前剥除票据/秘密；verify_auth 成功回执在 VPS 侧同步读取后立即覆写为此形态。 */
export function mcpBoundJobResultAuditSafe(command: string, value: unknown): unknown {
  if (command === MCP_EXECUTOR_WAKE_JOB) return safeWakeResult(value);
  if (command === MCP_VERIFY_AUTH_JOB) return verifyAuthTicketAuditSafe(value);
  if (command === MCP_CLOUD_DIAGNOSE_JOB) return cloudDiagnoseAuditSafe(value);
  if (command === MCP_DEVICE_VERIFY_JOB) return deviceVerifyAuditSafe(value);
  return value;
}

/** Strict v0.13.173 asset job. No caller raw shell, host, arbitrary environment
 * or credential descriptors may survive parsing; canonical plan is resolved
 * against the same trusted asset policy again before use. */
export function parseMcpCloudAssetJobInput(raw:unknown):CloudAssetJobRequest {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('invalid','asset_job_invalid');
  const row=raw as Record<string,unknown>;
  const keys=['authRevision','subject','projects','roles','expiresAt','sessionId','tenantId','scope','project','assetId','plan','timeoutSec'];
  if(Object.keys(row).some(k=>!keys.includes(k)))fail('invalid','asset_job_invalid');
  const auth=boundAuthOf(row),project=projectIdOf(row.project);
  if(auth.projects.length!==1||auth.projects[0]!==project)fail('forbidden','asset_job_project_denied');
  const sessionId=subjectOf(row.sessionId),tenantId=subjectOf(row.tenantId);
  const scope=row.scope;
  if(typeof scope!=='string'||!isMcpScenarioScope(scope))fail('forbidden','asset_job_scope_denied');
  if(typeof row.assetId!=='string'||! /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.assetId))fail('invalid','asset_job_invalid');
  const timeoutSec=boundedCloudAssetTimeout(row.timeoutSec);
  const plan=cloudAssetJobPlan(project,row.assetId,scope,row.plan);
  return {...auth,project,sessionId,tenantId,scope,assetId:row.assetId,plan,timeoutSec};
}

/** Identifiers only. The delivery configuration is ALWAYS re-read by the
 * cloud backend, never accepted from the caller or an ops_job. */
export interface McpExecutorWakeJobInput extends McpBoundAuth {
  sessionId:string; tenantId:string; scope:McpScenarioScope;
  executorSub:string; taskId:string; version:number; project:string;
  wakeKind:'webhook'; wakeId:string;
}
export const WAKE_JOB_MAX_MS=20_000;
export interface ExecutorWakeRunner {run(input:McpExecutorWakeJobInput):Promise<WakeResult>}
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const AUTH_ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;
export function parseMcpExecutorWakeJobInput(raw:unknown):McpExecutorWakeJobInput {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('invalid','wake_job_invalid');
  const row=raw as Record<string,unknown>;
  const keys=['subject','projects','roles','expiresAt','sessionId','tenantId','scope','executorSub','taskId','version','project','wakeKind','wakeId'];
  if(keys.some(k=>!Object.hasOwn(row,k))||Object.keys(row).some(k=>k!=='authRevision'&&!keys.includes(k)))fail('invalid','wake_job_invalid');
  // Do not echo roles/fields supplied by a malformed job into an error.
  try{
    const auth=boundAuthOf(row),project=projectIdOf(row.project);
    const {subject,sessionId,tenantId,scope,executorSub,taskId,version,wakeKind,wakeId}=row;
    if(auth.projects.length!==1||auth.projects[0]!==project||
      typeof subject!=='string'||!AUTH_ID.test(subject)||typeof sessionId!=='string'||!AUTH_ID.test(sessionId)||
      typeof tenantId!=='string'||!AUTH_ID.test(tenantId)||typeof executorSub!=='string'||!AUTH_ID.test(executorSub)||executorSub===subject||
      typeof scope!=='string'||!isMcpScenarioScope(scope)||typeof taskId!=='string'||!UUID.test(taskId)||typeof version!=='number'||!Number.isSafeInteger(version)||version<1||
      wakeKind!=='webhook'||typeof wakeId!=='string'||!UUID.test(wakeId))fail('invalid','wake_job_invalid');
    return {...auth,subject,sessionId,tenantId,scope,executorSub,taskId,version,project,wakeKind,wakeId};
  }catch{fail('invalid','wake_job_invalid');}
}
