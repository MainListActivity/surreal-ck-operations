/**
 * Mac 原生执行端：承接 mcp.verify_auth.issue / mcp.cloud_diagnose.run。
 *
 * 复用 OpsBroker 的 ensure/login 与只读 origin/health/release 路径，但不走员工租约 opsScope：
 * 项目/岗位/时效以作业内不可伪造绑定为准，并在交付前再次读取 MCP 主体与 grant。
 * 仅由 runner/company.ts 引入；不得进入 Worker 依赖图。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { ROLES, type OpsScope, type Principal, type Role } from './contracts.ts';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import {
  MCP_CLOUD_DIAGNOSE_JOB,
  MCP_CLOUD_ASSET_JOB,
  parseMcpCloudAssetJobInput,
  MCP_DEVICE_VERIFY_JOB,
  MCP_VERIFY_AUTH_JOB,
  mcpBoundAuthAlive,
  parseMcpCloudDiagnoseJobInput,
  parseMcpDeviceVerifyJobInput,
  parseMcpVerifyAuthJobInput,
  type McpBoundAuth,
} from './mcp-bound-jobs.ts';
import { MCP_GRANT_SUBJECT_PREFIX, mcpGrantStatusOf, mcpGrantsOf } from './mcp-grants.ts';
import { mcpPrincipalsOf } from './mcp-principals.ts';
import { sealMcpTicket } from './mcp-ticket-seal.ts';
import { verifyAuthConfigOf } from './mcp-verify-auth-ticket.ts';
import {
  DEVICE_VERIFY_ACTION_NAMES,
  deviceVerifyConfigOf,
  deviceVerifyEvidenceSafe,
  type DeviceVerifyRelease,
  type DeviceVerifyRunner,
} from './mcp-device-verify.ts';
import type { OpsBroker } from './ops/broker.ts';
import { clip, redactText } from './ops/redact.ts';
import { audit } from './command-guard.ts';
import { boundEpochAllowed } from './mcp-agent-enabled.ts';
import { mcpAgentSessionAllowed } from './mcp-agent-access.ts';
import { cloudAgentScopes } from './mcp-scopes.ts';
import { resolveComputeAsset } from './cloud/compute-assets.ts';
import { controlledPolicyOf, cloudAssetJobPlan, cloudAssetNeedOf, CLOUD_ASSET_MAX_WINDOW_MS, CLOUD_ASSET_MIN_REMAINING_MS, type CloudAssetJobRequest } from './mcp-cloud-diagnose.ts';
import type { ControlledCommandPolicy,ControlledPlan } from './cloud/controlled-command.ts';



export interface McpBoundExecDeps {
  db: Surreal;
  ops: Pick<OpsBroker, 'mcpBoundCall'>;
  /**
   * v0.13.157：受控隔离设备代理。未注入即如实 not_configured；
   * 实现必须真实下载/安装/启动/登录并回传实测版本与摘要，不得仿真或伪造。
   */
  device?: DeviceVerifyRunner['run'];
  now?: () => number;
  assetExec?: {
    runnerId:string;
    actor:string;
    jobId?:string;
    execute(asset:ReturnType<typeof resolveComputeAsset>,policy:ControlledCommandPolicy,plan:ControlledPlan,timeoutSec:number):Promise<{
      exitCode:number|null;timedOut:boolean;stdout:string;stderr:string;truncated:boolean;
    }>;
  };
}

function fail(code: 'invalid' | 'forbidden' | 'not_configured' | 'upstream_error', message: string, details?: Record<string, unknown>): never {
  throw new CompanyError(code, message, code === 'upstream_error', details);
}

