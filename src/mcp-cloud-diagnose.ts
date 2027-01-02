/**
 * MCP cloud_diagnose（v0.13.152）。
 *
 * 在独立场景授权上下文中，对当前已批准项目执行固定只读诊断动作：
 * - 动作枚举映射既有 ops_origin_status/health/logs/backup_summary、ops_release_diagnose、ops_health；
 * - 目标服务/节点/项目由服务端项目 broker 与 landscape 解析，禁止调用方自报 host/IP/命令/路径；
 * - 实际执行经注入的 runner 复用既有 broker / 受控非 shell 只读路径；缺配置 → fail-closed；
 * - 不要求员工任务租约；不放宽原运维授权；输出经脱敏摘要。
 *
 * 本模块不 import node:child_process / origin.ts，保持 Worker 依赖图干净。
 */
import { CompanyError } from './core-errors.ts';
import { clip, redactJson, redactText } from './ops/redact.ts';

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;

/** 固定动作 → 既有 ops_* 工具名。 */
export const CLOUD_DIAGNOSE_ACTIONS = {
  origin_status: 'ops_origin_status',
  origin_health: 'ops_origin_health',
  origin_logs: 'ops_origin_logs',
  origin_backup_summary: 'ops_origin_backup_summary',
  release_diagnose: 'ops_release_diagnose',
  health: 'ops_health',
} as const;

export type CloudDiagnoseAction = keyof typeof CLOUD_DIAGNOSE_ACTIONS;
export const CLOUD_DIAGNOSE_ACTION_NAMES = [
  'origin_status', 'origin_health', 'origin_logs', 'origin_backup_summary', 'release_diagnose', 'health',
] as const satisfies readonly CloudDiagnoseAction[];

/** 与 origin-agent 对齐的服务白名单（不引入 origin.ts，避免 child_process 进 Worker 图）。 */
export const CLOUD_DIAGNOSE_SERVICES = ['surreal-ck-hono', 'surrealdb', 'caddy'] as const;
const PRIORITIES = ['err', 'warning', 'info'] as const;

export interface CloudDiagnoseContext {
  subject: string;
  authRevision?:number;
  enabled: boolean;
  projects: readonly string[];
  roles: readonly string[];
}

export interface CloudDiagnoseResult {
  project: string;
  env: string;
  action: CloudDiagnoseAction;
  opsTool: (typeof CLOUD_DIAGNOSE_ACTIONS)[CloudDiagnoseAction];
  /** 脱敏后的只读诊断摘要。 */
  summary: unknown;
  /** unknown / forbidden / not_configured 以外的成功态。 */
  status: 'ok' | 'unknown';
}

/**
 * 实际执行只读诊断的注入端口。
 * 生产由具备 broker/origin 能力的宿主注入；未注入 → not_configured。
 * 实现不得接受任意命令/写操作/秘密转储。
 */
export interface CloudDiagnoseRunner {
  run(input: {
    project: string;
    env?: string;
    action: CloudDiagnoseAction;
    opsTool: (typeof CLOUD_DIAGNOSE_ACTIONS)[CloudDiagnoseAction];
    args: Record<string, unknown>;
    subject: string;
  authRevision?:number;
    roles: readonly string[];
  }): Promise<{
    env: string;
    summary: unknown;
    status?: 'ok' | 'unknown';
  }>;
}

function fail(
  code: 'invalid' | 'not_configured' | 'forbidden' | 'unknown',
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new CompanyError(code === 'unknown' ? 'upstream_error' : code, message, code === 'unknown', details);
}

function projectIdOf(value: unknown, field = 'project'): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', `${field} 必须是稳定项目 ID`);
  return value;
}

function actionOf(value: unknown): CloudDiagnoseAction {
  if (typeof value !== 'string' || !Object.hasOwn(CLOUD_DIAGNOSE_ACTIONS, value)) {
    fail('invalid', `action 必须是 ${CLOUD_DIAGNOSE_ACTION_NAMES.join(' | ')}`);
  }
  return value as CloudDiagnoseAction;
}

