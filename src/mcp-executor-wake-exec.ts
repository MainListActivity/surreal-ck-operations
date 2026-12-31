/** Native consumer for a server-reserved wake. No arbitrary destinations, instructions,
 * script, executable or credentials are accepted from an MCP request or queued job. */
import { RecordId,type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import { mcpAgentSessionAllowed } from './mcp-agent-access.ts';
import { mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes } from './mcp-scopes.ts';
import { parseExecutorWakeChannel,type ExecutorWakeChannel } from './executor-wake-channel.ts';
import { WAKE_JOB_MAX_MS, MCP_EXECUTOR_WAKE_JOB, parseMcpExecutorWakeJobInput, safeWakeResult,
  type McpExecutorWakeJobInput,type WakeResult } from './mcp-bound-jobs.ts';
import { isoDateTimeOf } from './iso-time.ts';

type Channel=Exclude<ExecutorWakeChannel,{kind:'pull_only'}>;
export interface WakeDelivery {
  event:string;taskId:string;version:number;project:string;wakeId:string;at:string;expiresAt:string;
}
export interface WakeExecutionHost {
  runnerId:string;actor:string;jobId?:string;
  deliver(channel:Channel,delivery:WakeDelivery):Promise<WakeResult>;
}
const EVENTS=['dispatch','rework','supplement','next','nudge'];
type Row=Record<string,unknown>;
const meta=(prefix:string,key:string)=>new RecordId('company_meta',prefix+key);
const deny=():never=>{throw new CompanyError('forbidden','wake_authorization_changed');};
const validRunner=(id:string)=>/^native:[a-z0-9][a-z0-9_-]{0,63}$/.test(id);

// May-claim is routing ONLY. Runtime checks repeat under live grants. Do not
// classify an unrelated runner as the target of an absent/malformed registration.
export async function routedWakeRunner(db:Surreal,job:McpExecutorWakeJobInput):Promise<string|undefined>{
  const p=(await mcpPrincipalsOf(db)).find(x=>x.sub===job.executorSub);
  if(!p?.enabled||p.cloudAgent?.identity!=='executor')return undefined;
  const channel=parseExecutorWakeChannel(p.cloudAgent.wakeChannel);
  if(channel.kind!==job.wakeKind)return undefined;
  // Static HTTPS wakeups are delivered only by the cloud backend. Old queued webhooks fail closed.
  return channel.kind==='runner_web_bridge'?channel.runnerId:undefined;
}

// Dedicated server-only call site. No queued argument chooses this mode.
export async function executeCloudWake(raw:unknown,db:Surreal,deliver:(channel:Extract<ExecutorWakeChannel,{kind:'webhook'}>,delivery:WakeDelivery)=>Promise<WakeResult>):Promise<WakeResult>{
  const job=parseMcpExecutorWakeJobInput(raw);
  if(job.wakeKind!=='webhook')return deny();
  return executeWake(raw,db,{runnerId:'cloud:webhook',actor:'mcp:'+job.subject,jobId:job.wakeId,
    deliver:(channel,delivery)=>channel.kind==='webhook'?deliver(channel,delivery):deny()},Date.now,true);
}
export async function executeBoundWake(raw:unknown,db:Surreal,host:WakeExecutionHost|undefined,clock:()=>number=Date.now):Promise<WakeResult>{
  return executeWake(raw,db,host,clock,false);
}
async function executeWake(raw:unknown,db:Surreal,host:WakeExecutionHost|undefined,clock:()=>number,cloud:boolean):Promise<WakeResult>{
  let job:McpExecutorWakeJobInput;
  try{job=parseMcpExecutorWakeJobInput(raw);}catch{throw new CompanyError('invalid','wake_job_invalid');}
  if(!host||(cloud ? host.runnerId!=='cloud:webhook'||job.wakeKind!=='webhook' : !validRunner(host.runnerId)||job.wakeKind!=='runner_web_bridge')||host.jobId!==job.wakeId||host.actor!=='mcp:'+job.subject)return deny();
  const claimHost=host;
  const reservation=meta('dual:wake:',job.wakeId);
  const reject=():never=>deny();
  async function check(mustBeClaimed:boolean):Promise<{channel:Channel;delivery:WakeDelivery}>{
    const sampleStart=performance.now();
    const [ps,coordGrant,execGrant,liveSid,csf,esf,t,r,op,[stamp]]=await Promise.all([
      mcpPrincipalsOf(db),
      db.select<Row>(coordinationRecord('grant',job.subject)),db.select<Row>(coordinationRecord('grant',job.executorSub)),
      mcpAgentSessionAllowed(db,job.subject,job.sessionId),
      db.select<Row>(meta('mcp_agent_revoke:sub:',job.subject)),db.select<Row>(meta('mcp_agent_revoke:sub:',job.executorSub)),
      db.select<Row>(meta('dual:task:',job.taskId)),db.select<Row>(reservation),
      cloud?Promise.resolve(undefined):db.select<Row>(new RecordId('ops_job',job.wakeId)),db.query<[string]>('RETURN <string>time::now();'),
    ]);
    const dbNow=Date.parse(isoDateTimeOf(stamp));
    if(!Number.isFinite(dbNow))throw new CompanyError('forbidden','wake_deadline');
    const coord=ps.find(p=>p.sub===job.subject),target=ps.find(p=>p.sub===job.executorSub);
    const ca=coord?.cloudAgent,ta=target?.cloudAgent;
    if(!coord?.enabled||!target?.enabled||ca?.identity!=='coordinator'||ta?.identity!=='executor'||
      ca.tenantId!==job.tenantId||ta.tenantId!==job.tenantId||
      !cloudAgentScopes(ca).allowedScopes.includes(job.scope)||!cloudAgentScopes(ta).allowedScopes.includes(job.scope)||
      (ta.coordinatorSub&&ta.coordinatorSub!==job.subject)||!liveSid)return reject();
    if(coordGrant?.enabled!==true||coordGrant.subject!==job.subject||
      !Array.isArray(coordGrant.projects)||!coordGrant.projects.includes(job.project)||
      !Array.isArray(coordGrant.roles)||!job.roles.every(role=>(coordGrant.roles as unknown[]).includes(role))||
      execGrant?.enabled!==true||execGrant.subject!==job.executorSub||!Array.isArray(execGrant.projects)||!execGrant.projects.includes(job.project))return reject();
    if(!t||t.kind!=='dual_task'||t.taskId!==job.taskId||t.coordinatorSub!==job.subject||t.project!==job.project||
      t.tenantId!==job.tenantId||t.scope!==job.scope||t.version!==job.version||
      (t.state!=='queued'&&t.state!=='claimed')||(t.lane&&(!Array.isArray(ta.lanes)||!ta.lanes.includes(String(t.lane)))))return reject();
    const lease=t.lease as Row|undefined;
    if((t.target??lease?.sub??t.lastExecutor)!==job.executorSub||
      (t.state==='claimed'&&(!lease||lease.sub!==job.executorSub||typeof lease.expiresAt!=='number'||lease.expiresAt<=dbNow/1000)))return reject();
    if(!r||r.kind!=='dual_wake'||r.stage!=='reserved'||r.wakeId!==job.wakeId||r.taskId!==job.taskId||
      r.version!==job.version||r.executorSub!==job.executorSub||r.subject!==job.subject||r.sessionId!==job.sessionId||
      r.project!==job.project||r.scope!==job.scope||r.tenantId!==job.tenantId||r.wakeKind!==job.wakeKind||
      !EVENTS.includes(String(r.event))||(mustBeClaimed?r.runnerClaim!==claimHost.runnerId:r.runnerClaim!=null))return reject();
    const at=isoDateTimeOf(r.at);
    const opened=Date.parse(at),exp=Date.parse(job.expiresAt);
    const bound=Date.parse(isoDateTimeOf(r.expiresAt)),latched=Date.parse(isoDateTimeOf(r.deliveryStartedAt));
    if(![opened,latched,bound,exp].every(Number.isFinite)||latched<opened||latched>dbNow||opened>dbNow||exp>bound||bound>opened+WAKE_JOB_MAX_MS)
      throw new CompanyError('forbidden','wake_deadline');
    // A claimed task cannot hand the transport a budget beyond its own live lease.
    const leaseDeadline=t.state==='claimed' ? Number(lease?.expiresAt)*1000 : Infinity;
    const deadline=Math.min(bound,exp,opened+WAKE_JOB_MAX_MS,leaseDeadline);
    // Never grant time spent waiting for concurrent authorization/DB reads.
    const remainingMs=Math.max(0,Math.min(deadline-dbNow,WAKE_JOB_MAX_MS)-Math.ceil(performance.now()-sampleStart));
    if(remainingMs<=0)throw new CompanyError('forbidden','wake_deadline');
    // A subject-wide revoke after the reservation also invalidates previously queued work,
    // even after its upstream confirmation clears the barrier for NEW sessions.
    const blocks=(f:Row|undefined,sub:string)=>!!f&&(f.subject!==sub||f.state!=='confirmed'||
      !isoDateTimeOf(f.updatedAt)||Date.parse(isoDateTimeOf(f.updatedAt))>=opened);
    if(blocks(csf,job.subject)||blocks(esf,job.executorSub))return reject();
    if(!cloud&&(!op||op.command!==MCP_EXECUTOR_WAKE_JOB||op.actor_kind!=='agent'||op.actor!==claimHost.actor||op.state!=='running'||op.runner!==claimHost.runnerId))return reject();
    const channel=parseExecutorWakeChannel(ta.wakeChannel);
    if(channel.kind==='pull_only'||channel.kind!==job.wakeKind||
      (channel.kind==='runner_web_bridge'?channel.runnerId:'cloud:webhook')!==claimHost.runnerId)return reject();
    return {channel,delivery:{event:String(r.event),taskId:job.taskId,version:job.version,
      project:job.project,wakeId:job.wakeId,at,expiresAt:new Date(clock()+remainingMs).toISOString()}};
  }
  try{
    const first=await check(false);
    const [claimed]=await db.query<[Row[]]>(
      "UPDATE $reservation SET runnerClaim=$runner,runnerClaimAt=time::now() WHERE kind='dual_wake' AND wakeId=$wakeId AND stage='reserved' AND runnerClaim=NONE RETURN AFTER;",
      {reservation,runner:claimHost.runnerId,wakeId:job.wakeId});
    if(claimed?.length!==1)return deny();
    const final=await check(true);
    if(JSON.stringify(first.channel)!==JSON.stringify(final.channel))return deny();
    return safeWakeResult(await claimHost.deliver(final.channel,final.delivery));
  }catch(error){
    if(error instanceof CompanyError&&error.code==='forbidden')throw new CompanyError('forbidden',error.message==='wake_deadline'?'wake_deadline':'wake_authorization_changed');
    throw new CompanyError('upstream_error','wake_execution_refused');
  }
}