/** 交付前重读主体 + 协调 grant；停用/撤销/过期/越权一律拒绝。 */
export async function assertMcpBoundStillAuthorized(
  db: Surreal,
  auth: McpBoundAuth,
  project: string,
  now = Date.now(),
): Promise<{ role: Role }> {
  if (!await boundEpochAllowed(db,auth.subject,auth.authRevision))fail('forbidden','作业授权代次已失效');
  if (!mcpBoundAuthAlive(auth, now)) fail('forbidden', '授权已过期，拒绝交付');
  const principals = await mcpPrincipalsOf(db);
  const principal = principals.find((item) => item.sub === auth.subject);
  if (!principal || !principal.enabled) fail('forbidden', '主体已停用或不存在');

  // 独立 mcp-grant 主体：再核 mcp_grants 行的 active（过期/撤销立即拒绝交付）。
  if (auth.subject.startsWith(MCP_GRANT_SUBJECT_PREFIX)) {
    const grants = await mcpGrantsOf(db);
    const grant = grants.find((item) => item.subject === auth.subject);
    if (!grant || mcpGrantStatusOf(grant, now) !== 'active') {
      fail('forbidden', '独立授权已撤销或过期，拒绝交付');
    }
    if (!grant.projects.includes(project)) fail('forbidden', '项目不在当前授权范围内');
    const liveRoles = auth.roles.filter((role) => grant.roles.includes(role) && (ROLES as readonly string[]).includes(role)) as Role[];
    if (!liveRoles.length) fail('forbidden', '岗位授权已失效');
    return { role: liveRoles[0]! };
  }

  const raw = await db.select<Record<string, unknown>>(coordinationRecord('grant', auth.subject));
  if (!raw || raw.enabled !== true || raw.subject !== auth.subject) {
    fail('forbidden', '项目授权已撤销或不存在');
  }
  const listOf = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? value as string[] : undefined;
  const projects = listOf(raw.projects);
  const roles = listOf(raw.roles);
  if (!projects || !roles) fail('forbidden', '授权范围不完整');
  if (!projects.includes(project)) fail('forbidden', '项目不在当前授权范围内');
  // 作业绑定的 roles 必须仍是现存 grant 的子集；取交集中第一个合法岗位。
  const liveRoles = auth.roles.filter((role) => roles.includes(role) && (ROLES as readonly string[]).includes(role)) as Role[];
  if (!liveRoles.length) fail('forbidden', '岗位授权已失效');
  return { role: liveRoles[0]! };
}

async function assertMcpAssetAuthorized(deps:McpBoundExecDeps,job:CloudAssetJobRequest,now:number){
  await assertMcpBoundStillAuthorized(deps.db,job,job.project,now);
  const actor=deps.assetExec;
  if(!actor||actor.actor!==`mcp:${job.subject}`)fail('forbidden','asset_actor_mismatch');
  const principal=(await mcpPrincipalsOf(deps.db)).find(p=>p.sub===job.subject);
  if(!principal?.enabled||!principal.cloudAgent||
      !['coordinator','executor'].includes(principal.cloudAgent.identity??'')||
      principal.cloudAgent.tenantId!==job.tenantId||
      !cloudAgentScopes(principal.cloudAgent).allowedScopes.includes(job.scope)||
      !await mcpAgentSessionAllowed(deps.db,job.subject,job.sessionId,job.authRevision??0))
    fail('forbidden','asset_session_denied');
  const asset=resolveComputeAsset(job.project,job.assetId,job.scope);
  if(asset.target.nodeId!==actor.runnerId)fail('forbidden','asset_runner_mismatch');
  return asset;
}

