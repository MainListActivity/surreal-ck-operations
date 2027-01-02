/** Explicit existing-session wake. Only a committed queued task can generate a bounded native job.
 * No transport configuration, arbitrary prompt, host path, or user-supplied CLI arguments enter this channel. */
import { RecordId,type Surreal } from 'surrealdb';
import { coordinationRecord } from './coordination.ts';
import { dualSeatRecord } from './dual-seats.ts';
import { paseoRosterRef } from './dual-roster.ts';
import { mcpAgentSessionAllowed } from './mcp-agent-access.ts';
import { mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes,isMcpScenarioScope,type McpScenarioScope } from './mcp-scopes.ts';
import { isPaseoWakeStatus,type PaseoWakeStatus } from './dual-wake.ts';
export type { PaseoWakeStatus } from './dual-wake.ts';
import { sha256Hex } from './sha256.ts';
export const PASEO_WAKE_JOB='mcp.paseo_wake.run';
type Row=Record<string,unknown>;
export type PaseoWakeInput={taskId:string;version:number;project:string;executorSessionId:string;subject:string;sessionId:string;authRevision?:number;tenantId:string;scope:McpScenarioScope;coordinatorId:string;executorSub:string;tokenExp?:number};
export type PaseoWakeResult={status:PaseoWakeStatus;jobId?:string};
export interface PaseoWakePorts {
 inspect(id:string):Promise<{status:'ready'|'busy'|'needs_attention'|'offline';online:boolean;archived?:boolean;pendingCount?:number}>;
 send(id:string,prompt:string):Promise<void>;
}
const id=/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,254}$/;
const paseoid=/^paseo:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const project=/^[a-z][a-z0-9_-]{0,40}$/;
const is=(x:unknown,re:RegExp):x is string=>typeof x==='string'&&re.test(x);
const has=(x:unknown,v:string)=>Array.isArray(x)&&x.includes(v);
const hostIdPattern=/^[A-Za-z0-9_-]{1,100}$/;
// The owner roster stores hostId, but ops_job's real claimant is runner.id = native:<hostId>.
export const matchesPaseoNativeRunner=(hostId:string,runner:string):boolean=>
 hostIdPattern.test(hostId)&&runner==='native:'+hostId;