/** 按动作收紧只读参数；拒绝未知键与注入型字段。 */
export function cloudDiagnoseArgsOf(action: CloudDiagnoseAction, raw: Record<string, unknown>): Record<string, unknown> {
  const banned = [
    'host', 'ip', 'address', 'command', 'shell', 'script', 'path', 'file', 'cwd',
    'envVar', 'environmentVariables', 'ssh', 'privateKey', 'token', 'secret', 'password',
    'repo', 'repository', 'organization', 'url', 'baseUrl', 'argv', 'bin',
  ];
  for (const key of banned) {
    if (raw[key] !== undefined) fail('invalid', `禁止参数 ${key}`);
  }

  switch (action) {
    case 'origin_status':
    case 'origin_health':
    case 'health': {
      const allowed = new Set(['env']);
      for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) fail('invalid', `${action} 不接受参数 ${key}`);
      }
      return {};
    }
    case 'origin_backup_summary': {
      const allowed = new Set(['env', 'limit']);
      for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) fail('invalid', `origin_backup_summary 不接受参数 ${key}`);
      }
      if (raw.limit === undefined) return { limit: 3 };
      const limit = raw.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10) {
        fail('invalid', 'limit 必须是 1..10 的整数');
      }
      return { limit };
    }
    case 'origin_logs': {
      const allowed = new Set(['env', 'service', 'since', 'lines', 'grep', 'priority']);
      for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) fail('invalid', `origin_logs 不接受参数 ${key}`);
      }
      const service = raw.service;
      if (typeof service !== 'string' || !(CLOUD_DIAGNOSE_SERVICES as readonly string[]).includes(service)) {
        fail('invalid', `service 必须是 ${CLOUD_DIAGNOSE_SERVICES.join(', ')}`);
      }
      const since = raw.since ?? '30m';
      const m = typeof since === 'string' ? /^(\d{1,4})([mh])$/.exec(since) : null;
      const minutes = m ? Number(m[1]) * (m[2] === 'h' ? 60 : 1) : 0;
      if (!m || minutes < 1 || minutes > 72 * 60) fail('invalid', 'since 须形如 30m 或 6h，最多 72h');
      const lines = raw.lines ?? 200;
      if (!Number.isInteger(lines) || (lines as number) < 1 || (lines as number) > 500) {
        fail('invalid', 'lines 必须是 1..500 的整数');
      }
      const grep = raw.grep;
      if (grep !== undefined && (typeof grep !== 'string' || !grep.length || grep.length > 100)) {
        fail('invalid', 'grep 必须是 1..100 字符的纯文本');
      }
      const priority = raw.priority;
      if (priority !== undefined && (typeof priority !== 'string' || !(PRIORITIES as readonly string[]).includes(priority))) {
        fail('invalid', 'priority 必须是 err、warning 或 info');
      }
      return {
        service,
        since: since as string,
        lines: lines as number,
        ...(grep ? { grep: grep as string } : {}),
        ...(priority ? { priority: priority as string } : {}),
      };
    }
    case 'release_diagnose': {
      const allowed = new Set(['env', 'sha']);
      for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) fail('invalid', `release_diagnose 不接受参数 ${key}`);
      }
      const sha = raw.sha;
      if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
        fail('invalid', 'sha 必须是完整 40 位小写 commit id');
      }
      return { sha };
    }
    default:
      fail('invalid', '未知 action');
  }
}

/** 对诊断摘要做白名单脱敏与体积限制；外部日志内容当数据，不当授权。 */
export function cloudDiagnoseSummaryOf(value: unknown): unknown {
  const redacted = redactJson(value);
  let text: string;
  try {
    text = JSON.stringify(redacted) ?? 'null';
  } catch {
    return { truncated: true, preview: clip(redactText(String(value)), 500) };
  }
  if (Buffer.byteLength(text, 'utf8') <= 48 * 1024) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { truncated: true, preview: clip(redactText(text), 2000) };
    }
  }
  return { truncated: true, preview: clip(redactText(text), 2000) };
}

/**
 * 在主体授权下执行固定只读云诊断。
 * 每次调用重新核验 grant；目标由 runner 按项目绑定解析。
 */
export async function runCloudDiagnose(
  raw: Record<string, unknown>,
  ctx: CloudDiagnoseContext,
  deps: { runner?: CloudDiagnoseRunner },
): Promise<CloudDiagnoseResult> {
  if (!ctx.enabled) fail('forbidden', '主体已停用');
  if (!ctx.roles.length) fail('forbidden', '主体缺少岗位授权');

  const project = projectIdOf(raw.project);
  if (!ctx.projects.includes(project)) fail('forbidden', '项目不在当前主体授权范围内');

  const action = actionOf(raw.action);
  const env = raw.env === undefined ? undefined : projectIdOf(raw.env, 'env');

  // 从 raw 抽出动作参数（去掉 project/action/env 控制字段）。
  const paramSource: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'project' || key === 'action' || key === 'env') continue;
    paramSource[key] = value;
  }
  const args = cloudDiagnoseArgsOf(action, paramSource);
  const opsTool = CLOUD_DIAGNOSE_ACTIONS[action];

  if (!deps.runner) {
    fail('not_configured', '当前入口未注入只读云诊断能力（需具备 broker/origin 的宿主）', {
      need: ['cloudDiagnose runner', opsTool],
      project,
      action,
    });
  }

  let issued: { env: string; summary: unknown; status?: 'ok' | 'unknown' };
  try {
    issued = await deps.runner.run({
      project,
      env,
      action,
      opsTool,
      args,
      subject: ctx.subject, ...(ctx.authRevision?{authRevision:ctx.authRevision}:{}),
      roles: ctx.roles,
    });
  } catch (error) {
    if (error instanceof CompanyError) {
      // 区分缺配 / 失权 / 未知；不回显秘密。
      if (error.code === 'not_configured' || error.code === 'forbidden' || error.code === 'invalid') throw error;
      fail('unknown', clip(redactText(error.message), 200), { action, project });
    }
    fail('unknown', '诊断上游不可用或返回异常', { action, project });
  }

  return {
    project,
    env: issued.env || env || 'production',
    action,
    opsTool,
    summary: cloudDiagnoseSummaryOf(issued.summary),
    status: issued.status ?? 'ok',
  };
}