async function executeMcpAssetJob(input:Record<string,unknown>,deps:McpBoundExecDeps):Promise<unknown>{
  const actor=deps.assetExec;
  if(!actor)fail('not_configured','asset_executor_not_configured');
  let approved:{project:string;asset:string;unit?:string}|undefined;
  let exitCode:number|null=null;
  const started=performance.now();
  const auditStage=async(outcome:'ok'|'denied'|'error',reason:string)=>{
    const safeActor=/^mcp:[A-Za-z0-9:_-]{3,190}$/.test(actor.actor)?actor.actor:'mcp:invalid-subject';
    const jobId=actor.jobId&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(actor.jobId)?actor.jobId:undefined;
    const durationMs=Math.max(0,Math.round(performance.now()-started));
    const metadata={action:'exec',...(approved??{}),...(jobId?{jobId}:{}),exitCode,durationMs};
    // Existing append-only ops_audit stores argument digests; the bounded
    // summary is the readable audit projection. Only validated registry data.
    await audit(deps.db,{actorKind:'agent',actor:safeActor,command:'mcp.cloud_diagnose',args:metadata,outcome,
      reason:'mcp:asset:runner:'+reason,summary:'asset exec runner '+reason+
        (approved?` project=${approved.project} asset=${approved.asset}${approved.unit?' unit='+approved.unit:''}`:'')+
        ` exitCode=${exitCode===null?'null':exitCode} durationMs=${durationMs}`});
  };
  try{
    const job=parseMcpCloudAssetJobInput(input);
    const now=deps.now?.()??Date.now();
    const expires=Date.parse(job.expiresAt);
    if(expires>now+CLOUD_ASSET_MAX_WINDOW_MS||expires<=now+CLOUD_ASSET_MIN_REMAINING_MS)fail('forbidden','asset_job_deadline');
    const asset=await assertMcpAssetAuthorized(deps,job,now);
    // Verify canonical argv plan again under the current policy.
    const plan=cloudAssetJobPlan(job.project,job.assetId,job.scope,job.plan);
    approved={project:job.project,asset:job.assetId,...(plan.kind==='service-restart'?{unit:plan.unit}:{})};
    await auditStage('ok','authorized');
    // Authority might change during a potentially slow database/audit write.
    const liveAsset=await assertMcpAssetAuthorized(deps,job,deps.now?.()??Date.now());
    const livePlan=cloudAssetJobPlan(job.project,job.assetId,job.scope,plan);
    // A changed binding cannot redirect an already-authorized command
    // between audit and actual execution.
    if(JSON.stringify(liveAsset)!==JSON.stringify(asset))fail('forbidden','asset_policy_changed');
    // Compute the final ceiling after re-authorization and policy validation,
    // immediately before execution. Floor so queue delay never expands it.
    const remainingMs=expires-(deps.now?.()??Date.now());
    if(remainingMs<=CLOUD_ASSET_MIN_REMAINING_MS)fail('forbidden','asset_job_deadline');
    const effectiveTimeoutSec=Math.min(job.timeoutSec,Math.floor(remainingMs/1000));
    const result=await actor.execute(liveAsset,controlledPolicyOf(liveAsset),livePlan,effectiveTimeoutSec);
    if(typeof result.exitCode==='number'&&Number.isSafeInteger(result.exitCode))exitCode=result.exitCode;
    const after=await assertMcpAssetAuthorized(deps,job,deps.now?.()??Date.now());
    cloudAssetJobPlan(job.project,job.assetId,job.scope,livePlan);
    if(JSON.stringify(after)!==JSON.stringify(liveAsset))fail('forbidden','asset_policy_changed');
    if(expires<=(deps.now?.()??Date.now()))fail('forbidden','asset_job_deadline');
    await auditStage(result.exitCode===0&&!result.timedOut?'ok':'error',result.exitCode===0&&!result.timedOut?'completed':'failed');
    if(!await boundEpochAllowed(deps.db,job.subject,job.authRevision))fail('forbidden','asset_session_denied');
    if(expires<=(deps.now?.()??Date.now()))fail('forbidden','asset_job_deadline');
    return {asset:asset.assetId,...result};
  }catch(error){
    const code=error instanceof CompanyError&&['invalid','forbidden','not_configured','upstream_error'].includes(error.code)?error.code:'upstream_error';
    // An authenticated restart may be refused by the OS. Keep only a bounded
    // numeric process exit observation; never its stderr/exception text.
    const observed=error instanceof CompanyError&&error.details&&typeof error.details==='object'
      ?(error.details as {exitCode?:unknown}).exitCode:undefined;
    if(typeof observed==='number'&&Number.isSafeInteger(observed)&&observed>=0&&observed<=255)exitCode=observed;
    await auditStage(code==='forbidden'||code==='invalid'?'denied':'error',code).catch(()=>undefined);
    // Runtime error text or arbitrary command content must never become job/audit output.
    throw new CompanyError(code as 'invalid'|'forbidden'|'not_configured'|'upstream_error','asset_execution_'+code,false,code==='not_configured'?{need:cloudAssetNeedOf(error)}:undefined);
  }
}