const digest=(x:unknown)=>sha256Hex(JSON.stringify(x));
const ref=(kind:string,k:string)=>new RecordId('company_meta',kind+k);
const result=(status:PaseoWakeStatus,jobId?:string):PaseoWakeResult=>({status,...(jobId?{jobId}:{})});
function parse(x:unknown):PaseoWakeInput|undefined{
 if(!x||typeof x!=='object'||Array.isArray(x))return;
 const r=x as PaseoWakeInput;
 if(Object.keys(r).some(k=>!['taskId','version','project','executorSessionId','subject','sessionId','authRevision','tenantId','scope','coordinatorId','executorSub','tokenExp'].includes(k))||
  !is(r.taskId,uuid)||!Number.isSafeInteger(r.version)||r.version<1||!is(r.project,project)||!is(r.executorSessionId,paseoid)||
  ![r.subject,r.sessionId,r.tenantId,r.coordinatorId,r.executorSub].every(v=>is(v,id))||!isMcpScenarioScope(r.scope)||r.coordinatorId==='default'||
  (r.authRevision!==undefined&&(!Number.isSafeInteger(r.authRevision)||r.authRevision<0))||!Number.isSafeInteger(r.tokenExp)||r.tokenExp!<=0)return;
 return r;
}
const jobIdOf=(r:PaseoWakeInput)=>'paseo-wake-'+digest([r.tenantId,r.taskId,r.version]);
type Check={runnerId:string;revision:number;remainingMs:number};
async function check(db:Surreal,r:PaseoWakeInput,created?:number):Promise<Check|undefined>{
 const time=performance.now();
 const [roster,member,seat,t,ps,cg,eg,live,cf,ef,[stamp]]=await Promise.all([
  db.select<Row>(paseoRosterRef(r.tenantId,r.executorSessionId)),
  db.select<Row>(ref('dual:team:',digest([r.tenantId,r.executorSessionId]))),
  db.select<Row>(dualSeatRecord(r.tenantId,r.subject,r.coordinatorId)),
  db.select<Row>(ref('dual:task:',r.taskId)),mcpPrincipalsOf(db),
  db.select<Row>(coordinationRecord('grant',r.subject)),db.select<Row>(coordinationRecord('grant',r.executorSub)),
  mcpAgentSessionAllowed(db,r.subject,r.sessionId,r.authRevision??0),
  db.select<Row>(ref('mcp_agent_revoke:sub:',r.subject)),db.select<Row>(ref('mcp_agent_revoke:sub:',r.executorSub)),
  db.query<[string]>('RETURN <string>time::now();')
 ]);
 const now=Date.parse(stamp),deadline=Math.min(r.tokenExp!*1000,created===undefined?now+20000:created+20000);
 if(!Number.isFinite(now)||deadline-now<=Math.ceil(performance.now()-time)||!live)return;
 const c=ps.find(p=>p.sub===r.subject),e=ps.find(p=>p.sub===r.executorSub),ca=c?.cloudAgent,ea=e?.cloudAgent;
 const blocked=(f:Row|undefined,sub:string)=>!!f&&(f.subject!==sub||f.state!=='confirmed'||(created!==undefined&&(!Number.isFinite(Date.parse(String(f.updatedAt)))||Date.parse(String(f.updatedAt))>=created)));
 if(blocked(cf,r.subject)||blocked(ef,r.executorSub)||!c?.enabled||!e?.enabled||ca?.identity!=='coordinator'||ea?.identity!=='executor'||
  ca.tenantId!==r.tenantId||ea.tenantId!==r.tenantId||!cloudAgentScopes(ca).allowedScopes.includes(r.scope)||!cloudAgentScopes(ea).allowedScopes.includes(r.scope)||
  (ea.coordinatorSub&&ea.coordinatorSub!==r.subject)||(t?.lane&&!has(ea.lanes,String(t.lane)))||
  cg?.enabled!==true||cg.subject!==r.subject||!has(cg.projects,r.project)||eg?.enabled!==true||eg.subject!==r.executorSub||!has(eg.projects,r.project))return;
 if(!roster||roster.kind!=='dual_paseo_roster'||roster.tenantId!==r.tenantId||roster.sessionId!==r.executorSessionId||
  roster.enabled!==true||roster.confirmedActive!==true||roster.archived!==false||roster.executorSub!==r.executorSub||
  !is(roster.runnerId,hostIdPattern)||!Number.isSafeInteger(roster.registrationRevision)||
  !has(roster.projects,r.project)||!has(roster.scopes,r.scope)||
  member?.kind!=='dual_team_member'||member.tenantId!==r.tenantId||member.sessionId!==r.executorSessionId||member.coordinatorSub!==r.subject||member.coordinatorId!==r.coordinatorId||member.executorSub!==r.executorSub||member.runnerId!==roster.runnerId||
  seat?.kind!=='dual_seat'||seat.state!=='active'||seat.tenantId!==r.tenantId||seat.coordinatorSub!==r.subject||seat.coordinatorId!==r.coordinatorId||seat.scope!==r.scope||!has(seat.projects,r.project)||
  t?.kind!=='dual_task'||t.tenantId!==r.tenantId||t.scope!==r.scope||t.project!==r.project||t.taskId!==r.taskId||t.version!==r.version||
  t.state!=='queued'||t.coordinatorSub!==r.subject||t.coordinatorId!==r.coordinatorId||t.target!==r.executorSub||
  t.executorSessionId!==r.executorSessionId||(t.participantSessions!==undefined&&!has(t.participantSessions,r.executorSessionId))||t.lease!=null)return;
 return {runnerId:roster.runnerId,revision:Number(roster.registrationRevision),remainingMs:Math.max(0,deadline-now-Math.ceil(performance.now()-time))};
}
/** Same business version can enqueue at most one job. No existing wake transport is widened. */
export async function queuePaseoWake(db:Surreal,raw:PaseoWakeInput,waitMs=6000):Promise<PaseoWakeResult>{
 const r=parse(raw);if(!r)return result('forbidden');
 // The business mutation is already committed. Limit optional DB work too, including
 // a stalled initial authority read; after timeout do not initiate a late CREATE.
 let stopped=false;let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([enqueuePaseoWake(db,r,waitMs,()=>stopped),
   new Promise<PaseoWakeResult>(resolve=>{timer=setTimeout(()=>{stopped=true;resolve(result('pending',jobIdOf(r)));},8000);})]);}
 finally{stopped=true;clearTimeout(timer);}
}
async function enqueuePaseoWake(db:Surreal,r:PaseoWakeInput,waitMs:number,stopped:()=>boolean):Promise<PaseoWakeResult>{
 const jobId=jobIdOf(r),job=new RecordId('ops_job',jobId);
 try{
  const allow=await check(db,r);if(!allow)return result('forbidden',jobId);if(stopped())return result('pending',jobId);
  const input=JSON.stringify({...r,runnerId:allow.runnerId,registrationRevision:allow.revision});
  // Mark the exact observation in the same CREATE transaction. A replay cannot overwrite a
  // completed receipt or an observation for a subsequent dispatch.
  try{await db.query(`BEGIN;
    CREATE ONLY $job CONTENT {command:$command,input:$input,actor_kind:'agent',actor:$actor,state:'queued',created_at:time::now()} RETURN NONE;
    LET $t=SELECT * FROM ONLY $task;
    IF $t.kind='dual_task' AND $t.version=$version AND $t.state='queued' AND $t.tenantId=$tenant AND $t.scope=$scope
      AND $t.project=$project AND $t.coordinatorSub=$actor AND $t.coordinatorId=$seat AND $t.target=$executor AND $t.executorSessionId=$sid {
      UPSERT $activity MERGE {kind:'dual_activity',taskId:$taskId,tenantId:$tenant,scope:$scope,project:$project,coordinatorSub:$actor,
        lastWakeId:$jobId,lastWake:{kind:'paseo',status:'pending',at:<string>time::now()}} RETURN NONE;
    }; COMMIT;`,{job,command:PASEO_WAKE_JOB,input,actor:r.subject,task:ref('dual:task:',r.taskId),activity:ref('dual:activity:',r.taskId),
      jobId,taskId:r.taskId,version:r.version,tenant:r.tenantId,scope:r.scope,project:r.project,seat:r.coordinatorId,executor:r.executorSub,sid:r.executorSessionId});}catch{
   const existing=await db.select<Row>(job);if(existing?.command!==PASEO_WAKE_JOB)return result('failed',jobId);
  }
  const end=performance.now()+Math.max(0,Math.min(waitMs,6500));
  do{
   const row=await db.select<Row>(job);
   if(row?.state==='done'){try{const s=JSON.parse(String(row.result)).status;return result(isPaseoWakeStatus(s)?s:'failed',jobId);}catch{return result('failed',jobId);}}
   if(row?.state==='error')return result('failed',jobId);
   if(stopped()||performance.now()>=end)break;
   await new Promise(resolve=>setTimeout(resolve,200));
  }while(true);
  return result('pending',jobId);
 }catch{return result('failed',jobId);}
}
export function parsePaseoWakeEnvelope(raw:unknown){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return;
 const {runnerId,registrationRevision,...rest}=raw as Row;
 const r=parse(rest);
 if(!r||!is(runnerId,hostIdPattern)||!Number.isSafeInteger(registrationRevision)||Number(registrationRevision)<1)return;
 return {r,runnerId,registrationRevision:Number(registrationRevision)};
}
export async function executePaseoWake(db:Surreal,runner:string,raw:unknown,jobId:string,ports:PaseoWakePorts):Promise<PaseoWakeResult>{
 const e=parsePaseoWakeEnvelope(raw);
 if(!e||!matchesPaseoNativeRunner(e.runnerId,runner)||jobId!==jobIdOf(e.r))return result('forbidden');
 const r=e.r,job=new RecordId('ops_job',jobId);
 try{
  const row=await db.select<Row>(job);
  const created=Date.parse(String(row?.created_at));
  if(!Number.isFinite(created)||row?.command!==PASEO_WAKE_JOB||row.actor_kind!=='agent'||row?.state!=='running'||row.runner!==runner||row.actor!==r.subject||
    JSON.stringify(JSON.parse(String(row.input)))!==JSON.stringify(raw))return result('forbidden');
  const confirm=async()=>{const c=await check(db,r,created);return c?.runnerId===e.runnerId&&c.revision===e.registrationRevision&&c.remainingMs>300?c:undefined;};
  if(!await confirm())return result('forbidden');
  // One irreversible side effect per job, even after lost writeback. Claim before inspect.
  try{await db.query("CREATE ONLY $latch CONTENT {kind:'dual_paseo_wake_latch',jobId:$jobId,at:<string>time::now()} RETURN NONE;",{latch:ref('dual:paseo-wake:',jobId),jobId});}
  catch{return result('forbidden');}
  const obs=await ports.inspect(r.executorSessionId.slice(6));
  if(obs.archived===true)return result('archived');
  if(!obs.online)return result('offline');
  if(obs.status==='needs_attention'||(obs.pendingCount??0)>0)return result('needs_attention');
  if(obs.status==='busy')return result('busy');
  if(obs.status!=='ready'||obs.archived!==false||obs.pendingCount!==0)return result('offline');
  if(!await confirm())return result('forbidden'); // repeat after native metadata read
  await ports.send(r.executorSessionId.slice(6),JSON.stringify({taskId:r.taskId,version:r.version,project:r.project,executorSessionId:r.executorSessionId}));
  return result('sent');
 }catch{return result('failed');}
}

