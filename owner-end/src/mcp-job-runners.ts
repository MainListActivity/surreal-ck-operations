/**
 * VPS Bun 入口注入的 MCP 执行器：经 ops_job 把固定动作交给 Mac 原生执行端。
 *
 * Worker / 未 install 时 McpDeps 不带 runner → 工具 fail-closed（not_configured）。
 * 本模块只依赖 jobs 与契约解析，不引入 broker/origin/child_process。
 *
 * v0.13.154：verify_auth 经 ECDH 短效密封交付——私钥只留本进程内存，作业库无明文 ticket。
 */
import { executeCloudWake } from '../../src/mcp-executor-wake-exec.ts';
import type { McpEventsHost } from './mcp-events-host.ts';
import { RecordId,type Surreal } from 'surrealdb';
import { isoDateTimeOf } from '../../src/iso-time.ts';
import { CompanyError } from '../../src/core-errors.ts';
import {
  MCP_CLOUD_DIAGNOSE_JOB,
  MCP_CLOUD_ASSET_JOB, MCP_EXECUTOR_WAKE_JOB,WAKE_JOB_MAX_MS,parseMcpExecutorWakeJobInput,safeWakeResult,type ExecutorWakeRunner,
  MCP_DEVICE_VERIFY_JOB,
  MCP_VERIFY_AUTH_JOB,
  mcpBoundJobResultAuditSafe,
} from '../../src/mcp-bound-jobs.ts';
import { parseMcpCloudAssetJobInput } from '../../src/mcp-bound-jobs.ts';
import { CLOUD_ASSET_MIN_REMAINING_MS, type CloudDiagnoseRunner, type CloudAssetExecRunner } from '../../src/mcp-cloud-diagnose.ts';
import { deviceVerifyEvidenceSafe, type DeviceVerifyRunner } from '../../src/mcp-device-verify.ts';
import { createMcpTicketSealKeypair, isMcpSealedTicket } from '../../src/mcp-ticket-seal.ts';
import type { VerifyAuthTicketRunner } from '../../src/mcp-verify-auth-ticket.ts';
import { enqueueJob, scrubJobResult, waitForJob, jobFailure, JOB_WAIT_MS } from './jobs.ts';

export interface McpJobRunnerDeps {
  /** 每次调用取网关库会话（与 MCP 请求同源）。 */
  db: () => Promise<Surreal>;
  cloudWebhook?:McpEventsHost['staticWebhook'];
  waitMs?: number;
  now?: () => Date;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CompanyError('upstream_error', '执行端返回结果形态异常', true);
  }
  return value as Record<string, unknown>;
}

