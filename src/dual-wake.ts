/** Durable task-scoped, best-effort notifications. The instruction is never a delivery argument.
 * Reserve with the business transaction; run the optional side effect only AFTER the commit.
 * Both concurrent replays and a restarted web process compete for the same delivery flag.
 */
import {RecordId,type Surreal} from 'surrealdb';
import {isoDateTimeOf} from './iso-time.ts';
import {safeWakeResult,wakeErrorReason} from './executor-wake-result.ts';
import type {McpExecutorWakeJobInput,ExecutorWakeRunner} from './mcp-bound-jobs.ts';
import type {McpScenarioScope} from './mcp-scopes.ts';

export type WakeKind='pull_only'|'webhook'|'runner_web_bridge';
const states=['sent','busy_generating','busy_user_control','space_not_found','tab_not_found','bridge_unavailable','failed','cooldown','pull_only','pending'] as const;
export type WakeState=typeof states[number];
export interface WakeFact {at:string;kind:WakeKind;status:WakeState;reason?:string}
const internalReasons=new Set(['wake_channel_retired','wake_timeout','bridge_unavailable','binding_unavailable','delivery_unconfirmed','delivery_refused','webhook_unavailable','target_changed','session_revoked','permission_denied','release_unconfirmed','already_in_flight']);
const publicReason=(value:unknown):string|undefined=> typeof value==='string'&&internalReasons.has(value)?value:safeWakeResult({reason:value}).reason;
// An observation of an explicitly selected, owner-opted-in Paseo session, NOT an account wake-channel setting.
const paseoStates=['sent','busy','needs_attention','archived','forbidden','offline','failed','pending'] as const;
export type PaseoWakeStatus=typeof paseoStates[number];
export const isPaseoWakeStatus=(s:unknown):s is PaseoWakeStatus=>paseoStates.includes(s as PaseoWakeStatus);
type PaseoFact={at:string;kind:'paseo';status:PaseoWakeStatus};
/** Allowlist before publishing observations, even when reading an old/malformed record. */
export function safeWakeFact(value:unknown):WakeFact|PaseoFact|undefined{
 if(!value||typeof value!=='object')return;
 const r=value as Record<string,unknown>,at=isoDateTimeOf(r.at),kind=r.kind,status=r.status;
 if(at&&kind==='paseo'&&isPaseoWakeStatus(status))return {at,kind,status};
 if(!at||(kind!=='pull_only'&&kind!=='webhook'&&kind!=='runner_web_bridge')||!states.includes(status as WakeState))return;
 return {at,kind,status:status as WakeState,...(publicReason(r.reason)?{reason:publicReason(r.reason)}:{})};
}
export type WakeSpec={
 wakeId:string;subject:string;sessionId:string;authRevision?:number;scope:McpScenarioScope;tenantId:string;executorSub:string;taskId:string;version:number;project:string;
 wakeKind:Exclude<WakeKind,'runner_web_bridge'>;event:'dispatch'|'supplement'|'rework'|'next'|'nudge';at:string;
};
export const wakeRef=(id:string)=>new RecordId('company_meta','dual:wake:'+id);
const ack=(fact:WakeFact)=>({attempted:fact.kind!=='pull_only'&&fact.status!=='cooldown',channelKind:fact.kind,status:fact.status,at:fact.at,...(fact.reason?{reason:fact.reason}:{})});
/** Server-generated values only. For nudges we do not update the task, its version,
 * state or lease. Budget/receipt/outbox serialize together on the activity record. */