/**
 * 执行一个 MCP 绑定作业。调用方（OpsJobRunner）负责写回；本函数不得把票据写入除返回值以外的持久层。
 */
export async function executeMcpBoundJob(
  command: string,
  input: Record<string, unknown>,
  deps: McpBoundExecDeps,
): Promise<unknown> {
  const now = deps.now?.() ?? Date.now();
  if(command===MCP_CLOUD_ASSET_JOB)return executeMcpAssetJob(input,deps);
  if (command === MCP_VERIFY_AUTH_JOB) {
    const job = parseMcpVerifyAuthJobInput(input);
    const { role } = await assertMcpBoundStillAuthorized(deps.db, job, job.project, now);
    // 配置映射再核：防止作业入队后老板 clear 了合成别名仍签发。
    const config = await verifyAuthConfigOf(deps.db);
    const mapping = config.projects[job.project];
    if (!mapping || mapping.alias !== job.alias) {
      fail('not_configured', '项目合成验证账号映射已变更或缺失', {
        need: ['mcp.verify_auth.set', 'alias 须以 MCP_SYNTH_ 开头'],
        project: job.project,
      });
    }
    if (mapping.env && job.env && mapping.env !== job.env) {
      fail('forbidden', '请求环境与项目合成账号配置不一致');
    }
    const issued = await deps.ops.mcpBoundCall({
      project: job.project,
      env: job.env ?? mapping.env,
      role,
      subject: job.subject,
      tool: 'ops_login',
      args: { alias: job.alias },
      ensureFirst: true,
    });
    // 交付前再核一次：只读 ensure/login 已发生时，撤销后仍不得交付票据。
    await assertMcpBoundStillAuthorized(deps.db, job, job.project, deps.now?.() ?? Date.now());
    if (!issued || typeof issued !== 'object' || Array.isArray(issued)) {
      fail('upstream_error', '签发结果形态异常');
    }
    const row = issued as Record<string, unknown>;
    const ticket = row.ticket;
    if (typeof ticket !== 'string' || !ticket) fail('forbidden', '签发结果缺少合法票据，拒绝交付');
    // 密封后落库：普通 ops_job.result 永不含明文 ticket。
    const sealedTicket = sealMcpTicket(ticket, job.deliverySeal);
    const { ticket: _drop, ...rest } = row;
    return { ...rest, sealedTicket };
  }
  if (command === MCP_CLOUD_DIAGNOSE_JOB) {
    const job = parseMcpCloudDiagnoseJobInput(input);
    const { role } = await assertMcpBoundStillAuthorized(deps.db, job, job.project, now);
    const summary = await deps.ops.mcpBoundCall({
      project: job.project,
      env: job.env,
      role,
      subject: job.subject,
      tool: job.opsTool,
      args: job.args,
    });
    await assertMcpBoundStillAuthorized(deps.db, job, job.project, deps.now?.() ?? Date.now());
    return {
      env: typeof summary === 'object' && summary && 'env' in summary && typeof (summary as { env?: unknown }).env === 'string'
        ? (summary as { env: string }).env
        : (job.env ?? 'production'),
      summary: (typeof summary === 'object' && summary && 'summary' in summary)
        ? (summary as { summary: unknown }).summary
        : summary,
      status: 'ok' as const,
    };
  }
  if (command === MCP_DEVICE_VERIFY_JOB) {
    const job = parseMcpDeviceVerifyJobInput(input);
    const { role } = await assertMcpBoundStillAuthorized(deps.db, job, job.project, now);
    // 发布源/摘要/隔离设备一律执行端重读，不信任作业入队时的快照（防止中途被改）。
    const config = await deviceVerifyConfigOf(deps.db);
    const mapping = config.projects[job.project];
    if (!mapping) {
      fail('not_configured', '项目设备验证配置已变更或缺失', {
        need: ['mcp.device_verify.set'],
        project: job.project,
      });
    }
    if (mapping.env && job.env && mapping.env !== job.env) {
      fail('forbidden', '请求环境与项目设备验证配置不一致');
    }
    if (!deps.device) {
      fail('not_configured', '当前执行端未接入受控隔离设备代理，无法真实执行设备验证', {
        need: ['device_agent', 'OpsBroker.deviceVerify'],
        project: job.project,
        action: job.action,
      });
    }
    let issued: Awaited<ReturnType<NonNullable<McpBoundExecDeps['device']>>>;
    try {
      issued = await deps.device({
        project: job.project,
        env: job.env ?? mapping.env,
        action: job.action,
        release: mapping.release,
        device: mapping.device,
        subject: job.subject,
        roles: job.roles,
      });
    } catch (error) {
      if (error instanceof CompanyError
        && (error.code === 'not_configured' || error.code === 'forbidden' || error.code === 'invalid')) throw error;
      fail('upstream_error', `设备验证执行端不可用：${clip(redactText(String((error as Error)?.message ?? error)), 200)}`, {
        action: job.action,
        project: job.project,
      });
    }
    // 交付前再核：真实设备动作已发生后撤销/过期也不得把证据当作本轮有效。
    await assertMcpBoundStillAuthorized(deps.db, job, job.project, deps.now?.() ?? Date.now());
    if (!issued || typeof issued !== 'object' || Array.isArray(issued)) {
      fail('upstream_error', '设备验证结果形态异常');
    }
    const row = issued as { env?: unknown; status?: unknown; evidence?: unknown };
    // 实测与服务端固定发布源一致才允许 verified；否则如实 pending（不伪造通过）。
    const evidence = deviceVerifyEvidenceSafe(row.evidence);
    const status = row.status === 'verified'
      && evidence.observedVersion === mapping.release.version
      && evidence.observedSha256 === mapping.release.sha256
      ? ('verified' as const)
      : (row.status === 'pending' || row.status === 'unknown' ? row.status : 'pending');
    return {
      env: typeof row.env === 'string' && row.env ? row.env : (job.env ?? mapping.env ?? 'production'),
      status,
      evidence,
      observed: {
        version: evidence.observedVersion ?? null,
        sha256: evidence.observedSha256 ?? null,
        expectedVersion: mapping.release.version,
        expectedSha256: mapping.release.sha256,
      },
      action: job.action,
      actions: [...DEVICE_VERIFY_ACTION_NAMES],
      release: { version: mapping.release.version, sha256: mapping.release.sha256 } as DeviceVerifyRelease,
      device: { deviceId: mapping.device.deviceId, isolation: 'dedicated_test' as const },
    };
  }
  fail('invalid', `未知 MCP 绑定命令 ${clip(redactText(command), 80)}`);
}

/** 构造合成 OpsScope：仅用于 broker 角色门与会话隔离键，不代表真实员工租约。 */
export function mcpSyntheticScope(project: string, subject: string, role: Role): OpsScope {
  const actor: Principal = {
    employeeId: `mcp:${subject}`.slice(0, 200),
    role,
    capabilities: ['execute'],
  };
  return {
    actor,
    taskId: `mcp-bound:${project}`.slice(0, 200),
    project,
    leaseFence: 0,
  };
}

/** 审计用固定 task 记录 id（允许悬空引用）；避免写入真实任务行。 */
export const MCP_BOUND_AUDIT_TASK = new RecordId('task', 'mcp-bound');