/** 审计用：诊断摘要已脱敏；再剥疑似秘密字段。 */
export function cloudDiagnoseAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  for (const key of ['token', 'accessToken', 'password', 'secret', 'privateKey', 'authorization', 'cookie']) {
    delete row[key];
  }
  if (row.summary !== undefined) row.summary = cloudDiagnoseSummaryOf(row.summary);
  return row;
}

/** Asset execution is separate from legacy diagnostics; only a verified two-seat
 * OAuth session may enter it. No caller-provided command reaches persistence. */
import type { Surreal } from 'surrealdb';
import type { McpScenarioScope } from './mcp-scopes.ts';
import { listComputeAssets,resolveComputeAsset } from './cloud/compute-assets.ts';
import { redactDiagnosticLog } from './cloud/diagnostic-log-redaction.ts';
import { compileControlledRequest,applyControlledPipeline,validateControlledPlan,type ControlledCommandPolicy,type ControlledPlan } from './cloud/controlled-command.ts';

export const CLOUD_ASSET_ACTIONS=['assets','exec'] as const;
export type CloudAssetAction=typeof CLOUD_ASSET_ACTIONS[number];
export interface CloudAssetAuth extends CloudDiagnoseContext {
  sessionId:string;
  tenantId:string;
  scope:McpScenarioScope;
  tokenExpiresAt:number; // ms
}
export interface CloudAssetJobRequest {
  subject:string;authRevision?:number;
  projects:readonly string[];
  roles:readonly string[];
  expiresAt:string;
  sessionId:string;
  tenantId:string;
  scope:McpScenarioScope;
  project:string;
  assetId:string;
  plan:ControlledPlan;
  timeoutSec:number;
}
export interface CloudAssetExecResult {
  asset:string;exitCode:number|null;timedOut:boolean;stdout:string;stderr:string;truncated:boolean;jobId:string;
}
export interface CloudAssetExecRunner {
  runAsset(input:CloudAssetJobRequest):Promise<CloudAssetExecResult>;
}

export function controlledPolicyOf(asset: ReturnType<typeof resolveComputeAsset>): ControlledCommandPolicy {
  return asset.policy;
}
export const CLOUD_ASSET_QUEUE_BUFFER_SEC=60;
export const CLOUD_ASSET_MAX_WINDOW_MS=190_000;
export const CLOUD_ASSET_MIN_REMAINING_MS=1000;

