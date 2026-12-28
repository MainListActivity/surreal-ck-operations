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

export interface McpBoundExecDeps {
  db: Surreal;
  ops: Pick<OpsBroker, 'mcpBoundCall'>;
  /**
   * v0.13.155：受控隔离设备代理。未注入即如实 not_configured；
   * 实现必须真实下载/安装/启动/登录并回传实测版本与摘要，不得仿真或伪造。
   */
  device?: DeviceVerifyRunner['run'];
  now?: () => number;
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

/**
 * 执行一个 MCP 绑定作业。调用方（OpsJobRunner）负责写回；本函数不得把票据写入除返回值以外的持久层。
 */
export async function executeMcpBoundJob(
  command: string,
  input: Record<string, unknown>,
  deps: McpBoundExecDeps,
): Promise<unknown> {
  const now = deps.now?.() ?? Date.now();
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