export const reserveWakeSql=`
 LET $wake_now=time::now();
 LET $wake_epoch=time::unix($wake_now);
 LET $wake_limit=$wake_now+18s;
 LET $token_limit=time::from_unix($wake_token_exp);
 LET $wake_deadline=<string>(IF $token_limit < $wake_limit { $token_limit } ELSE { $wake_limit });
 LET $activity_before=SELECT * FROM ONLY $wake_activity;
 LET $remaining=IF $wake_spec.event='nudge' { math::max([0,($activity_before.lastNudgeEpoch ?? 0)+40-$wake_epoch]) } ELSE { 0 };
 LET $status=IF $remaining>0 { 'cooldown' } ELSE IF $wake_spec.wakeKind='pull_only' { 'pull_only' } ELSE { 'pending' };
 LET $do_wake=$status='pending';
 LET $fact={kind:$wake_spec.wakeKind,status:$status,at:<string>$wake_now};
 LET $wake_ack=IF $remaining>0 { {attempted:false,channelKind:$wake_spec.wakeKind,status:$status,at:<string>$wake_now,retryAfterSec:$remaining} }
               ELSE { {attempted:$do_wake,channelKind:$wake_spec.wakeKind,status:$status,at:<string>$wake_now} };
 IF $do_wake { CREATE ONLY $wake_record CONTENT object::extend($wake_spec,{kind:'dual_wake',stage:'reserved',expiresAt:$wake_deadline,at:<string>$wake_now}); };
 UPSERT ONLY $wake_activity MERGE {kind:'dual_activity',taskId:$next.taskId,project:$next.project,coordinatorSub:$next.coordinatorSub,tenantId:$next.tenantId,scope:$next.scope,lastWake:$fact,lastWakeId:$wake_spec.wakeId};
 IF $wake_spec.event='nudge' AND $remaining=0 { UPDATE ONLY $wake_activity SET lastNudgeEpoch=$wake_epoch; };
 LET $committed_result=object::extend($result,{wake:$wake_ack});
`;
type Output=Record<string,unknown>;
type Stored=Omit<WakeSpec,'wakeKind'>&{wakeKind:WakeKind;kind:'dual_wake';expiresAt:string;stage:'reserved'|'finished';deliveryStartedAt?:string};
function resultWakeStatus(r:Output){const w=r.wake;return w&&typeof w==='object'?(w as Output).status:undefined;}
const safeOutcome=(res:unknown):WakeState=>{
 const s=res&&typeof res==='object'?(res as Output).status:undefined;
 return states.slice(0,7).includes(s as WakeState)?s as WakeState:'failed';
};
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
function failedView(result:Output,reason:string){
 const w=result.wake as Output;
 return {...result,wake:ack({kind:w.channelKind as WakeKind,status:'failed',at:new Date().toISOString(),reason})};
}
export async function completeWake(db:Surreal,receipt:RecordId,result:Output,roles:readonly string[],runner?:ExecutorWakeRunner):Promise<Output>{
 if(resultWakeStatus(result)!=='pending')return result;
 const start=performance.now();let timer:ReturnType<typeof setTimeout>|undefined;
 try {
   // Also bound the optional DB reads/writes, not just the native delivery. A stalled receipt
   // may finish in the background, but the persisted deadline prevents a new late delivery.
   return await Promise.race([finishStoredWake(db,receipt,result,roles,runner,start),
     new Promise<Output>(resolve=>{timer=setTimeout(()=>resolve(failedView(result,'wake_timeout')),19_000);})]);
 } finally {clearTimeout(timer);}
}
const writeRace=(e:unknown)=>e instanceof Error&&/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict/i.test(e.message);
async function cas<T>(f:()=>Promise<T>):Promise<T>{
 for(let i=0;;i++){try{return await f();}catch(e){if(i>=3||!writeRace(e))throw e;await pause(10*(i+1));}}
}
async function finishStoredWake(db:Surreal,receipt:RecordId,result:Output,roles:readonly string[],runner:ExecutorWakeRunner|undefined,start:number):Promise<Output>{
 try{
   const receiptRow=await db.select<{wakeId?:string;result:Output}>(receipt);
   if(!receiptRow?.wakeId)return failedView(result,'binding_unavailable');
   if(resultWakeStatus(receiptRow.result)!=='pending')return receiptRow.result;
   const ref=wakeRef(receiptRow.wakeId);
   // Do not repeat an ambiguous first handoff (server crash, network failure).
   const [updated]=await cas(()=>db.query<[Stored[]]>(`UPDATE $ref SET deliveryStartedAt=<string>time::now() WHERE kind='dual_wake' AND stage='reserved' AND deliveryStartedAt=NONE RETURN AFTER;`,{ref}));
   const r=updated[0]??await db.select<Stored>(ref);
   if(!r||r.kind!=='dual_wake'||r.wakeKind==='pull_only')return failedView(result,'binding_unavailable');
   // Rolling upgrades can encounter a pre-retirement reserved browser wake. Close it
   // without a transport call; previously latched delivery is unknown, not proof of delivery.
   if(r.wakeKind==='runner_web_bridge')return await storeOutcome(db,receipt,result,ref,r,
     {at:new Date().toISOString(),kind:r.wakeKind,status:'bridge_unavailable',reason:'wake_channel_retired'},!updated[0]);
   if(r.wakeKind!=='webhook')return failedView(result,'binding_unavailable');
   // Preserve the absolute DB deadline in the descriptor; only local waits use a
   // monotonic duration. Charge the full time spent obtaining the DB sample.
   const sampleStart=performance.now();
   const [dbStamp]=await db.query<[string]>('RETURN <string>time::now();');
   const dbDeadline=Date.parse(isoDateTimeOf(r.expiresAt)),dbNow=Date.parse(isoDateTimeOf(dbStamp));
   if(!Number.isFinite(dbDeadline)||!Number.isFinite(dbNow))return failedView(result,'wake_deadline');
   const stop=Math.min(start+18_000,sampleStart+Math.max(0,dbDeadline-dbNow));
   if(!updated[0]){
     // The sole broadcaster owns delivery; replay can observe, never re-send.
     for(let delay=90;performance.now()+delay<stop;delay=Math.min(900,2*delay)){
       const row=await db.select<{result:Output}>(receipt);
       if(row&&resultWakeStatus(row.result)!=='pending')return row.result;
       await pause(delay);
     }
     const row=await db.select<{result:Output}>(receipt);
     if(row&&resultWakeStatus(row.result)!=='pending')return row.result;
   }
   let status:WakeState='failed',reason:string|undefined;
   if(!updated[0])reason='delivery_unconfirmed';
   else if(!(stop>performance.now()))reason='wake_deadline';
   else if(!runner){reason='webhook_unavailable';}
   else{
     const job:McpExecutorWakeJobInput={subject:r.subject,...(r.authRevision?{authRevision:r.authRevision}:{}),projects:[r.project],roles:[...roles],expiresAt:new Date(dbDeadline).toISOString(),
       sessionId:r.sessionId,tenantId:r.tenantId,scope:r.scope,executorSub:r.executorSub,taskId:r.taskId,version:r.version,
       project:r.project,wakeKind:r.wakeKind,wakeId:r.wakeId};
     let timer:ReturnType<typeof setTimeout>|undefined;
     const waitTimeout=Symbol('wake_timeout');
     try {
       // setTimeout may fire a fraction before the monotonic deadline. Preserve
       // its identity instead of mistaking a real wait timeout for a refusal.
       const returned=await Promise.race([runner.run(job),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(waitTimeout),Math.max(1,stop-performance.now()));})]);
       status=safeOutcome(returned);
       reason=publicReason(returned?.reason)??(status==='failed'?'delivery_refused':undefined);
     }catch(e){reason=e===waitTimeout?'wake_timeout':wakeErrorReason(e)??(performance.now()>=stop?'wake_timeout':'delivery_refused');}finally{clearTimeout(timer);}
   }
   return await storeOutcome(db,receipt,result,ref,r,{at:new Date().toISOString(),kind:r.wakeKind,status,...(reason?{reason}:{})});
 }catch{
   // The QUEUED receipt is durable. Never fail a successful dispatch solely because its optional notification failed.
   return failedView(result,'delivery_unconfirmed');
 }
}