/** A terminal CAS, the immutable observation, and its activity projection commit together.
 * Retry only this DB settlement, never the native send. A stale dispatch still gets its own
 * historical receipt but cannot supersede a newer activity. Bind audit to a REAL dispatch,
 * not arbitrary input from ops_job. An invalid/legacy row can close but cannot author history. */
export function paseoWakeSettlement(db:Surreal,job:RecordId,runner:string,actor:unknown,input:unknown,outcome:{state:'done';result:string}|{state:'error';error:string}):(()=>Promise<boolean>)|undefined {
 if(typeof input!=='string')return;
 let raw:unknown;try{raw=JSON.parse(input);}catch{return;}
 const e=parsePaseoWakeEnvelope(raw);if(!e||actor!==e.r.subject||String(job.id)!==jobIdOf(e.r))return;
 const r=e.r,jobId=jobIdOf(r),base=r.taskId+':'+String(r.version).padStart(10,'0'),eventKey=base+':paseo';
 let status:PaseoWakeStatus='failed';
 if(outcome.state==='done'){try{const s=JSON.parse(outcome.result).status;if(isPaseoWakeStatus(s)&&s!=='pending')status=s;}catch{/* safe failed fact */}}
 const args={job,runner,actor,input,command:PASEO_WAKE_JOB,jobId,taskId:r.taskId,version:r.version,tenant:r.tenantId,scope:r.scope,project:r.project,
   seat:r.coordinatorId,executor:r.executorSub,sid:r.executorSessionId,eventKey,status,
   state:outcome.state,result:outcome.state==='done'?JSON.stringify({status}):undefined,error:outcome.state==='error'?'paseo_wake_failed':undefined,
   origin:new RecordId('audit','dual:'+base),audit:new RecordId('audit','dual:'+eventKey),activity:ref('dual:activity:',r.taskId),task:ref('dual:task:',r.taskId)};
 return async()=>{
   for(let i=0;;i++)try{
     const rows=await db.query<unknown[]>(`BEGIN;
       LET $ack=(UPDATE $job SET state=$state,result=$result,error=$error,finished_at=time::now()
           WHERE state='running' AND runner=$runner AND command=$command AND actor=$actor AND input=$input RETURN AFTER);
       IF array::len($ack)=1 AND $ack[0].actor_kind='agent' {
         LET $o=SELECT * FROM ONLY $origin;
         IF $o.kind='dual_event' AND $o.action IN ['dispatch','supplement','next','rework'] AND $o.state='queued'
           AND $o.taskId=$taskId AND $o.version=$version AND $o.tenantId=$tenant AND $o.scope=$scope AND $o.project=$project
           AND $o.actor=$actor AND $o.coordinatorSub=$actor AND $o.coordinatorId=$seat AND $o.recipientSub=$executor AND $o.executorSessionId=$sid {
           LET $at=<string>time::now();
           LET $fact={kind:'paseo',status:$status,at:$at};
           CREATE ONLY $audit CONTENT {kind:'dual_event',eventKey:$eventKey,action:'executor_wake',taskId:$taskId,version:$version,
             tenantId:$tenant,scope:$scope,project:$project,coordinatorSub:$actor,coordinatorId:$seat,actor:$actor,
             executorSub:$executor,executorSessionId:$sid,at:$at,wake:$fact} RETURN NONE;
           LET $prior=SELECT * FROM ONLY $activity;
           LET $taskVersion=SELECT VALUE version FROM ONLY $task;
           IF $prior.lastWakeId=$jobId OR ($prior.lastWakeId=NONE AND $taskVersion=$version) {
             UPSERT $activity MERGE {kind:'dual_activity',taskId:$taskId,tenantId:$tenant,scope:$scope,project:$project,
               coordinatorSub:$actor,lastWakeId:$jobId,lastWake:$fact} RETURN NONE;
           };
         };
       };
       RETURN array::len($ack); COMMIT;`,args);
     return rows.includes(1);
   }catch(err){if(i>=3||!(err instanceof Error)||!/transaction.*(?:conflict|retry)|conflict.*transaction|read or write conflict/i.test(err.message))throw err;
     await new Promise(resolve=>setTimeout(resolve,8*(i+1)));}
 };
}