async function runBoundJob(
  deps: McpJobRunnerDeps,
  command: string,
  input: Record<string, unknown>,
  subject: string,
): Promise<{ jobId: string; result: unknown }> {
  const wake=command===MCP_EXECUTOR_WAKE_JOB;
  const clock=wake?()=>performance.now():()=>(deps.now?.()??new Date()).getTime();
  let assetDeadline=command===MCP_CLOUD_ASSET_JOB?Date.parse(String(input.expiresAt)):undefined;
  const db = await deps.db();
  try{
    let wakeCreatedAt:Date|undefined;
    if(wake){
      const sampleStart=clock();
      const [stamp]=await db.query<[string]>('RETURN <string>time::now();');
      const dbNow=Date.parse(isoDateTimeOf(stamp)),remainingMs=Date.parse(String(input.expiresAt))-dbNow;
      if(!Number.isFinite(remainingMs)||remainingMs<=0||remainingMs>WAKE_JOB_MAX_MS)throw new CompanyError('forbidden','wake_deadline');
      assetDeadline=sampleStart+remainingMs;
      if(assetDeadline<=clock())throw new CompanyError('forbidden','wake_deadline');
      wakeCreatedAt=new Date(dbNow);
    }else if(assetDeadline!==undefined&&(!Number.isFinite(assetDeadline)||assetDeadline<=clock()+CLOUD_ASSET_MIN_REMAINING_MS))
      throw new CompanyError('forbidden','asset_authorization_expires');
    const jobId = await enqueueJob(db, {
      command,
      input,
      actorKind: 'agent',
      actor: `mcp:${subject}`.slice(0, 200),
    }, wakeCreatedAt??deps.now?.(),wake?String(input.wakeId):undefined);
    // Include actual queue and DB connection/enqueue time, not a fresh
    // timeout window counted from a successful enqueue.
    const waitMs=assetDeadline===undefined?(deps.waitMs??JOB_WAIT_MS):
      Math.max(0,Math.min(deps.waitMs??Infinity,assetDeadline-clock()));
    const outcome = await waitForJob(db, jobId, waitMs, assetDeadline!==undefined);
    if (outcome.state === 'pending' || (assetDeadline!==undefined && clock()>=assetDeadline)) {
      if(command===MCP_EXECUTOR_WAKE_JOB)await db.query("UPDATE $job SET state='error', error='temporarily_unavailable: wake_wait_timeout',finished_at=time::now() WHERE state='queued';",{job:new RecordId('ops_job',jobId)}).catch(()=>undefined);
      if(command===MCP_CLOUD_ASSET_JOB)await db.query("UPDATE ONLY $job SET state='error', error='temporarily_unavailable: asset_wait_timeout',finished_at=time::now() WHERE state='queued';",{job:new RecordId('ops_job',jobId)}).catch(()=>undefined);
      throw new CompanyError('temporarily_unavailable', wake?'wake_wait_timeout':'执行端未在时限内完成 MCP 绑定作业', true, {
        need: ['native-runner', command], jobId,
      });
    }
    if (outcome.state === 'error') throw jobFailure(outcome);
    return { jobId, result: outcome.result };
  }finally{if(command===MCP_CLOUD_ASSET_JOB||command===MCP_EXECUTOR_WAKE_JOB)await db.close().catch(()=>undefined);}
}