async function storeOutcome(db:Surreal,receipt:RecordId,result:Output,ref:RecordId,r:Stored,fact:WakeFact,attempted?:boolean):Promise<Output>{
   const wake=attempted===undefined?ack(fact):{...ack(fact),attempted};
   const final={...result,wake};
   // Separate immutable audit item: it does not occupy a task business version.
   const eventKey=r.taskId+':'+String(r.version).padStart(10,'0')+':w:'+r.wakeId;
   await cas(()=>db.query(`BEGIN;
      LET $prev=SELECT * FROM ONLY $ref;
      IF $prev.stage='reserved' {
        UPDATE ONLY $ref SET stage='finished', outcome=$fact;
        UPDATE ONLY $receipt SET result.wake=$wake;
        UPDATE $activity SET lastWake=$fact WHERE lastWakeId=$id;
        CREATE ONLY $audit CONTENT $event;
      }; COMMIT;`,{ref,receipt,wake,fact,activity:new RecordId('company_meta','dual:activity:'+r.taskId),id:r.wakeId,audit:new RecordId('audit','dual:'+eventKey),
      event:{kind:'dual_event',eventKey,action:'executor_wake',taskId:r.taskId,version:r.version,project:r.project,coordinatorSub:r.subject,
        scope:r.scope,tenantId:r.tenantId,actor:r.subject,executorSub:r.executorSub,at:fact.at,wake:fact}}));
   return (await db.select<{result:Output}>(receipt))?.result??final;
}