export function boundedCloudAssetTimeout(value:unknown):number {
  if(value===undefined)return 30;
  if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>120)
    throw new CompanyError('invalid','asset_timeout_invalid');
  return value;
}
export function cloudAssetJobPlan(project:string,assetId:string,scope:McpScenarioScope,plan:unknown):ControlledPlan {
  // Re-resolve trusted target and policy (no queued IP, paths or untrusted shell).
  const asset=resolveComputeAsset(project,assetId,scope);
  const checked=validateControlledPlan(plan,controlledPolicyOf(asset));
  // During rolling upgrades, only the old fixed safe words may exist in queued
  // pipelines. New arbitrary literal searches are gateway-memory-only.
  const historicalWords=new Set(['active','inactive','failed','running','LISTEN','version','sha','ok','ready','Linux','Darwin',
    'pid','ppid','state','port','disk','used','available','priority','bun','node','surreal','sck','paseo','sshd','systemd']);
  if(checked.pipeline.some(p=>p.kind==='grep'&&!historicalWords.has(p.term)))
    throw new CompanyError('forbidden','asset_job_filter_denied');
  return checked;
}
export function cloudAssetAuditAction(args:unknown):'assets'|'exec'|'invalid' {
  const action=args&&typeof args==='object'&&!Array.isArray(args)?(args as {action?:unknown}).action:undefined;
  return action==='assets'||action==='exec'?action:'invalid';
}
export async function runCloudAssetAction(raw:Record<string,unknown>,ctx:CloudAssetAuth,deps:{
  db:Surreal;exec?:CloudAssetExecRunner;now?:()=>number;
  /** Internal-only deadline for the MCP handler's final live grant check. */
  onDeadline?:(expiresAt:number)=>void;
  /** Durable allow audit must succeed before any job is created. */
  beforeExec:(entry:{project:string;asset:string;unit?:string})=>Promise<void>;
}):Promise<unknown>{
  if(!ctx.enabled||!ctx.roles.length||!ctx.sessionId)throw new CompanyError('forbidden','asset_authorization_denied');
  const action=raw.action;
  if(action==='assets'){
    if(Object.keys(raw).some(k=>!['project','action'].includes(k)))throw new CompanyError('invalid','asset_arguments_invalid');
    const project=raw.project===undefined?undefined:projectIdOf(raw.project);
    if(project&&!ctx.projects.includes(project))throw new CompanyError('forbidden','asset_project_denied');
    return {assets:await listComputeAssets(deps.db,ctx.projects,ctx.scope,project)};
  }
  if(action!=='exec'||Object.keys(raw).some(k=>!['project','action','asset','command','timeoutSec'].includes(k)))
    throw new CompanyError('invalid','asset_arguments_invalid');
  const project=projectIdOf(raw.project);
  if(!ctx.projects.includes(project))throw new CompanyError('forbidden','asset_project_denied');
  if(typeof raw.asset!=='string'||! /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.asset))throw new CompanyError('invalid','asset_id_invalid');
  const asset=resolveComputeAsset(project,raw.asset,ctx.scope);
  const timeoutSec=boundedCloudAssetTimeout(raw.timeoutSec);
  // Length check is UTF-8, never character count. Compiler must produce a canonical plan, not shell text.
  if(typeof raw.command!=='string'||!raw.command.trim()||new TextEncoder().encode(raw.command).length>4096||raw.command.includes('\0'))
    throw new CompanyError('invalid','asset_command_invalid');
  const {plan,pipeline}=compileControlledRequest(raw.command,controlledPolicyOf(asset));
  // Only the registered, canonical unit may enter durable audit. Never record
  // raw path, literal, command or fields from an unvalidated request.
  await deps.beforeExec({project,asset:asset.assetId,...(plan.kind==='service-restart'?{unit:plan.unit}:{})});
  if(!deps.exec)throw new CompanyError('not_configured','asset_execution_not_configured');
  const clock=deps.now??Date.now;
  const now=clock(),expiresAt=Math.min(ctx.tokenExpiresAt,now+(timeoutSec+CLOUD_ASSET_QUEUE_BUFFER_SEC)*1000);
  // The requested execution time is a ceiling, not a minimum. A short-lived
  // credential may still authorize a shorter command, never a longer job.
  if(!Number.isFinite(expiresAt)||expiresAt<=now+CLOUD_ASSET_MIN_REMAINING_MS)
    throw new CompanyError('forbidden','asset_authorization_expires');
  deps.onDeadline?.(expiresAt);
  // The queue never sees a private search literal, raw path or pipeline. Only
  // apply the original filters to the already-safe bounded returned projection.
  const result=await deps.exec.runAsset({subject:ctx.subject,...(ctx.authRevision?{authRevision:ctx.authRevision}:{}),projects:[project],roles:[...ctx.roles],sessionId:ctx.sessionId,
    tenantId:ctx.tenantId,scope:ctx.scope,expiresAt:new Date(expiresAt).toISOString(),project,assetId:asset.assetId,
    plan:cloudAssetJobPlan(project,asset.assetId,ctx.scope,{...plan,pipeline:[]}),timeoutSec});
  if(expiresAt<=clock())throw new CompanyError('forbidden','asset_authorization_expires');
  // Defence in depth against old/malformed runner output: filter only the
  // fully redacted text, never use or expose raw log lines or search literals.
  const isLog=plan.kind==='log-tail'||plan.kind==='journal-log';
  const stdout=isLog?redactDiagnosticLog(result.stdout):result.stdout;
  const stderr=isLog?redactDiagnosticLog(result.stderr):result.stderr;
  return {...result,stderr,stdout:pipeline.length?applyControlledPipeline(stdout,pipeline):stdout};
}

/** Diagnostics can expose only enumerated capability prerequisites, never
 * paths or upstream exception messages. */
export function cloudAssetNeedOf(error:unknown):string[]|undefined {
  const e=error as {details?:{need?:unknown}}|null|undefined;
  if(!Array.isArray(e?.details?.need))return undefined;
  const known=new Set(['ssh_trust','restricted_identity','release_metadata','health_url','os_platform','fixed_program','safe_log_source','safe_file_root','isolated_repository','service_restart_privilege']);
  const needs=[...new Set(e.details.need.filter((v):v is string=>typeof v==='string'&&known.has(v)))];
  return needs.length?needs:undefined;
}
