/** Cloud-only consumer for a server-reserved static HTTPS wake. No arbitrary destinations, instructions,
 * script, executable or credentials are accepted from an MCP request or queued job. */
import { RecordId,type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import { mcpAgentSessionAllowed } from './mcp-agent-access.ts';
import { mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes } from './mcp-scopes.ts';
import { parseExecutorWakeChannel,type ExecutorWakeChannel } from './executor-wake-channel.ts';
import { WAKE_JOB_MAX_MS, parseMcpExecutorWakeJobInput, safeWakeResult,
  type McpExecutorWakeJobInput,type WakeResult } from './mcp-bound-jobs.ts';
import { isoDateTimeOf } from './iso-time.ts';

type Channel=Extract<ExecutorWakeChannel,{kind:'webhook'}>;
export interface WakeDelivery {
  event:string;taskId:string;version:number;project:string;wakeId:string;at:string;expiresAt:string;
}
const EVENTS=['dispatch','rework','supplement','next','nudge'];
type Row=Record<string,unknown>;
const meta=(prefix:string,key:string)=>new RecordId('company_meta',prefix+key);
const deny=():never=>{throw new CompanyError('forbidden','wake_authorization_changed');};

// Dedicated cloud call site. No native runner or queued job can select this delivery.
export async function executeCloudWake(raw:unknown,db:Surreal,deliver:(channel:Channel,delivery:WakeDelivery)=>Promise<WakeResult>):Promise<WakeResult>{
  let job:McpExecutorWakeJobInput;
  try{job=parseMcpExecutorWakeJobInput(raw);}catch{throw new CompanyError('invalid','wake_job_invalid');}
  const cloudClaim='cloud:webhook';
  const reservation=meta('dual:wake:',job.wakeId);
  const reject=():never=>deny();
  async function check(mustBeClaimed:boolean):Promise<{channel:Channel;delivery:WakeDelivery}>{
    const sampleStart=performance.now();
    const [ps,coordGrant,execGrant,liveSid,csf,esf,t,r,[stamp]]=await Promise.all([
      mcpPrincipalsOf(db),
      db.select<Row>(coordinationRecord('grant',job.subject)),db.select<Row>(coordinationRecord('grant',job.executorSub)),
      mcpAgentSessionAllowed(db,job.subject,job.sessionId,job.authRevision??0),
      db.select<Row>(meta('mcp_agent_revoke:sub:',job.subject)),db.select<Row>(meta('mcp_agent_revoke:sub:',job.executorSub)),
      db.select<Row>(meta('dual:task:',job.taskId)),db.select<Row>(reservation),
      db.query<[string]>('RETURN <string>time::now();'),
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
      !EVENTS.includes(String(r.event))||(mustBeClaimed?r.runnerClaim!==cloudClaim:r.runnerClaim!=null))return reject();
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
    const channel=parseExecutorWakeChannel(ta.wakeChannel);
    if(channel.kind!=='webhook')return reject();
    return {channel,delivery:{event:String(r.event),taskId:job.taskId,version:job.version,
      project:job.project,wakeId:job.wakeId,at,expiresAt:new Date(Date.now()+remainingMs).toISOString()}};
  }
  try{
    const first=await check(false);
    const [claimed]=await db.query<[Row[]]>(
      "UPDATE $reservation SET runnerClaim=$runner,runnerClaimAt=time::now() WHERE kind='dual_wake' AND wakeId=$wakeId AND stage='reserved' AND runnerClaim=NONE RETURN AFTER;",
      {reservation,runner:cloudClaim,wakeId:job.wakeId});
    if(claimed?.length!==1)return deny();
    const final=await check(true);
    if(JSON.stringify(first.channel)!==JSON.stringify(final.channel))return deny();
    return safeWakeResult(await deliver(final.channel,final.delivery));
  }catch(error){
    if(error instanceof CompanyError&&error.code==='forbidden')throw new CompanyError('forbidden',error.message==='wake_deadline'?'wake_deadline':'wake_authorization_changed');
    throw new CompanyError('upstream_error','wake_execution_refused');
  }
}