/** 构造可注入 McpDeps 的真实执行器（verify_auth / cloud_diagnose / device_verify）。 */
export function createMcpJobRunners(deps: McpJobRunnerDeps): {
  verifyAuthTicket: VerifyAuthTicketRunner;
  cloudDiagnose: CloudDiagnoseRunner;
  executorWake: ExecutorWakeRunner;
  cloudAssetExec: CloudAssetExecRunner;
  deviceVerify: DeviceVerifyRunner;
} {
  return {
    executorWake:{async run(input){
      const job=parseMcpExecutorWakeJobInput(input);
      if(job.wakeKind==='webhook'){
        if(!deps.cloudWebhook)throw new CompanyError('not_configured','webhook_unavailable');
        const db=await deps.db();
        try{return await executeCloudWake(job,db,(channel,delivery)=>deps.cloudWebhook!(channel,delivery,delivery.expiresAt));}
        finally{await db.close().catch(()=>undefined);}
      }
      const {result}=await runBoundJob(deps,MCP_EXECUTOR_WAKE_JOB,job as unknown as Record<string,unknown>,job.subject);
      return safeWakeResult(result);
    }},
    verifyAuthTicket: {
      async issue(input) {
        // expiresAt：短效作业授权窗（默认 2 分钟），执行端交付前再核 grant。
        const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + 120_000).toISOString();
        // 短效密封：私钥只在本闭包/进程内存，作业 input 仅带公钥。
        const keypair = createMcpTicketSealKeypair();
        try {
          const { jobId, result } = await runBoundJob(deps, MCP_VERIFY_AUTH_JOB, {
            subject: input.subject,
            projects: [input.project],
            roles: [...input.roles],
            expiresAt,
            project: input.project,
            alias: input.alias,
            deliverySeal: keypair.seal,
            ...(input.env ? { env: input.env } : {}),
          }, input.subject);
          const row = asRecord(result);
          // 硬拒绝明文回落：执行端必须只交 sealedTicket。
          if (typeof row.ticket === 'string' && row.ticket) {
            throw new CompanyError('forbidden', '执行端回落明文票据，拒绝交付');
          }
          const sealed = row.sealedTicket;
          if (!isMcpSealedTicket(sealed)) {
            throw new CompanyError('forbidden', '签发结果缺少合法密封票据，拒绝交付');
          }
          const ticket = keypair.open(sealed);
          const username = row.username;
          const exp = row.expiresAt;
          const env = row.env;
          if (typeof ticket !== 'string' || !ticket) {
            throw new CompanyError('forbidden', '签发结果缺少合法票据，拒绝交付');
          }
          if (typeof username !== 'string' || !username) {
            throw new CompanyError('forbidden', '签发结果缺少 username，拒绝交付');
          }
          if (typeof exp !== 'string' || !exp) {
            throw new CompanyError('forbidden', '签发结果缺少 expiresAt，拒绝交付');
          }
          // 打开后立即剥除作业中的密封密文与任何残留。
          const db = await deps.db();
          await scrubJobResult(db, jobId, mcpBoundJobResultAuditSafe(MCP_VERIFY_AUTH_JOB, row));
          return {
            env: typeof env === 'string' && env ? env : (input.env ?? 'production'),
            username,
            expiresAt: exp,
            ticket,
            ...(row.accountResult === 'created' || row.accountResult === 'repaired' || row.accountResult === 'exists'
              ? { accountResult: row.accountResult }
              : {}),
            ...(typeof row.limitations === 'string' ? { limitations: row.limitations } : {}),
            ...(typeof row.renewal === 'string' ? { renewal: row.renewal } : {}),
          };
        } finally {
          keypair.dispose();
        }
      },
    },
    cloudDiagnose: {
      async run(input) {
        const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + 120_000).toISOString();
        const { result } = await runBoundJob(deps, MCP_CLOUD_DIAGNOSE_JOB, {
          subject: input.subject,
          projects: [input.project],
          roles: [...input.roles],
          expiresAt,
          project: input.project,
          action: input.action,
          opsTool: input.opsTool,
          args: input.args,
          ...(input.env ? { env: input.env } : {}),
        }, input.subject);
        const row = asRecord(result);
        return {
          env: typeof row.env === 'string' && row.env ? row.env : (input.env ?? 'production'),
          summary: row.summary ?? row,
          status: row.status === 'unknown' ? 'unknown' : 'ok',
        };
      },
    },
    cloudAssetExec: {
      async runAsset(input) {
        const job=parseMcpCloudAssetJobInput(input);
        const {jobId,result}=await runBoundJob(deps,MCP_CLOUD_ASSET_JOB,job as unknown as Record<string,unknown>,job.subject);
        const row=asRecord(result);
        if(row.asset!==job.assetId||(row.exitCode!==null&&(typeof row.exitCode!=='number'||!Number.isInteger(row.exitCode)))||
          typeof row.timedOut!=='boolean'||typeof row.truncated!=='boolean'||typeof row.stdout!=='string'||typeof row.stderr!=='string')
          throw new CompanyError('upstream_error','asset_result_invalid');
        return {asset:job.assetId,exitCode:row.exitCode as number|null,timedOut:row.timedOut,stdout:row.stdout,stderr:row.stderr,truncated:row.truncated,jobId};
      },
    },
    // v0.13.157：隔离设备验证。发布源与设备由执行端从 company_meta 重读，VPS 侧只做透传与结果形态校验。
    deviceVerify: {
      async run(input) {
        const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + 120_000).toISOString();
        const { result } = await runBoundJob(deps, MCP_DEVICE_VERIFY_JOB, {
          subject: input.subject,
          projects: [input.project],
          roles: [...input.roles],
          expiresAt,
          project: input.project,
          action: input.action,
          ...(input.env ? { env: input.env } : {}),
        }, input.subject);
        const row = asRecord(result);
        const status = row.status === 'verified' || row.status === 'pending' || row.status === 'unknown'
          ? row.status
          : 'pending';
        // 证据形状在 VPS 侧再收紧一次：执行端若回传了截图/秘密等字段，这里直接剥掉。
        return {
          env: typeof row.env === 'string' && row.env ? row.env : (input.env ?? 'production'),
          status,
          evidence: deviceVerifyEvidenceSafe(row.evidence),
        };
      },
    },
  };
}
