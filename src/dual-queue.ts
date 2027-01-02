/** Explicitly enrolled two-seat work protocol. Separate keys, never legacy task/employee leases.
 * Each mutation commits the version CAS, immutable event and idempotency receipt together.
 * The public MCP wrappers derive sub, sid and granted scope; no actor comes from the caller's body.
 */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { resolveDualSeat, dualSeatRecord, ownerResolveTaskSeat } from './dual-seats.ts';
import { seatPlaybook, executorPlaybook } from './dual-playbook.ts';
import { admissionSql, drainDenied, drainRef, drainStates } from './dual-session-drain.ts';
import { teamMemberRef } from './dual-roster.ts';
import { executorSession,executorSlot,seatSession,seatParticipantSessions,sessionChecksSql,sessionCheckVars } from './dual-session-access.ts';
import { affinityDispatch,affinitySubmit,affinityTransition,type AffinityMemory } from './dual-team-affinity.ts';
import { queuePaseoWake } from './dual-paseo-wake.ts';
import { dailyReportHint } from './daily-report.ts';
import { coordinationRecord } from './coordination.ts';
import { MCP_PRINCIPALS_RECORD, mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes, isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { redactText } from './ops/redact.ts';
import { dualDisplayText } from './dual-display-text.ts';
import { DUAL_LEASE_SECONDS, DUAL_PROGRESS_LIMIT, DUAL_ACTIVITY_LIMIT, isDualActivityTool, type DualActivityTool, progressFacts, progressFactsOf } from './dual-progress.ts';
import { ISO_TIME, isoDateTimeOf } from './iso-time.ts';
import { sha256Hex } from './sha256.ts';
import {completeWake,reserveWakeSql,safeWakeFact,wakeRef,type WakeSpec} from './dual-wake.ts';
import type {ExecutorWakeRunner} from './mcp-bound-jobs.ts';
import {eventAppendSql, deliverEvent, type EventHost} from './dual-events.ts';
import type { ReportStore } from './r2-report-store.ts';
import { reserveReportAssets, prepareReportAssets, renderReportAssets, reportAssetInput, sweepReportAssets } from './dual-report-assets.ts';

type Input = Record<string, unknown>;
export interface DualActor {
  sub: string; sessionId: string; authRevision?:number; /** Gateway's verified tenant (never caller supplied). */ tenantId?:string; identity:'coordinator'|'executor'; projects:string[];
  scope:McpScenarioScope; /** Verified OAuth scope ceiling (canonical), or singleton on a scene alias. */ seatScopes?:readonly McpScenarioScope[]; /** Verified bearer/path ceiling for explicitly directed executor work only, never for tool registration or Events. */ queueScopes?:readonly McpScenarioScope[]; coordinatorId?:string; clientKind?:'antigravity'|'claude_code'|'codex'|'other'; coordinatorSub?:string; lanes?:string[]; /** verified bearer expiry, never a tool argument */ tokenExp?:number;
}
type Who = DualActor & {tenantId:string;roles:string[]};
type State = 'open'|'queued'|'claimed'|'blocked'|'awaiting_reply'|'done';
interface Work {
  kind:'dual_task'; taskId:string; version:number; state:State; resolution?:'cancelled'; title:string;
  coordinatorSub:string; coordinatorId?:string; clientKind?:DualActor['clientKind']; project:string; scope:McpScenarioScope; tenantId:string;
  ownerMessage:string; ownerMessageVersion?:number; ownerReplyVersion?:number; lastCoordinatorReply?:string; instruction?:string; target?:string; lane?:string; participants:string[];
  lease?:{id:string; sub:string; sid:string; expiresAt:number; executorSessionId?:string}; lastExecutor?:string; reportId?:string; lastReleasedSlot?:{sub:string;sessionId?:string};
  teamBindingRequired?:boolean;participantSessions?:string[];executorSessionId?:string;lastExecutorSessionId?:string;affinity?:AffinityMemory;
  parentTaskId?:string; stateEnteredAt?:unknown;
}
type Output = Record<string,unknown>;
async function checksFor(db:Surreal,t:Work,ids:string[],subject?:string){ const targets=await Promise.all(ids.map(id=>seatSession(db,t,id))); if(subject&&targets.some(x=>x.sub!==subject))return denial();return sessionCheckVars(t,targets); }
type Receipt = {digest:string; result:Output; eventKey?:string; wakeRoute?:'events'|'legacy';eventWake?:boolean};
type Entry = {recipientSessions?:string[];action:string; actor:string; recipientSub?:string; title?:string; message?:string; executorSub?:string; reportId?:string; assetIds?:string[]};
const leaseSeconds = DUAL_LEASE_SECONDS;
const taskRef = (id:string) => new RecordId('company_meta','dual:task:'+id);
const fenceRef = (type:'session'|'sub', id:string) => new RecordId('company_meta','mcp_agent_revoke:'+type+':'+id);
const receiptRef = (namespace:string, key:string) => new RecordId('company_meta','dual:req:'+sha256Hex(JSON.stringify([namespace,key])));
const denial = ():never => { throw new CompanyError('forbidden','不在本主体的协同范围'); };
const invalid = (what:string):never => { throw new CompanyError('invalid',what); };
type ConflictPhase = 'receipt_digest_mismatch'|'expected_version_mismatch'|'reply_state_mismatch'|'reply_report_mismatch'
  |'tx_task_cas'|'tx_receipt_cas'|'tx_duplicate_record'|'tx_storage_conflict'|'tx_asset_conflict'|'unknown';
// Side channel keyed by error identity: nothing is added to the public CompanyError or its details.
const conflictPhases = new WeakMap<CompanyError,ConflictPhase>();
const conflict = (phase?:ConflictPhase):never => {
  const error=new CompanyError('conflict','状态或请求键已变化，请重读后再操作');
  if(phase)conflictPhases.set(error,phase);
  throw error;
};
const dispatchActions = ['dispatch','supplement','accept','rework','next','reply_owner','nudge'] as const;
function logDispatchConflict(error:CompanyError, rawAction:unknown, attempts:number){
  // Return a server constant, never a caller string, ID, error message or SQL.
  const action=dispatchActions.find(a=>a===rawAction)??'unknown';
  try { console.warn(JSON.stringify({operation:'coordination_dispatch',action,phase:conflictPhases.get(error)??'unknown',attempts})); }
  catch { /* A logging failure must not replace the business error. */ }
}
const key = (v:unknown, field:string):string => typeof v==='string' && /^[\w.:-]{1,128}$/.test(v) ? v : invalid(field+' 无效');
const opt = (v:unknown,field:string):string|undefined => v===undefined ? undefined : key(v,field);
const prose = (v:unknown,field:string,max=20000):string => {
  if(typeof v !== 'string' || !v.trim() || v.length>max || redactText(v)!==v ||
      /(?:[?&](?:code|access_token|X-Amz-Credential|X-Amz-Signature)=)[^\s&#]+/i.test(v)) return invalid(field+' 为空、超长或含敏感材料');
  return v;
};
const view = (t:Work):Output => ({taskId:t.taskId,coordinatorId:t.coordinatorId??'default',version:t.version,state:t.state,...(t.resolution?{resolution:t.resolution}:{}),...(t.participantSessions?{participantSessions:t.participantSessions}:{}),...(t.executorSessionId?{executorSessionId:t.executorSessionId}:{}),...(t.reportId ? {reportId:t.reportId}:{})});
const omitRecord = (t:Work):Work => { const {id:_,...work}=t as Work & {id?:unknown}; return work; };
const get = async(db:Surreal,id:string) => {const t=await db.select<Work>(taskRef(id));return t?.kind==='dual_task'?omitRecord(t):undefined;};
const digest = (operation:string, fields:unknown[]) => sha256Hex(JSON.stringify([operation,...fields]));
const version = (v:unknown) => Number.isSafeInteger(v) && Number(v)>=1 ? Number(v) : invalid('expectedVersion 无效');
const uuid = () => crypto.randomUUID();
async function registered(db:Surreal, sub:string) {
  const [ps, grant]=await Promise.all([mcpPrincipalsOf(db),db.select<{enabled:boolean;subject:string;projects:string[];roles?:string[]}>(coordinationRecord('grant',sub))]);
  const p=ps.find(x=>x.sub===sub); const a=p?.cloudAgent;
  if (!p?.enabled || !a?.identity || grant?.enabled!==true || grant.subject!==sub || !Array.isArray(grant.projects) || !grant.projects.every(x=>typeof x==='string')) return denial();
  try { return {sub,identity:a.identity,...cloudAgentScopes(a),tenantId:a.tenantId,projects:grant.projects,roles:Array.isArray(grant.roles)?grant.roles.filter((x):x is string=>typeof x==='string'):[],wakeKind:a.wakeChannel?.kind??'pull_only',lanes:a.lanes,coordinatorSub:a.coordinatorSub}; } catch { return denial(); }
}
async function caller(db:Surreal,a:DualActor):Promise<Who>{
  key(a.sub,'subject');key(a.sessionId,'session');
  const [verified,subFence,sidFence]=await Promise.all([registered(db,a.sub),db.select<{state:string}>(fenceRef('sub',a.sub)),db.select(fenceRef('session',a.sessionId))]);
  if((a.tenantId!==undefined&&a.tenantId!==verified.tenantId)||!verified.allowedScopes.includes(a.scope) || verified.identity!==a.identity || (subFence && subFence.state!=='confirmed') || sidFence) return denial();
  // The registered grant is authoritative; never expand a narrower context supplied by the verified gateway.
  const queueScopes=verified.allowedScopes.filter(sc=>(a.queueScopes??[a.scope]).includes(sc));
  if(a.identity==='executor'&&!queueScopes.includes(a.scope))return denial();
  return {...verified,queueScopes,coordinatorId:a.coordinatorId,clientKind:a.clientKind,seatScopes:a.seatScopes,scope:a.scope,sessionId:a.sessionId,...(a.authRevision?{authRevision:a.authRevision}:{}),tokenExp:a.tokenExp,projects:verified.projects.filter(p=>a.projects.includes(p))};
}
// Selecting an authorized directed task does not change the actor's general tool, pool or Events scope.
function forExecutorTask(a:Who,t:Work):Who {
  if(t.scope===a.scope)return a;
  if(a.identity!=='executor'||t.target!==a.sub||t.tenantId!==a.tenantId||!a.projects.includes(t.project)||!a.queueScopes?.includes(t.scope))return denial();
  return {...a,scope:t.scope};
}
function inScope(a:Who,t:Work){return a.tenantId===t.tenantId && a.scope===t.scope && a.projects.includes(t.project);}
function executorScope(a:Who,t:Work){return inScope(a,t) && (!a.coordinatorSub || a.coordinatorSub===t.coordinatorSub) && (!t.lane || a.lanes?.includes(t.lane)) && (!t.target || t.target===a.sub);}
const taskSeat=(t:Pick<Work,'coordinatorId'>)=>t.coordinatorId??'default';
function owned(a:Who,t:Work|undefined):Work {
  if(!t || !inScope(a,t) || t.coordinatorSub!==a.sub || taskSeat(t)!==a.coordinatorId || a.identity!=='coordinator')return denial();return t;
}
async function targetOK(db:Surreal,t:Work,target:string,lane?:string){
  const p=await registered(db,target);
  if(p.identity!=='executor' || p.tenantId!==t.tenantId || !p.allowedScopes.includes(t.scope) || !p.projects.includes(t.project) ||
     (p.coordinatorSub && p.coordinatorSub!==t.coordinatorSub) || (lane && !p.lanes?.includes(lane)))return denial();
  return p.wakeKind;
}
async function replay(db:Surreal,receipt:RecordId,signature:string):Promise<Output|undefined>{
  const row=await db.select<Receipt>(receipt);
  if(row && row.digest!==signature)return conflict('receipt_digest_mismatch');
  return row?.result;
}
// $old and $subject are taken from a transaction-fenced task/lease, never caller metadata.
// A field-level update preserves independent wake and progress observations.
const appendToolActivitySql=`LET $activity_key=type::record('company_meta','dual:activity:'+$old.taskId);
  LET $recent=(SELECT VALUE recentActivity FROM ONLY $activity_key) ?? [];
  LET $items=array::append($recent,{at:$activity_at,tool:$activity_tool,executorSub:$subject});
  LET $offset=IF array::len($items)>$activity_cap {array::len($items)-$activity_cap} ELSE {0};
  UPSERT $activity_key SET kind='dual_activity',taskId=$old.taskId,project=$old.project,tenantId=$old.tenantId,
    scope=$old.scope,coordinatorSub=$old.coordinatorSub,lastActivityAt=$activity_at,lastActivityTool=$activity_tool,
    recentActivity=array::slice($items,$offset,array::len($items)) RETURN NONE;`;
type Guard = 'cancel'|'normal'|'claim'|'held'|'expired'|'release';
/** Only server constants are interpolated. One grant write also serializes revocation vs in-flight claims. */
async function change(db:Surreal, before:Work|undefined, next:Work, entry:Entry, opts:{
  admission?:string[]; canonicalTarget?:string; checks?:Awaited<ReturnType<typeof checksFor>>;actor?:Who; ownerCoordinator?:string; targetExecutor?:string; guard?:Guard; endingActivity?:'task_submit'|'task_block'; receipt?:RecordId; signature?:string; result?:Output; assets?:{sql:string;vars:Record<string,unknown>};wake?:WakeSpec;nudge?:true;
}={}):Promise<Output>{
  const mode=opts.guard??'normal';
  const seq=next.version, eventKey=next.taskId+':'+String(seq).padStart(10,'0')+(opts.nudge?':n:'+opts.wake!.wakeId:'');
  const body={...entry,kind:'dual_event',eventKey,taskId:next.taskId,version:seq,project:next.project,
    tenantId:next.tenantId,scope:next.scope,coordinatorSub:next.coordinatorSub,...(next.coordinatorId?{coordinatorId:next.coordinatorId,clientKind:next.clientKind}:{}),state:next.state,...(next.executorSessionId?{recipientSessions:[next.executorSessionId]}:next.participantSessions?{recipientSessions:next.participantSessions}:{}),...(next.lane ? {lane:next.lane}:{})};
  const a=opts.actor;
  // Serialize with permission updates on the same grant records. Every affected grant
  // is re-read under the transaction, including owner-open and targeted dispatch.
  const grantGuard=(kind:'actor'|'owner'|'target')=>{
    const n=kind==='actor'?'':kind+'_';
    const sub='$'+n+'subject',grant='$'+n+'grant',sf='$'+n+'sub_fence';
    const identity=kind==='actor'?'$identity':kind==='owner'?"'coordinator'":"'executor'";
    const executor=kind==='target' || (kind==='actor'&&a?.identity==='executor');
    return `
      LET $${n}g = SELECT * FROM ONLY ${grant};
      LET $${n}sf = SELECT * FROM ONLY ${sf};
      LET $${n}who = ((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$e| $e.sub = ${sub} AND $e.enabled = true AND $e.cloudAgent.identity = ${identity} AND $scope IN ($e.cloudAgent.allowedScopes ?? [$e.cloudAgent.scope]) AND $e.cloudAgent.tenantId = $tenant);
      IF array::len($${n}who) != 1 OR $${n}g.enabled != true OR $${n}g.subject != ${sub} OR $project_id NOT IN $${n}g.projects
        OR ($${n}sf != NONE AND $${n}sf.state != 'confirmed')
        ${kind==='actor'?'OR (SELECT * FROM ONLY $sid_fence) != NONE':''}
        ${executor?`OR ($${n}who[0].cloudAgent.coordinatorSub != NONE AND $${n}who[0].cloudAgent.coordinatorSub != $coordinator)
          OR ($task_lane != NONE AND $task_lane NOT IN ($${n}who[0].cloudAgent.lanes ?? []))
          OR ($next.target != NONE AND $next.target != ${sub})`:''} { THROW 'dual forbidden' };
      UPDATE ONLY ${grant} SET dualFence = (dualFence ?? 0) + 1;
    `;
  };
  const guardActor=(a?grantGuard('actor'):'')+(opts.ownerCoordinator?grantGuard('owner'):'')+(opts.targetExecutor?grantGuard('target'):'');
  const leaseGuard=mode==='claim' ? `IF array::len((SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$subject AND (lease.executorSessionId=$logical_session OR (lease.executorSessionId=NONE AND string::starts_with($logical_session ?? 'cloud:','cloud:'))) AND lease.expiresAt>time::unix(time::now()) LIMIT 1)) > 0 { THROW 'dual race' };`
    : mode==='cancel' ? `IF $old.kind!='dual_task' OR $old.tenantId!=$tenant OR $old.state NOT IN ['open','queued'] OR $old.lease!=NONE { THROW 'dual race' };`
    : mode==='held' ? `IF $old.state != 'claimed' OR $old.lease.sub != $subject OR $old.lease.sid != $sid OR $old.lease.id != $lease_id OR $old.lease.expiresAt <= time::unix(time::now()) { THROW 'dual lease' };`
    : mode==='expired' ? `IF $old.state != 'claimed' OR $old.lease.expiresAt > time::unix(time::now()) { THROW 'dual race' };`
    : mode==='release' ? `IF $old.state != 'claimed' OR $old.lease.id != $lease_id { THROW 'dual race' };`:'';
  const result=opts.result??view(next);
  try {
    const sql=`BEGIN;
      ${guardActor}
      ${(opts.ownerCoordinator||a?.identity==='coordinator')&&next.coordinatorId?`LET $ss=SELECT * FROM ONLY $seat_key;
        LET $sg=SELECT * FROM ONLY $seat_grant;
        IF $ss.kind!='dual_seat' OR $ss.state!='active' OR $ss.coordinatorId!=$seat_id OR $ss.coordinatorSub!=$coordinator
           OR $ss.tenantId!=$tenant OR $ss.scope!=$scope OR $project_id NOT IN $ss.projects
           OR !array::all($ss.projects.map(|$p| $p IN $sg.projects)) { THROW 'dual forbidden' };
        UPDATE ONLY $seat_key SET dualFence=(dualFence ?? 0)+1 RETURN NONE;`:''}
      ${opts.receipt ? "LET $prior = SELECT * FROM ONLY $receipt; IF $prior != NONE { IF $prior.digest != $signature { THROW 'dual conflict' }; RETURN $prior.result; };" : ''}
      LET $old = SELECT * FROM ONLY $record;
      IF ($old.version ?? 0) != $expected OR ($old != NONE AND ($old.coordinatorId ?? 'default') != $seat_id) { THROW 'dual race' };
      ${!before&&next.parentTaskId?`LET $parent=SELECT * FROM ONLY $parent_key;
        IF $parent.kind!='dual_task' OR $parent.state='done' OR $parent.coordinatorSub!=$coordinator OR $parent.tenantId!=$tenant OR $parent.scope!=$scope OR $parent.project!=$project_id OR ($parent.coordinatorId ?? 'default')!=$seat_id {THROW 'dual forbidden'};`:''}
      ${leaseGuard}
      ${opts.checks?sessionChecksSql:''}
      ${opts.canonicalTarget?"IF ('cloud:'+$target_who[0].cloudAgent.identityKey)!=$canonical_target {THROW 'dual forbidden'};":''}
      ${opts.admission?.length?admissionSql:''}
      ${opts.endingActivity?'LET $activity_at=<string>time::now(); '+appendToolActivitySql:''}
      ${opts.assets?.sql??''}
      ${opts.nudge?'':`${before ? 'UPDATE ONLY' : 'CREATE ONLY'} $record CONTENT $next;
      -- A heartbeat can commit without changing version. Preserve its newer lease
      -- when this business action keeps the same lease (e.g. owner_message).
      IF $old.lease != NONE AND $next.lease != NONE AND $old.lease.id = $next.lease.id { UPDATE ONLY $record SET lease=$old.lease; };
      UPDATE ONLY $record SET updatedAt=time::now();
      IF $old=NONE OR $old.state != $next.state { UPDATE ONLY $record SET stateEnteredAt=time::now(); }
      ELSE IF $old.stateEnteredAt != NONE { UPDATE ONLY $record SET stateEnteredAt=$old.stateEnteredAt; };`}
      ${opts.wake?reserveWakeSql:'LET $committed_result=$result;'}
      ${opts.nudge?'IF $remaining=0 { '+eventAppendSql+' };':eventAppendSql}
      CREATE ONLY $event CONTENT ${opts.nudge?'object::extend($entry,{wake:$fact})':'$entry'};
      ${opts.receipt ? `CREATE ONLY $receipt CONTENT {kind:"dual_receipt", digest:$signature, result:$committed_result, eventKey:$entry.eventKey ${opts.wake?',wakeId:$wake_spec.wakeId':''}};` : ''}
      RETURN $committed_result;
      COMMIT;`;
    const arr=await db.query<unknown[]>(sql,{...(opts.admission?.length?{admission_slots:opts.admission.map(sid=>({sid,ref:drainRef(next.tenantId,sid)}))}:{}),
      ...(opts.canonicalTarget?{canonical_target:opts.canonicalTarget}:{}),record:taskRef(next.taskId),event:new RecordId('audit','dual:'+eventKey),
      seat_id:taskSeat(next),seat_key:dualSeatRecord(next.tenantId,next.coordinatorSub,taskSeat(next)),seat_grant:coordinationRecord('grant',next.coordinatorSub),parent_key:next.parentTaskId?taskRef(next.parentTaskId):undefined,
      entry:{...body,...(next.lastExecutorSessionId||next.executorSessionId||next.lease?.executorSessionId?{executorSessionId: next.lease?.executorSessionId??next.executorSessionId??next.lastExecutorSessionId}:{}),at:new Date().toISOString()},...(opts.checks??{}),next,result,expected:before?.version??0,receipt:opts.receipt,signature:opts.signature,
      ...(opts.wake?{wake_spec:opts.wake,wake_activity:new RecordId('company_meta','dual:activity:'+next.taskId),wake_record:wakeRef(opts.wake.wakeId),
        wake_token_exp:Number.isSafeInteger(a?.tokenExp)?a!.tokenExp!:0}:{}),
      lease_id:before?.lease?.id,logical_session:next.lease?.executorSessionId??'cloud:',...(opts.endingActivity?{activity_tool:opts.endingActivity,activity_cap:DUAL_ACTIVITY_LIMIT}:{}),...(opts.assets?.vars??{}),
      registration:MCP_PRINCIPALS_RECORD,scope:next.scope,tenant:next.tenantId,project_id:next.project,coordinator:next.coordinatorSub,task_lane:next.lane,
      ...(opts.ownerCoordinator?{owner_subject:opts.ownerCoordinator,owner_grant:coordinationRecord('grant',opts.ownerCoordinator),owner_sub_fence:fenceRef('sub',opts.ownerCoordinator)}:{}),
      ...(opts.targetExecutor?{target_subject:opts.targetExecutor,target_grant:coordinationRecord('grant',opts.targetExecutor),target_sub_fence:fenceRef('sub',opts.targetExecutor)}:{}),...(a?{grant:coordinationRecord('grant',a.sub),sub_fence:fenceRef('sub',a.sub),
      sid_fence:fenceRef('session',a.sessionId),registration:MCP_PRINCIPALS_RECORD,subject:a.sub,identity:a.identity,
      scope:a.scope,tenant:a.tenantId,project_id:next.project,sid:a.sessionId}:{})});
    const confirmed=arr.slice().reverse().find(x=>x!==null && typeof x==='object' && !Array.isArray(x) && 'taskId' in (x as object)) as Output|undefined;
    if(!confirmed) throw new CompanyError('unavailable','事务回执缺失，请凭请求键核对');
    return confirmed;
  } catch(e) {
    if(e instanceof CompanyError)throw e;
    const m=e instanceof Error?e.message:'';
    if(m.includes('dual executor draining'))return drainDenied();
    if(/dual forbidden/.test(m))return denial();
    if(opts.receipt && opts.signature && !a && !opts.ownerCoordinator && !opts.targetExecutor){const prior=await replay(db,opts.receipt,opts.signature);if(prior)return prior;}
    if(/dual lease/.test(m))throw new CompanyError('lease_expired','执行会话或租约已过期');
    // Same conflict boundary as before; only classify the previously recognised alternatives.
    const match=/(dual race)|(dual conflict)|(asset race|report asset conflict)|(already exists)|(transaction.*(?:conflict|retry)|conflict.*transaction|read or write conflict)/i.exec(m);
    if(match)return conflict(match[1]?'tx_task_cas':match[2]?'tx_receipt_cas':match[3]?'tx_asset_conflict':match[4]?'tx_duplicate_record':'tx_storage_conflict');
    throw e;
  }
}
async function open(db:Surreal, input:Input, actor:string, a?:Who, trustedTenant?:string):Promise<Output>{
  const sub=a?.sub??key(input.coordinatorSub,'coordinatorSub'), project=key(input.project,'project');
  const provided=opt(input.taskId,'taskId');
  const title=provided && (input.title===undefined || input.title==='') ? '' : prose(input.title,'title',200), message=prose(input.message,'message'), rk=key(input.requestKey,'requestKey');
  const binding=a?undefined:await registered(db,sub);
  if(!a&&trustedTenant!==undefined&&binding?.tenantId!==trustedTenant)return denial();
  const requested=input.scope??binding?.scope;
  if(!a && (!isMcpScenarioScope(requested as string) || !binding!.allowedScopes.includes(requested as McpScenarioScope)))return denial();
  if(a && input.scope!==undefined && input.scope!==a.scope)return denial();
  if(a?.coordinatorId==='default'&&!provided)return invalid('default 仅兼容存量；请先打开协调席位');
  const existing=provided&&!a?await get(db,provided):undefined;
  const ownerSeat=!a&&!provided?await ownerResolveTaskSeat(db,{actor,tenantId:binding!.tenantId},{
    coordinatorSub:sub,coordinatorId:input.coordinatorId,scope:input.scope??(input.coordinatorId?undefined:requested),project,requestKey:rk}):undefined;
  const p=a??{...binding!,scope:ownerSeat?.scope??(existing&&!input.scope?existing.scope:requested as McpScenarioScope),
    coordinatorId:ownerSeat?.coordinatorId??existing?.coordinatorId??'default',clientKind:ownerSeat?.clientKind??existing?.clientKind,
    projects:ownerSeat?.projects??binding!.projects};
  if(input.coordinatorId!==undefined&&input.coordinatorId!==p.coordinatorId)return denial();
  if(p.identity!=='coordinator'||!p.projects.includes(project))return denial();
  const parentId=opt(input.parentTaskId,'parentTaskId');
  if(parentId){
    const parent=await get(db,parentId);
    if(!parent || parent.coordinatorSub!==sub || parent.project!==project || parent.scope!==p.scope || parent.tenantId!==p.tenantId || taskSeat(parent)!==p.coordinatorId || parent.state==='done')return denial();
  }
  const receipt=receiptRef(JSON.stringify(['open',actor,sub,p.tenantId,p.coordinatorId]),rk);
  const signature=digest('open',[sub,project,title,message,provided??null,parentId??null,...(input.scope!==undefined?[p.scope]:[]),...(input.participantSessions!==undefined?[input.participantSessions]:[])]);
  const prior=await replay(db,receipt,signature);
  if(prior){
    const previousTask=typeof prior.taskId==='string'?await get(db,prior.taskId):undefined;
    if(!previousTask || previousTask.coordinatorSub!==sub || previousTask.project!==project || previousTask.tenantId!==p.tenantId || previousTask.scope!==p.scope || taskSeat(previousTask)!==p.coordinatorId)return denial();
    return prior;
  }
  if(provided){
    const t=await get(db,provided);if(!t||t.coordinatorSub!==sub||t.project!==project||t.tenantId!==p.tenantId||t.scope!==p.scope||a)return denial();
    if(t.state==='done')return conflict();
    return change(db,t,{...t,ownerMessage:message,ownerMessageVersion:t.version+1,version:t.version+1},{action:'owner_message',actor,message},{ownerCoordinator:sub,receipt,signature,result:{...view({...t,version:t.version+1}),...(t.lastCoordinatorReply?{lastCoordinatorReply:t.lastCoordinatorReply}:{})}});
  }
  const t:Work={kind:'dual_task',taskId:uuid(),version:1,state:'open',coordinatorSub:sub,project,tenantId:p.tenantId,scope:p.scope,coordinatorId:p.coordinatorId,...(p.clientKind?{clientKind:p.clientKind}:{}),
    participants:[],teamBindingRequired:true,title,ownerMessage:message,...(!a?{ownerMessageVersion:1}:{}),...(parentId?{parentTaskId:parentId}:{})};
  if(a)t.participantSessions=await seatParticipantSessions(db,t,input.participantSessions);
  const checks=a?await checksFor(db,t,t.participantSessions??[]):undefined;
  for(let i=0;;i++){
    try{return await change(db,undefined,t,{action:a?'coordinator_open':'owner_open',actor,message,title},{actor:a,...(!a?{ownerCoordinator:sub}:{}),receipt,signature,checks});}
    catch(error){if(!(error instanceof CompanyError)||error.code!=='conflict'||i>=5)throw error;
      const prior=await replay(db,receipt,signature);if(prior)return prior;
      await new Promise(r=>setTimeout(r,4*(i+1)));
    }
  }
}
export async function ownerCancel(db:Surreal,input:Input,owner:{kind:string;sub:string;tenantId:string}):Promise<Output>{
  if(owner?.kind!=='owner'||!owner.tenantId||!owner.sub)return denial();
  if(Object.keys(input).some(k=>!['taskId','expectedVersion','requestKey','reason'].includes(k)))return invalid('参数无效');
  const id=key(input.taskId,'taskId'),expected=version(input.expectedVersion),reason=prose(input.reason,'reason',500);
  if(dualDisplayText(reason)!==reason)return invalid('原因含敏感材料');
  const t=await get(db,id);if(!t||t.tenantId!==owner.tenantId)return denial();
  const receipt=receiptRef(JSON.stringify(['owner_cancel',owner.tenantId,owner.sub]),key(input.requestKey,'requestKey'));
  const signature=digest('owner_cancel',[id,expected,reason]),previous=await replay(db,receipt,signature);
  if(previous)return previous;
  if(t.version!==expected||!['open','queued'].includes(t.state)||t.lease)return conflict();
  return change(db,t,{...t,state:'done',resolution:'cancelled',version:t.version+1},
    {action:'owner_cancel',actor:owner.sub,message:reason},{guard:'cancel',receipt,signature});
}
export const ownerOpen = (db:Surreal,input:Input,actor:string,trustedTenant?:string) => open(db,input,actor,undefined,trustedTenant);

// Match an active Events subscription before attempting the legacy channel.
// A fenced journal receipt identifies the wake even when no old runner reservation exists.
async function completeEventWake(db:Surreal,receipt:RecordId,result:Output,a:Who,sent:number,matched:number,pending=0):Promise<Output>{
  const fact={at:new Date().toISOString(),kind:'webhook',status:sent>0?'sent':pending>0?'pending':'failed',...(sent>0||pending>0?{}:{reason:'delivery_unconfirmed'})};
  const wake={attempted:matched>0,channelKind:'webhook',status:fact.status,at:fact.at,...('reason' in fact?{reason:fact.reason}:{})};
  const final={...result,wake};
  if(pending>0&&sent===0)return final; // winner will record the eventual bounded outcome.
  try{
    const r=await db.select<Receipt & {wakeId?:string;eventWake?:boolean}>(receipt);
    const t=await get(db,String(result.taskId));
    if(!r?.eventKey||!t)return final;
    if(r.eventWake)return r.result;
    const eventKey=r.eventKey+':mcp-event-wake';
    await db.query(`BEGIN;
      LET $prev=SELECT * FROM ONLY $ref;
      IF ($prev.eventWake ?? false) != true {
        UPDATE ONLY $ref SET result.wake=$wake,eventWake=true;
        IF $oldWake!=NONE { UPDATE ONLY $oldWake SET stage='finished',outcome=$fact WHERE stage='reserved'; };
        LET $current=SELECT * FROM ONLY $task;
        LET $old_activity=SELECT * FROM ONLY $activity;
        IF $current.version=$version AND ($wakeId=NONE OR $old_activity.lastWakeId=$wakeId) {
          UPSERT ONLY $activity MERGE {kind:'dual_activity',taskId:$taskId,project:$project,tenantId:$tenantId,scope:$scope,coordinatorSub:$sub,lastWake:$fact};
        };
        CREATE ONLY $audit CONTENT $event;
      }; COMMIT;`,{ref:receipt,wake,fact,oldWake:r.wakeId?wakeRef(r.wakeId):undefined,wakeId:r.wakeId,
        activity:new RecordId('company_meta','dual:activity:'+t.taskId),task:taskRef(t.taskId),version:result.version,
        taskId:t.taskId,project:t.project,tenantId:a.tenantId,scope:a.scope,sub:a.sub,
        audit:new RecordId('audit','dual:'+eventKey),event:{kind:'dual_event',eventKey,action:'executor_wake',taskId:t.taskId,version:result.version,
          project:t.project,coordinatorSub:a.sub,scope:a.scope,tenantId:a.tenantId,actor:a.sub,at:fact.at,wake:fact}});
    return (await db.select<Receipt>(receipt))?.result??final;
  }catch{return (await db.select<Receipt>(receipt).catch(()=>undefined))?.result??final;}
}

async function issue(db:Surreal,a:Who,args:Input,trace:{attempts:number},runner?:ExecutorWakeRunner,eventHost?:EventHost):Promise<Output> {
  const t=owned(a,await get(db,key(args.taskId,'taskId'))), expected=version(args.expectedVersion), action=key(args.action,'action'),
    msg=action==='nudge'?(args.message===undefined?'':prose(args.message,'message',500)):prose(args.message,'message'), rk=key(args.requestKey,'requestKey'), reportId=opt(args.reportId,'reportId'),
    target=opt(args.executorSub,'executorSub'),lane=opt(args.lane,'lane');
  const receipt=receiptRef(JSON.stringify(a.coordinatorId==='default'?['command',a.sub]:['command',a.tenantId,a.sub,a.coordinatorId]),rk),signature=digest(action,[t.taskId,expected,msg,reportId,target,lane,
    ...(args.executorSessionId!==undefined||args.modules!==undefined||args.taskType!==undefined?[args.executorSessionId??null,args.modules??null,args.taskType??null]:[])]);
  // Route fencing is receipt-scoped across concurrent calls and restarts,
  // before the first network side effect. A changed subscription snapshot
  // must never turn the same dispatch into both MCP Events and a static webhook.
  // 'legacy' is the historical receipt discriminator; it now means static/pull only.
  const chooseRoute=async(route:'events'|'legacy')=>{
    for(let attempt=0;attempt<6;attempt++){
      try{
        await db.query("UPDATE ONLY $r SET wakeRoute=$route WHERE wakeRoute=NONE RETURN NONE;",{r:receipt,route});
        const current=await db.select<Receipt>(receipt);
        if(current?.wakeRoute)return current.wakeRoute;
      }catch{}
      await new Promise(resolve=>setTimeout(resolve,10*(attempt+1)));
    }
    throw new CompanyError('unavailable','唤醒路线回执未确认');
  };
  const finish=async(out:Output)=>{
    if(['dispatch','supplement','rework','next'].includes(action)){
      const sid=out.executorSessionId;
      if(typeof sid==='string'&&sid.startsWith('paseo:')){
        const now=await get(db,t.taskId).catch(()=>undefined);
        if(now?.state==='queued'&&now.version===out.version&&now.executorSessionId===sid&&now.target){
          const wake=await queuePaseoWake(db,{taskId:now.taskId,version:now.version,project:now.project,executorSessionId:sid,
            subject:a.sub,sessionId:a.sessionId,...(a.authRevision?{authRevision:a.authRevision}:{}),tenantId:a.tenantId,scope:a.scope,coordinatorId:a.coordinatorId!,executorSub:now.target,tokenExp:a.tokenExp});
          return {...out,wake};
        }
        return out;
      }
    }
    if(eventHost && ['dispatch','supplement','rework','next','nudge'].includes(action)
        && (out.wake as Output|undefined)?.status!=='cooldown'){
      const saved=await db.select<Receipt>(receipt);
      if(saved?.eventWake)return saved.result;
      if(saved?.wakeRoute==='legacy')return completeWake(db,receipt,out,a.roles,runner);
      if(saved?.eventKey){
        const sent=await deliverEvent(db,a.tenantId,saved.eventKey,eventHost,async()=>{
          if(await chooseRoute('events')!=='events')throw new CompanyError('conflict','唤醒路线已确定');
        }).catch(()=>undefined);
        // An inconclusive subscription lookup is not permission to use a second transport.
        const selected=await chooseRoute(!sent||sent.matched>0?'events':'legacy').catch(()=>undefined);
        if(selected!=='legacy'){
          return completeEventWake(db,receipt,out,a,sent?.sent??0,sent?.matched??0,sent?.pending??0);
        }
      }
    }
    return completeWake(db,receipt,out,a.roles,runner);
  };
  const prior=await replay(db,receipt,signature);if(prior)return finish(prior);
  if(t.version!==expected)return conflict('expected_version_mismatch');
  const wake=(executorSub:string,wakeKind:WakeSpec['wakeKind'],event:WakeSpec['event'],n:number):WakeSpec=>({
    subject:a.sub,sessionId:a.sessionId,...(a.authRevision?{authRevision:a.authRevision}:{}),tenantId:a.tenantId,scope:a.scope,taskId:t.taskId,project:t.project,
    version:n,executorSub,wakeId:uuid(),wakeKind,event,at:new Date().toISOString(),
  });
  const commit=async(call:()=>Promise<Output>)=>{
    for(let i=0;;i++){trace.attempts++;try{return await finish(await call());}catch(error){
      if(!(error instanceof CompanyError)||error.code!=='conflict')throw error;
      const seen=await replay(db,receipt,signature);if(seen)return finish(seen);
      if(i>=5||(await get(db,t.taskId))?.version!==expected)throw error;
      await new Promise(r=>setTimeout(r,4*(i+1)));
    }}
  };
  if(action==='nudge'){
    if(args.executorSessionId!==undefined||args.modules!==undefined||args.taskType!==undefined)return invalid('催办不接受新派工参数');
    if((t.state!=='queued'&&t.state!=='claimed')||reportId||lane)return conflict();
    const to=t.target??t.lease?.sub??t.lastExecutor;
    if(!to)return invalid('该任务尚无可催办的明确执行者');
    if(target!==undefined&&target!==to)return denial();
    if(t.executorSessionId?.startsWith('paseo:')){
      await seatSession(db,t,t.executorSessionId);
      // No extra send for a nudge on the same version; the original version-bound
      // operation already owns the one permissible native delivery.
      return {...view(t),wake:{status:t.state==='claimed'?'busy':'pull_only'}};
    }
    const kind=await targetOK(db,t,to,t.lane),spec=wake(to,kind,'nudge',t.version);
    return commit(()=>change(db,t,t,{action,actor:a.sub,executorSub:to,recipientSub:to,...(msg?{message:dualDisplayText(msg)}:{})},
      {actor:a,targetExecutor:to,receipt,signature,nudge:true,wake:spec}));
  }
  // Boss dialogue is not an employee-to-employee message or a verdict: it cannot consume a pending report.
  if(action==='reply_owner'){
    if(target||lane||reportId||args.executorSessionId!==undefined||args.modules!==undefined||args.taskType!==undefined||t.state==='done'||!t.ownerMessageVersion||t.ownerMessageVersion===t.ownerReplyVersion)return conflict();
    const n={...t,version:t.version+1,ownerReplyVersion:t.ownerMessageVersion,lastCoordinatorReply:msg};
    trace.attempts++;
    return change(db,t,n,{action,actor:a.sub,message:msg},{actor:a,receipt,signature});
  }
  const reply=['accept','rework','next'].includes(action);
  if(reply){
    if(t.state!=='awaiting_reply')return conflict('reply_state_mismatch');
    if(!t.reportId||t.reportId!==reportId)return conflict('reply_report_mismatch');
  }else if(action==='dispatch' ? t.state!=='open'||reportId!==undefined :
     action==='supplement' ? t.state!=='blocked'||reportId!==undefined : true)return conflict();
  if(action==='accept'&&(target||lane||args.executorSessionId!==undefined||args.modules!==undefined||args.taskType!==undefined))return invalid('通过不接受下一步派工参数');
  const next={...t,version:t.version+1};
  let spec:WakeSpec|undefined,admission:string[]|undefined,canonicalTarget:string|undefined;
  let checks:Awaited<ReturnType<typeof checksFor>>|undefined;
  if(action==='accept'){next.state='done';next.affinity=affinityTransition(next.affinity,'accept',new Date().toISOString());}
  else {
    // Old unmarked in-flight work keeps the original subject/OAuth-lease contract.
    // New work snapshots its team, and explicit targets can never bypass this snapshot.
    if(action!=='dispatch' && target!==undefined && target!==t.lastExecutor)return denial();
    let to=action==='dispatch'?target:t.lastExecutor;
    const nextLane=lane??t.lane;
    if(action==='dispatch'&&t.teamBindingRequired&&t.participantSessions===undefined){next.participantSessions=await seatParticipantSessions(db,{...t,lane:nextLane});if(!next.participantSessions.length)return denial();}
    next.affinity=affinityDispatch({...args,message:msg},next.affinity);
    if(action==='rework')next.affinity=affinityTransition(next.affinity,'rework',new Date().toISOString());
    let sid=args.executorSessionId===undefined?undefined:typeof args.executorSessionId==='string'?args.executorSessionId:invalid('executorSessionId 无效');
    if(action!=='dispatch'&&t.lastExecutorSessionId&&(t.participantSessions!==undefined||t.executorSessionId!==undefined)){
      if(sid&&sid!==t.lastExecutorSessionId)return denial();
      sid=t.lastExecutorSessionId;
    }
    if(action!=='dispatch'&&(!t.lastExecutorSessionId||!t.participantSessions&&!t.executorSessionId)&&sid)return denial();
    // Owner-open/in-flight legacy records have no participantSessions. They may finish
    // their existing subject-directed flow; explicit session targeting always requires a team.
    if(next.participantSessions!==undefined||sid!==undefined){
      if(to&&!sid)sid=await executorSession(db,{...a,sub:to,identity:'executor'}); // only canonical cloud identity; seatSession verifies the grant below
      if(sid){
        const member=await seatSession(db,{...t,lane:nextLane},sid);
        if(to&&to!==member.sub)return denial();
        if(next.participantSessions!==undefined&&!next.participantSessions.includes(sid))return denial();
        to=member.sub;next.executorSessionId=sid;
        checks=t.participantSessions===undefined&&t.teamBindingRequired&&next.participantSessions!==undefined?await checksFor(db,{...t,lane:nextLane},next.participantSessions):await checksFor(db,{...t,lane:nextLane},[sid],to);
      }else{
        if(action!=='dispatch')return denial();
        const ids=await seatParticipantSessions(db,{...t,lane:nextLane},next.participantSessions);
        if(!ids.length)return denial();
        const states=await drainStates(db,t.tenantId,ids);
        admission=ids.filter(id=>!states.get(id)!.draining);
        if(!admission.length)return drainDenied();
        // Do not notify a stopped slot of this new pool task. The immutable open-time
        // whitelist can only narrow; a previously directed task is never changed.
        next.participantSessions=admission;
        checks=await checksFor(db,{...t,lane:nextLane},admission);
        delete next.executorSessionId;
      }
    }
    if(to){const kind=await targetOK(db,t,to,nextLane);if(kind!=='pull_only'&&!next.executorSessionId?.startsWith('paseo:'))spec=wake(to,kind,action as WakeSpec['event'],next.version);}
    if(to&&action==='dispatch'){
      const id=next.executorSessionId??await executorSession(db,{...a,sub:to,identity:'executor'});
      admission=[id];if(id.startsWith('cloud:'))canonicalTarget=id;
    }
    if(to)next.target=to;else delete next.target;
    if(nextLane)next.lane=nextLane;else delete next.lane;
    next.state='queued';next.instruction=msg;delete next.reportId;
  }
  return commit(()=>change(db,t,next,{action,actor:a.sub,message:msg,...((t.lastExecutor??next.target)?{executorSub:t.lastExecutor??next.target}:{}),...(next.target?{recipientSub:next.target}:{}),...(reportId?{reportId}:{})},{actor:a,...(action!=='accept'&&next.target?{targetExecutor:next.target}:{}),receipt,signature,wake:spec,checks,admission,canonicalTarget}));
}
const queueScope="(scope IN $direct_scopes AND (scope=$scope OR target=$subject))";
const eligible = (scoped='scope=$scope')=>`kind='dual_task' AND tenantId=$tenant AND ${scoped} AND project IN $projects
  AND ($project_id=NONE OR project=$project_id) AND ($chosen_lane=NONE OR lane=$chosen_lane)
  AND ($bound=NONE OR coordinatorSub=$bound) AND (target=NONE OR target=$subject)
  AND (lane=NONE OR lane IN $lanes) AND (executorSessionId=NONE OR executorSessionId=$logical_session) AND (participantSessions=NONE OR $logical_session IN participantSessions) AND (participantSessions!=NONE OR (teamBindingRequired!=true AND (executorSessionId!=NONE OR string::starts_with($logical_session,'cloud:'))))`;
const heldView=(t:Work)=>({status:'claimed',next:{taskId:t.taskId,title:t.title,project:t.project,scope:t.scope,version:t.version,
  coordinatorSub:t.coordinatorSub,instruction:t.instruction,...(t.lease?.executorSessionId?{executorSessionId:t.lease.executorSessionId}:{}),leaseId:t.lease!.id,expiresAt:t.lease!.expiresAt,
  guidance:'持本会话租约用 task_submit 提交真实测试报告，或 task_block 说明阻塞。图片先调用 report_assets_prepare 批量登记，再直传至返回地址；正文引用 asset://<assetId> 并提交对应 assetIds。不要发自由聊天或把签名地址写进正文。'}});
type ProgressInput={taskId:string;leaseId:string;progressNote:string;project?:string;lane?:string};
function progressInput(args:Input):ProgressInput|undefined{
  if(args.progressTaskId===undefined && args.leaseId===undefined && args.progressNote===undefined)return undefined;
  const taskId=key(args.progressTaskId,'progressTaskId'),leaseId=key(args.leaseId,'leaseId');
  if(typeof args.progressNote!=='string'||!args.progressNote.trim()||args.progressNote.length>500)return invalid('progressNote 不能为空或超过 500 字');
  // Sanitize before persistence, not merely on read. Trim after redaction if a
  // replacement grew the string; never copy signed URLs, secrets or controls.
  let note=dualDisplayText(args.progressNote.trim().replace(/[\x00-\x1f\x7f]/g,' '));
  if(note.length>500){const end=note.charCodeAt(499)>=0xd800&&note.charCodeAt(499)<=0xdbff?499:500;note=note.slice(0,end);}
  return {taskId,leaseId,progressNote:note,project:opt(args.project,'project'),lane:opt(args.lane,'lane')};
}
type Renewal={taskId:string;leaseId:string;expiresAt:number;lastHeartbeatAt:string};
type HeldToolLease={taskId:string;leaseId:string;project?:string;lane?:string;executorSessionId?:string};
/** Pin a long-running utility to the lease at invocation, without claiming or renewing.
 * A response after a submit/reclaim must not refresh a successor task or another project.
 * All authoritative fences are revalidated at the actual write. */
export async function heldDualToolLease(db:Surreal,actor:DualActor,project?:string):Promise<HeldToolLease|undefined>{
  if(actor.identity!=='executor'||(project!==undefined&&!actor.projects.includes(project)))return undefined;
  const [rows]=await db.query<[HeldToolLease[]]>(`SELECT taskId,lease.id AS leaseId,lease.executorSessionId AS executorSessionId,project FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩
    WHERE kind='dual_task' AND state='claimed' AND ${queueScope} AND ($tenant=NONE OR tenantId=$tenant) AND project IN $projects
    AND ($project=NONE OR project=$project) AND lease.sub=$subject AND lease.sid=$sid AND lease.expiresAt>time::unix(time::now()) LIMIT 2;`,
    {scope:actor.scope,direct_scopes:actor.queueScopes??[actor.scope],tenant:actor.tenantId,projects:actor.projects,project,subject:actor.sub,sid:actor.sessionId});
  return rows?.length===1?rows[0]:undefined;
}
/** After a successful tool only: re-read grant + session fences and lease under a
 * transaction that serializes revocation, claim, release and submission. No
 * main event/version or updatedAt changes; expired leases are never revived. */
export async function renewDualLease(db:Surreal,actor:DualActor,progress?:ProgressInput,tool?:DualActivityTool,expected?:HeldToolLease|null):Promise<Renewal|undefined>{
  if(actor.identity!=='executor')return undefined;
  let a=await caller(db,actor);
  if(tool!==undefined&&(!isDualActivityTool(tool)||tool==='task_submit'||tool==='task_block'||(!progress&&expected===undefined)))
    return invalid('活动工具或绑定无效'); // Terminal activity belongs only in receive's receipt transaction.
  if(expected===null)return undefined; // No matching lease at invocation; never renew a later claim.
  const match=progress??expected??await heldDualToolLease(db,actor);
  if(progress && ((progress.project&&!a.projects.includes(progress.project))||(progress.lane&&!a.lanes?.includes(progress.lane))))return denial();
  const chosen=match?.taskId?await get(db,match.taskId):undefined;
  if(!chosen)return undefined;
  a=forExecutorTask(a,chosen);
  const logical=await executorSession(db,a,chosen.lease?.executorSessionId);
  const checks=chosen.participantSessions!==undefined||chosen.executorSessionId!==undefined?await checksFor(db,chosen,[logical],a.sub):undefined;
  const vars={...(checks??{}),logical_session:logical,projects:a.projects,scope:a.scope,tenant:a.tenantId,project_id:match?.project,chosen_lane:match?.lane,
    subject:a.sub,sid:a.sessionId,bound:a.coordinatorSub,lanes:a.lanes??[],task_id:match?.taskId,lease_id:match?.leaseId,note:progress?.progressNote,activity_tool:tool,activity_cap:DUAL_ACTIVITY_LIMIT,
    grant:coordinationRecord('grant',a.sub),sub_fence:fenceRef('sub',a.sub),sid_fence:fenceRef('session',a.sessionId),registration:MCP_PRINCIPALS_RECORD,
    seconds:DUAL_LEASE_SECONDS,max_notes:DUAL_PROGRESS_LIMIT};
  for(let attempt=0;attempt<5;attempt++){
    try {
      const result=await db.query<unknown[]>(`BEGIN;
        LET $old = (SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE ${eligible()}
          AND state='claimed' AND lease.sub=$subject AND lease.sid=$sid AND lease.expiresAt>time::unix(time::now())
          AND ($task_id=NONE OR taskId=$task_id) AND ($lease_id=NONE OR lease.id=$lease_id) LIMIT 1)[0];
        IF $old=NONE { THROW 'dual no lease' };
        LET $g=SELECT * FROM ONLY $grant;
        LET $sf=SELECT * FROM ONLY $sub_fence;
        LET $who=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$e| $e.sub=$subject AND $e.enabled=true AND $e.cloudAgent.identity='executor' AND $scope IN ($e.cloudAgent.allowedScopes ?? [$e.cloudAgent.scope]) AND $e.cloudAgent.tenantId=$tenant);
        IF array::len($who)!=1 OR $g.enabled!=true OR $g.subject!=$subject OR $old.project NOT IN $g.projects
          OR ($sf!=NONE AND $sf.state!='confirmed') OR (SELECT * FROM ONLY $sid_fence)!=NONE
          OR ($who[0].cloudAgent.coordinatorSub!=NONE AND $who[0].cloudAgent.coordinatorSub!=$old.coordinatorSub)
          OR ($old.lane!=NONE AND $old.lane NOT IN ($who[0].cloudAgent.lanes ?? []))
          OR ($old.target!=NONE AND $old.target!=$subject) { THROW 'dual forbidden' };
        UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1;
        ${checks?sessionChecksSql:''}
        LET $now=time::now();
        IF $old.lease.expiresAt<=time::unix($now) { THROW 'dual no lease' };
        LET $expires=IF $old.lease.expiresAt>time::unix($now)+$seconds { $old.lease.expiresAt } ELSE { time::unix($now)+$seconds };
        LET $at=<string>$now;
        LET $activity=type::record('company_meta','dual:activity:'+$old.taskId);
        LET $prior=SELECT recentProgress,leaseId,executorSub,progressNote FROM ONLY $activity;
        LET $history=$prior.recentProgress ?? [];
        LET $notes=IF $note!=NONE {array::append($history,{at:$at,progressNote:$note,executorSub:$subject,leaseId:$old.lease.id,version:$old.version})} ELSE {$history};
        LET $start=IF array::len($notes)>$max_notes {array::len($notes)-$max_notes} ELSE {0};
        LET $latest=IF $note!=NONE {$note} ELSE IF $prior.leaseId=$old.lease.id AND $prior.executorSub=$subject {$prior.progressNote} ELSE {NONE};
        UPDATE ONLY $old.id SET lease.expiresAt=$expires;
        UPSERT $activity SET kind='dual_activity',taskId=$old.taskId,project=$old.project,coordinatorSub=$old.coordinatorSub,
          tenantId=$old.tenantId,scope=$old.scope,executorSub=$subject,leaseId=$old.lease.id,lastHeartbeatAt=$at,
          progressNote=$latest,recentProgress=array::slice($notes,$start,array::len($notes)) RETURN NONE;
        ${tool?'LET $activity_at=$at; '+appendToolActivitySql:''}
        RETURN {taskId:$old.taskId,leaseId:$old.lease.id,expiresAt:$expires,lastHeartbeatAt:$at};
        COMMIT;`,vars);
      const renewed=result.find(x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&'leaseId' in x&&'expiresAt' in x) as Renewal|undefined;
      if(progress&&!renewed)throw new CompanyError('lease_expired','执行会话或租约已过期或非本人持有');
      return renewed;
    }catch(e){
      if(e instanceof CompanyError)throw e;
      const m=e instanceof Error?e.message:'';
      if(/dual forbidden/.test(m))return denial();
      if(/dual no lease/.test(m)){if(progress)throw new CompanyError('lease_expired','执行会话或租约已过期或非本人持有');return undefined;}
      if(/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict/i.test(m)&&attempt<4)continue;
      throw e;
    }
  }
  return undefined;
}
async function release(db:Surreal,t:Work,reason:'lease_expired'|'lease_revoked'){
  const n={...t,state:'queued' as const,version:t.version+1,lastReleasedSlot:{sub:t.lease!.sub,...(t.lease!.executorSessionId?{sessionId:t.lease!.executorSessionId}:{})}};delete n.lease;
  await change(db,t,n,{action:reason,actor:'system',executorSub:t.lease!.sub},{guard:reason==='lease_expired'?'expired':'release'});
}
async function pull(db:Surreal,a:Who,args:Input,slot:Awaited<ReturnType<typeof executorSlot>>):Promise<Output>{
  const claim=args.claim===true, project=opt(args.project,'project'), lane=opt(args.lane,'lane');
  if((project && !slot.projects.includes(project))||(lane && !a.lanes?.includes(lane)))return denial();
  const logical=slot.id;
  const member=await db.select<{kind:string;tenantId:string;sessionId:string;coordinatorSub:string;coordinatorId:string;executorSub:string}>(teamMemberRef(a.tenantId,logical));
  const validMember=member?.kind==='dual_team_member'&&member.tenantId===a.tenantId&&member.sessionId===logical&&member.executorSub===a.sub?member:undefined;
  const vars={direct_scopes:slot.scopes,logical_session:logical,drain_ref:drainRef(a.tenantId,logical),member_seat:validMember?.coordinatorId,member_coord:validMember?.coordinatorSub,projects:slot.projects,scope:slot.scopes.includes(a.scope)?a.scope:undefined,tenant:a.tenantId,project_id:project,chosen_lane:lane,subject:a.sub,sid:a.sessionId,bound:a.coordinatorSub,lanes:a.lanes??[]};
  // A moved or removed member must not get another seat's queued task or starve its own queue.
  const pullEligible=eligible(queueScope)+" AND ((participantSessions=NONE AND executorSessionId=NONE AND teamBindingRequired!=true) OR ($member_seat!=NONE AND coordinatorId=$member_seat AND coordinatorSub=$member_coord))";
  for(let attempt=0;attempt<5;attempt++){
    const [held]=await db.query<[Work[]]>(`SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE ${pullEligible} AND state='claimed' AND lease.sub=$subject AND lease.sid=$sid AND (lease.executorSessionId=$logical_session OR (lease.executorSessionId=NONE AND string::starts_with($logical_session,'cloud:'))) AND lease.expiresAt>time::unix(time::now()) ORDER BY taskId LIMIT 1;`,vars);
    if(held[0]){
      forExecutorTask(a,held[0]);
      if(held[0].participantSessions!==undefined||held[0].executorSessionId!==undefined)await seatSession(db,held[0],logical);
      return heldView(held[0]);
    }
    // A session cannot acquire two instructions by racing two scoped pulls.
    {
      const [other]=await db.query<[string[]]>("SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$subject AND (lease.executorSessionId=$logical_session OR (lease.executorSessionId=NONE AND string::starts_with($logical_session,'cloud:'))) AND lease.expiresAt>time::unix(time::now()) LIMIT 1;",vars);
      if(other.length)return {status:'busy',next:null};
    }
    // A queued slot-specific instruction predates drain (new directs are fenced).
    // A pool offer by itself is NOT assigned work. A released lease of this same
    // slot, or the original author's same-task follow-up, may still finish.
    const ownedBySlot=`(executorSessionId=$logical_session OR (executorSessionId=NONE AND target=$subject AND string::starts_with($logical_session,'cloud:'))
      OR lastExecutorSessionId=$logical_session OR lastReleasedSlot.sessionId=$logical_session
      OR (lastReleasedSlot.sub=$subject AND lastReleasedSlot.sessionId=NONE AND string::starts_with($logical_session,'cloud:'))
      OR (lease.sub=$subject AND (lease.executorSessionId=$logical_session OR (lease.executorSessionId=NONE AND string::starts_with($logical_session,'cloud:')))))`;
    const [available]=await db.query<[Work[]]>(`SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE ${pullEligible} AND ((SELECT VALUE draining FROM ONLY $drain_ref)!=true OR ${ownedBySlot}) AND (state='queued' OR (state='claimed' AND lease.expiresAt<=time::unix(time::now()))) ORDER BY updatedAt,taskId LIMIT 1;`,vars);
    if(!available[0])return {status:'idle',next:null};
    const t=omitRecord(available[0]),taskActor=forExecutorTask(a,t);
    if(!claim){if(t.participantSessions!==undefined||t.executorSessionId!==undefined)await seatSession(db,t,logical);return {status:'available',next:null,guidance:'有可领取指令；调用 work_next(claim=true) 后获取正文。'};}
    try {
      if(t.state==='claimed'){await release(db,t,'lease_expired');continue;}
      const checks=t.participantSessions!==undefined||t.executorSessionId!==undefined?await checksFor(db,t,[logical],a.sub):undefined;
      const [stamp]=await db.query<[number]>('RETURN time::unix(time::now());');
      const n:Work={...t,state:'claimed',version:t.version+1,participants:[...new Set([...t.participants,a.sub])],
        lease:{id:uuid(),sub:a.sub,sid:a.sessionId,executorSessionId:logical,expiresAt:Number(stamp)+leaseSeconds},
        affinity:affinityTransition(t.affinity,'claim',new Date().toISOString())};
      const directed=t.executorSessionId===logical||(!t.executorSessionId&&t.target===a.sub&&logical.startsWith('cloud:'))||t.lastExecutorSessionId===logical
        ||t.lastReleasedSlot?.sessionId===logical||(!t.lastReleasedSlot?.sessionId&&t.lastReleasedSlot?.sub===a.sub&&logical.startsWith('cloud:'));
      await change(db,t,n,{action:'claim',actor:a.sub,executorSub:a.sub},{actor:taskActor,guard:'claim',checks,admission:directed?undefined:[logical]});
      return heldView(n);
    }catch(e){if(e instanceof CompanyError && (e.code==='conflict'||e.code==='executor_draining'))continue;throw e;}
  }
  throw new CompanyError('conflict','队列正在并发变化，请重试领取',true);
}
async function receive(db:Surreal,a:Who,tool:string,args:Input,store?:ReportStore,handoffs=0):Promise<Output>{
  const id=key(args.taskId,'taskId'),lease=key(args.leaseId,'leaseId'),rk=key(args.requestKey,'requestKey');
  const report=tool==='task_submit',msg=prose(report?args.reportMarkdown:args.reason,report?'reportMarkdown':'reason',report?60000:8000);
  const t=await get(db,id);
  if(!t)return denial();
  a=forExecutorTask(a,t);
  if(!executorScope(a,t))return denial();
  const parsed=report?reportAssetInput(args):undefined;
  // Preserve phase-one receipt digests for text-only calls; normalize image metadata for retries.
  const receipt=receiptRef(JSON.stringify(['receive',a.sub,a.sessionId]),rk),signature=digest(tool,[id,lease,msg,...(parsed?.assetIds.length?[parsed.assetIds,parsed.localHints]:[]),...(args.touchedModules!==undefined?[args.touchedModules]:[])]);
  const afterCommit = async(result:Output) => {
    // Only an authenticated, committed image report can trigger low-water reclamation here.
    // Keep the immutable receipt unchanged even if storage cleanup needs a later normal request.
    if(report && store && parsed?.assetIds.length)await sweepReportAssets(db,store,store.maxBytes,true).catch(()=>undefined);
    return result;
  };
  const prior=await replay(db,receipt,signature);if(prior)return afterCommit(prior);
  if(t.state!=='claimed'||!t.lease||t.lease.sub!==a.sub||t.lease.sid!==a.sessionId||t.lease.id!==lease)return denial();
  const logical=await executorSession(db,a,t.lease.executorSessionId);
  const checks=t.participantSessions!==undefined||t.executorSessionId!==undefined?await checksFor(db,t,[logical],a.sub):undefined;
  const n:Work={...t,state:report?'awaiting_reply':'blocked',version:t.version+1,lastExecutor:a.sub,
    ...(t.lease.executorSessionId?{lastExecutorSessionId:logical}:{}),
    affinity:report?affinityTransition(affinitySubmit(args,t.affinity),'report',new Date().toISOString()):t.affinity};delete n.lease;
  if(report)n.reportId=uuid();else delete n.reportId;
  // Validate external objects before the DB transaction. A failure leaves the original lease and
  // report untouched. The activation statement independently CAS-checks the pending objects
  // inside the same transaction as the lease, immutable journal and idempotency receipt.
  const assets=report?await prepareReportAssets(db,a,id,lease,n.reportId!,args,store):undefined;
  // Wake and tool activity are out-of-band. A benign concurrent activity/permission
  // write can create a storage conflict without changing the task or its lease.
  // Retry the same CAS/receipt, never re-authorize a stale lease or resubmit an external effect.
  for(let attempt=0;;attempt++){
    try {
      const committed=await change(db,t,n,{action:report?'report':'block',actor:a.sub,executorSub:a.sub,message:msg,...(n.reportId?{reportId:n.reportId}:{}),...(assets?.assetIds.length?{assetIds:assets.assetIds}:{})},
        {actor:a,guard:'held',receipt,signature,assets,checks,endingActivity:report?'task_submit':'task_block'});
      return afterCommit(committed);
    }catch(e){
      if(!(e instanceof CompanyError)||e.code!=='conflict'||attempt>=4)throw e;
      const prior=await replay(db,receipt,signature);if(prior)return afterCommit(prior);
      const current=await get(db,id);
      if(!current||current.state!=='claimed'||current.lease?.id!==lease||current.lease.sub!==a.sub||current.lease.sid!==a.sessionId||!executorScope(a,current))throw e;
      if(current.version!==t.version){
        // Seat handoff changes routing/version but must not retire a still-owned execution lease.
        if(handoffs>=3||taskSeat(current)===taskSeat(t))throw e;
        return receive(db,a,tool,args,store,handoffs+1);
      }
    }
  }
}
/** Existing VPS minute worker runs this bounded sweep; expired holders also lose authorization
 * at the database clock deadline even if cron is unavailable. Claim performs the same CAS recovery. */
export async function expireDualLeases(db:Surreal):Promise<number>{
  const [rows]=await db.query<[Work[]]>("SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.expiresAt<=time::unix(time::now()) ORDER BY taskId LIMIT 50;");
  let count=0;
  for(const row of rows??[])try{await release(db,omitRecord(row),'lease_expired');count++;}catch(e){if(!(e instanceof CompanyError && e.code==='conflict'))throw e;}
  return count;
}
/** Append-only journal keyed by task and monotonic version. Paging is by per-task sequence (not an unstable OFFSET). */
export async function ownerAudit(db:Surreal,input:Input,store?:ReportStore,trustedTenant?:string) {
  const coordinator=opt(input.coordinatorSub,'coordinatorSub'),executor=opt(input.executorSub,'executorSub'),
    project=opt(input.project,'project'),taskId=opt(input.taskId,'taskId'),after=opt(input.after,'after');
  const limit=input.limit??20;
  if(!Number.isInteger(limit)||Number(limit)<1||Number(limit)>100)return invalid('limit 范围 1..100');
  // Seek inside this exact task's monotonic journal rather than walking unrelated audit keys.
  const auditRange=new RecordIdRange('audit',new BoundIncluded(taskId?'dual:'+taskId+':':'dual:'),new BoundExcluded(taskId?'dual:'+taskId+';':'dual;'));
  const taskRecords=taskId?taskRef(taskId):new RecordIdRange('company_meta',new BoundIncluded('dual:task:'),new BoundExcluded('dual:task;'));
  type AuditRow=Entry & {eventKey:string;taskId:string;version:number;at:string;wake?:unknown;executorSessionId?:string};
  const result=await db.query<[unknown,AuditRow[]]>(`
    LET $allowed_tasks = IF $executor != NONE { SELECT VALUE taskId FROM $taskRecords WHERE kind='dual_task' AND ($owner_tenant=NONE OR tenantId=$owner_tenant) AND $executor IN participants
      AND ($task_id=NONE OR taskId=$task_id) AND ($project_id=NONE OR project=$project_id) AND ($coordinator=NONE OR coordinatorSub=$coordinator) };
    SELECT eventKey,taskId,version,project,coordinatorSub,coordinatorId,clientKind,executorSub,recipientSub,executorSessionId,action,actor,message,title,reportId,assetIds,at,state,lane,wake FROM $auditRange
    WHERE kind='dual_event' AND ($owner_tenant=NONE OR tenantId=$owner_tenant) AND ($task_id=NONE OR taskId=$task_id) AND ($project_id=NONE OR project=$project_id)
      AND ($coordinator=NONE OR coordinatorSub=$coordinator) AND ($executor=NONE OR taskId IN ($allowed_tasks ?? []) OR executorSub=$executor OR recipientSub=$executor)
      AND ($cursor=NONE OR eventKey>$cursor) ORDER BY eventKey LIMIT $count;
  `,{coordinator,executor,project_id:project,task_id:taskId,cursor:after,count:Number(limit)+1,auditRange,taskRecords,owner_tenant:trustedTenant});
  const rows=result[1]??[];
  // Scrub historical free text before (never after) the trusted report store renders its ephemeral GET links.
  const events=rows.slice(0,Number(limit)).map(({wake,...row})=>({...row,...(safeWakeFact(wake)?{wake:safeWakeFact(wake)}:{}),
    ...(typeof row.title==='string'?{title:dualDisplayText(row.title)}:{}),
    ...(typeof row.message==='string'?{message:dualDisplayText(row.message)}:{})}));
  return {events:await renderReportAssets(db,events,store),...(rows.length>Number(limit)?{nextCursor:events[events.length-1]!.eventKey}:{})};
}
const progressStates=['open','queued','claimed','blocked','awaiting_reply','done'] as const;
const progressPriority="IF state='awaiting_reply' {0} ELSE IF ownerMessageVersion!=NONE AND ownerMessageVersion!=(ownerReplyVersion ?? 0) {1} ELSE IF state='blocked' {1} ELSE IF state='open' {2} ELSE IF state='queued' {3} ELSE {4}";
const dateBound=(v:unknown,field:string):string|undefined=>{
  if(v===undefined)return undefined;
  if(typeof v!=='string'||!ISO_TIME.test(v)||!Number.isFinite(Date.parse(v)))return invalid(field+' 必须为 ISO 时间戳');
  return v;
};
type ProgressCursor={priority:number;at:string;taskId:string;filter:string};
const encodeProgressCursor=(value:ProgressCursor)=>btoa(JSON.stringify(value)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
function decodeProgressCursor(raw:unknown,filter:string):ProgressCursor|undefined{
  if(raw===undefined)return undefined;
  if(typeof raw!=='string'||raw.length>500||!/^[A-Za-z0-9_-]+$/.test(raw))return invalid('cursor 无效');
  let c:ProgressCursor;try{c=JSON.parse(atob(raw.replaceAll('-','+').replaceAll('_','/')));}catch{return invalid('cursor 无效');}
  if(!c||typeof c.at!=='string'||!ISO_TIME.test(c.at)||!Number.isFinite(Date.parse(c.at))||!Number.isInteger(c.priority)||c.priority<0||c.priority>4
      ||typeof c.taskId!=='string'||!/^[\w.:-]{1,128}$/.test(c.taskId)||c.filter!==filter||encodeProgressCursor(c)!==raw)return invalid('cursor 无效');
  return c;
}
async function desk(db:Surreal,a:Who,tool:string,args:Input,store?:ReportStore):Promise<Output>{
  if(tool==='coordination_task'){
    const t=owned(a,await get(db,key(args.taskId,'taskId')));
    return {...view(t),coordinatorId:taskSeat(t),...(t.clientKind?{clientKind:t.clientKind}:{}),project:t.project,...(t.lastExecutorSessionId?{lastExecutorSessionId:t.lastExecutorSessionId}:{}),...(t.affinity?{affinity:t.affinity}:{}),title:t.title,ownerMessage:t.ownerMessage,lastCoordinatorReply:t.lastCoordinatorReply,instruction:t.instruction,
      ...(await progressFacts(db,t)),...(await ownerAudit(db,{coordinatorSub:a.sub,taskId:t.taskId,after:args.after,limit:args.limit},store,a.tenantId))};
  }
  const project=opt(args.project,'project'),lane=opt(args.lane,'lane');
  if(project && !a.projects.includes(project))return denial();
  if(args.includeDone!==undefined && typeof args.includeDone!=='boolean')return invalid('includeDone 无效');
  const includeDone=args.includeDone===true;
  if(args.states!==undefined&&(!Array.isArray(args.states)||!args.states.length||args.states.length>6||args.states.some(state=>!progressStates.includes(state as State))))return invalid('states 无效');
  const states=args.states===undefined?undefined:[...new Set(args.states as State[])].sort();
  const since=dateBound(args.since,'since'),until=dateBound(args.until,'until');
  if(since&&until&&Date.parse(since)>Date.parse(until))return invalid('since 不得晚于 until');
  const limit=args.limit??(tool==='work_next'?100:50);
  if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>(tool==='work_next'?100:50))return invalid('limit 范围 1..50');
  const filter=sha256Hex(JSON.stringify([a.tenantId,a.scope,a.sub,a.coordinatorId,[...a.projects].sort(),project??'',lane??'',includeDone,states??[],since??'',until??''])).slice(0,24);
  const cursor=decodeProgressCursor(args.cursor,filter);
  type PageTask=Work & {updatedAt?:unknown;updatedAtText:string;ownerAwaitingReply?:boolean;priority:number};
  const [rows]=await db.query<[PageTask[]]>(
    `SELECT taskId,coordinatorId,clientKind,version,state,title,project,reportId,updatedAt,<string>updatedAt AS updatedAtText,stateEnteredAt,lease,
      (ownerMessageVersion!=NONE AND ownerMessageVersion!=(ownerReplyVersion ?? 0)) AS ownerAwaitingReply,
      ${progressPriority} AS priority
      FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND tenantId=$tenant AND scope=$scope AND coordinatorSub=$sub AND (coordinatorId ?? 'default')=$seat_id AND project IN $projects
      AND ($include_done OR state!='done') AND ($states=NONE OR state IN $states)
      AND ($project=NONE OR project=$project) AND ($lane=NONE OR lane=$lane)
      ${since?'AND updatedAt >= <datetime>$since':''} ${until?'AND updatedAt <= <datetime>$until':''}
      ${cursor?`AND ((${progressPriority})>$cursor_priority OR ((${progressPriority})=$cursor_priority AND (updatedAt><datetime>$cursor_at OR (updatedAt=<datetime>$cursor_at AND taskId>$cursor_id))))`:''}
      ORDER BY priority,updatedAt,taskId LIMIT $count;`,
    {seat_id:a.coordinatorId,sub:a.sub,projects:a.projects,tenant:a.tenantId,scope:a.scope,project,lane,include_done:includeDone,states,since,until,
      cursor_priority:cursor?.priority,cursor_at:cursor?.at,cursor_id:cursor?.taskId,count:limit+1});
  const page=rows.slice(0,limit);
  const facts=await progressFactsOf(db,page);
  const tasks=page.map(t=>({taskId:t.taskId,coordinatorId:taskSeat(t),...(t.clientKind?{clientKind:t.clientKind}:{}),version:t.version,state:t.state,title:dualDisplayText(t.title),project:t.project,
    reportId:t.reportId,updatedAt:t.updatedAt,ownerAwaitingReply:t.ownerAwaitingReply,priority:t.priority,...facts.get(t.taskId)}));
  const actionable=tasks.find(row=>row.state!=='done'&&(row.ownerAwaitingReply || ['awaiting_reply','blocked','open'].includes(row.state)));
  const last=page.at(-1);
  return {status:actionable?'actionable':tasks.some(row=>row.state!=='done')?'in_progress':'idle',next:actionable??null,tasks,
    ...(last&&rows.length>limit?{nextCursor:encodeProgressCursor({priority:last.priority,at:last.updatedAtText,taskId:last.taskId,filter})}:{})};
}
export async function dualCall(db:Surreal,actor:DualActor,tool:string,args:Input,store?:ReportStore,wakeRunner?:ExecutorWakeRunner,eventHost?:EventHost):Promise<Output>{
  const raw=actor;
  const resolveActor=async()=>{
    if(raw.identity!=='coordinator')return raw;
    const seat=await resolveDualSeat(db,raw,{coordinatorId:args.coordinatorId});
    return {...raw,scope:seat.scope,projects:seat.projects,clientKind:seat.clientKind,coordinatorId:seat.coordinatorId};
  };
  actor=await resolveActor();
  const a=await caller(db,actor);
  const stillAuthorized=async(result:Output)=>{
    const current=await caller(db,await resolveActor());
    if(a.tenantId!==current.tenantId || a.coordinatorSub!==current.coordinatorSub ||
      (a.queueScopes??[]).some(sc=>!current.queueScopes?.includes(sc)) ||
      a.projects.some(p=>!current.projects.includes(p)) ||
      (a.lanes??[]).some(lane=>!current.lanes?.includes(lane)))return denial();
    return result;
  };
  if(a.identity==='executor'){
    if(tool==='work_next'){
      if(args.knownPlaybookHash!==undefined&&(typeof args.knownPlaybookHash!=='string'||!/^[a-f0-9]{16}$/.test(args.knownPlaybookHash)))return invalid('knownPlaybookHash 无效');
      const slot=await executorSlot(db,a,args.executorSessionId,true),logical=slot.id;
      const progress=progressInput(args);
      let result:Output;
      if(progress){
        const t=await get(db,progress.taskId);
        if(!t||!slot.scopes.includes(t.scope)||!slot.projects.includes(t.project)||!executorScope(forExecutorTask(a,t),t)||t.state!=='claimed'||!t.lease||t.lease.sub!==a.sub||t.lease.sid!==a.sessionId||t.lease.id!==progress.leaseId||(t.lease.executorSessionId??(logical.startsWith('cloud:')?logical:''))!==logical)
          throw new CompanyError('lease_expired','执行会话或租约已过期');
        result=heldView(t);
      }else result=await pull(db,a,args,slot);
      // Terminal replies are receipts rather than additional work. The submitter can recover them
      // after a lost response. Do not expose any other executor's reports or unclaimed instructions.
      const [acceptances]=await db.query<[Output[]]>(`SELECT taskId,project,reportId,message,version,at FROM audit:⟨dual:⟩..⟨dual;⟩
        WHERE kind='dual_event' AND action='accept' AND executorSub=$sub AND tenantId=$tenant AND scope IN $scopes
        AND project IN $projects AND ($project=NONE OR project=$project) AND ($lane=NONE OR lane=$lane)
        AND ($bound=NONE OR coordinatorSub=$bound) AND (lane=NONE OR lane IN $lanes) AND (executorSessionId=$logical_session OR (executorSessionId=NONE AND string::starts_with($logical_session,'cloud:'))) ORDER BY at DESC,version DESC LIMIT 10;`,
        {logical_session:logical,sub:a.sub,tenant:a.tenantId,scopes:slot.scopes,projects:slot.projects,project:args.project,lane:args.lane,bound:a.coordinatorSub,lanes:a.lanes??[]});
      await stillAuthorized(result);
      if(result.status==='claimed'){
        const next=result.next as {taskId:string;leaseId:string;project:string;scope:McpScenarioScope};
        const renewal=await renewDualLease(db,actor,progress,'work_next',next);
        if(!renewal)throw new CompanyError('lease_expired','执行会话或租约已过期');
        result={...result,next:{...next,expiresAt:renewal.expiresAt}};
        if(args.claim===true&&!progress){
          result.playbook=await executorPlaybook(db,a.tenantId,next.scope,next.project,args.knownPlaybookHash);
          await stillAuthorized(result);
        }
      }
      return acceptances.length ? {...result,recentAcceptances:acceptances} : result;
    }
    if(tool==='report_assets_prepare'){
      if(!store)throw new CompanyError('not_configured','报告图片存储未配置');
      const t=await get(db,key(args.taskId,'taskId'));
      if(!t)return denial();
      const taskActor=forExecutorTask(a,t);
      if(!executorScope(taskActor,t))return denial();
      const result=await reserveReportAssets(db,taskActor,args,store);
      await stillAuthorized(result);
      await renewDualLease(db,actor,undefined,'report_assets_prepare',
        {taskId:key(args.taskId,'taskId'),leaseId:key(args.leaseId,'leaseId')});
      return result;
    }
    if(tool==='task_submit'||tool==='task_block')return stillAuthorized(await receive(db,a,tool,args,store));
    return denial();
  }
  const withDailyHint=async(result:Output):Promise<Output>=>{
    try{return {...result,dailyReportHint:await dailyReportHint(db,actor)};}
    catch(error){
      // A hint is not the write receipt. An accept may already have committed; do not
      // report it as unexecuted solely because this supplementary read failed, and
      // never manufacture an up_to_date result without facts. stillAuthorized below
      // continues to enforce any identity/grant change before returning the receipt.
      if(error instanceof CompanyError&&error.code==='forbidden')throw error;
      return {...result,dailyReportHintUnavailable:true,dailyReportHintRetry:'请重读 work_next 或 coordination_progress 获取日报提示；原操作回执有效。'};
    }
  };
  if(tool==='coordination_create')return stillAuthorized(await open(db,args,a.sub,a));
  if(tool==='coordination_dispatch'){
    const trace={attempts:0}; // Actual business-write attempts; preflight conflicts have zero.
    try {
      const result=await issue(db,a,args,trace,wakeRunner,eventHost);
      const w=result.wake as Output|undefined;
      // This is presentation of the persisted route receipt, not a new delivery attempt.
      if(w?.channelKind==='pull_only'&&w.status==='pull_only'){
        return await stillAuthorized({...result,wake:{...w,guidance:'未发送主动通知。请在对应项目用已授权场景的 work_next 拉取；主动通知需要匹配项目和场景的订阅或已配置的渠道。'}});
      }
      if(!w&&result.state==='queued'&&['dispatch','supplement','rework','next'].includes(String(args.action))){
        return await stillAuthorized({...result,deliveryHint:'工作已入队，未收到主动通知回执；请按派单项目、已授权场景和逻辑会话拉取。'});
      }
      return await stillAuthorized(args.action==='accept'?await withDailyHint(result):result);
    } catch(error){
      if(error instanceof CompanyError && error.code==='conflict')logDispatchConflict(error,args.action,trace.attempts);
      throw error;
    }
  }
  if(['coordination_progress','coordination_task','work_next'].includes(tool)){
    if(args.claim===true)return denial();
    const result=await desk(db,a,tool,args,store);
    // Read-only hint preserves task queue status/next and the existing blocked/awaiting_reply priority.
    if(tool==='coordination_progress'){
      const p=await seatPlaybook(db,a);
      result.playbook={version:p.playbookVersion,hash:p.playbookHash};
    }
    return stillAuthorized(tool==='coordination_task'?result:await withDailyHint(result));
  }
  return denial();
}
/** Called AFTER the exact durable revocation fence is installed. Establish a serialization barrier on the
 * same grant record used by claim/submit, then requeue only that subject/session's leases, without stopping workers. */
export async function releaseDualLeases(db:Surreal,target:{kind:'session'|'sub';id:string;sub:string}){
  const grant=coordinationRecord('grant',target.sub);
  await db.query('UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1;',{grant});
  for(let pass=0;pass<100;pass++){
    const [rows]=await db.query<[Work[]]>("SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$sub AND ($all OR lease.sid=$sid) LIMIT 50;",{sub:target.sub,all:target.kind==='sub',sid:target.id});
    if(!rows.length)return;
    for(const row of rows)try{await release(db,omitRecord(row),'lease_revoked');}catch(e){if(!(e instanceof CompanyError && e.code==='conflict'))throw e;}
  }
  throw new CompanyError('temporarily_unavailable','撤销屏障已保留，请重试完成回收',true);
}
