/** Explicitly enrolled two-seat work protocol. Separate keys, never legacy task/employee leases.
 * Each mutation commits the version CAS, immutable event and idempotency receipt together.
 * The public MCP wrappers derive sub, sid and granted scope; no actor comes from the caller's body.
 */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import { MCP_PRINCIPALS_RECORD, mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes, isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { redactText } from './ops/redact.ts';
import { dualDisplayText } from './dual-display-text.ts';
import { sha256Hex } from './sha256.ts';
import type { ReportStore } from './r2-report-store.ts';
import { reserveReportAssets, prepareReportAssets, renderReportAssets, reportAssetInput, sweepReportAssets } from './dual-report-assets.ts';

type Input = Record<string, unknown>;
export interface DualActor {
  sub: string; sessionId: string; identity:'coordinator'|'executor'; projects:string[];
  scope:McpScenarioScope; coordinatorSub?:string; lanes?:string[];
}
type Who = DualActor & {tenantId:string};
type State = 'open'|'queued'|'claimed'|'blocked'|'awaiting_reply'|'done';
interface Work {
  kind:'dual_task'; taskId:string; version:number; state:State; title:string;
  coordinatorSub:string; project:string; scope:McpScenarioScope; tenantId:string;
  ownerMessage:string; ownerMessageVersion?:number; ownerReplyVersion?:number; lastCoordinatorReply?:string; instruction?:string; target?:string; lane?:string; participants:string[];
  lease?:{id:string; sub:string; sid:string; expiresAt:number}; lastExecutor?:string; reportId?:string;
  parentTaskId?:string;
}
type Output = Record<string,unknown>;
type Receipt = {digest:string; result:Output};
type Entry = {action:string; actor:string; recipientSub?:string; title?:string; message?:string; executorSub?:string; reportId?:string; assetIds?:string[]};
const leaseSeconds = 30 * 60;
const taskRef = (id:string) => new RecordId('company_meta','dual:task:'+id);
const fenceRef = (type:'session'|'sub', id:string) => new RecordId('company_meta','mcp_agent_revoke:'+type+':'+id);
const receiptRef = (namespace:string, key:string) => new RecordId('company_meta','dual:req:'+sha256Hex(JSON.stringify([namespace,key])));
const denial = ():never => { throw new CompanyError('forbidden','不在本主体的协同范围'); };
const invalid = (what:string):never => { throw new CompanyError('invalid',what); };
const conflict = ():never => { throw new CompanyError('conflict','状态或请求键已变化，请重读后再操作'); };
const key = (v:unknown, field:string):string => typeof v==='string' && /^[\w.:-]{1,128}$/.test(v) ? v : invalid(field+' 无效');
const opt = (v:unknown,field:string):string|undefined => v===undefined ? undefined : key(v,field);
const prose = (v:unknown,field:string,max=20000):string => {
  if(typeof v !== 'string' || !v.trim() || v.length>max || redactText(v)!==v ||
      /(?:[?&](?:code|access_token|X-Amz-Credential|X-Amz-Signature)=)[^\s&#]+/i.test(v)) return invalid(field+' 为空、超长或含敏感材料');
  return v;
};
const view = (t:Work):Output => ({taskId:t.taskId,version:t.version,state:t.state,...(t.reportId ? {reportId:t.reportId}:{})});
const omitRecord = (t:Work):Work => { const {id:_,...work}=t as Work & {id?:unknown}; return work; };
const get = async(db:Surreal,id:string) => {const t=await db.select<Work>(taskRef(id));return t?.kind==='dual_task'?omitRecord(t):undefined;};
const digest = (operation:string, fields:unknown[]) => sha256Hex(JSON.stringify([operation,...fields]));
const version = (v:unknown) => Number.isSafeInteger(v) && Number(v)>=1 ? Number(v) : invalid('expectedVersion 无效');
const uuid = () => crypto.randomUUID();
async function registered(db:Surreal, sub:string) {
  const [ps, grant]=await Promise.all([mcpPrincipalsOf(db),db.select<{enabled:boolean;subject:string;projects:string[]}>(coordinationRecord('grant',sub))]);
  const p=ps.find(x=>x.sub===sub); const a=p?.cloudAgent;
  if (!p?.enabled || !a?.identity || grant?.enabled!==true || grant.subject!==sub || !Array.isArray(grant.projects) || !grant.projects.every(x=>typeof x==='string')) return denial();
  try { return {sub,identity:a.identity,...cloudAgentScopes(a),tenantId:a.tenantId,projects:grant.projects,lanes:a.lanes,coordinatorSub:a.coordinatorSub}; } catch { return denial(); }
}
async function caller(db:Surreal,a:DualActor):Promise<Who>{
  key(a.sub,'subject');key(a.sessionId,'session');
  const [verified,subFence,sidFence]=await Promise.all([registered(db,a.sub),db.select<{state:string}>(fenceRef('sub',a.sub)),db.select(fenceRef('session',a.sessionId))]);
  if(!verified.allowedScopes.includes(a.scope) || verified.identity!==a.identity || (subFence && subFence.state!=='confirmed') || sidFence) return denial();
  // The registered grant is authoritative; never expand a narrower context supplied by the verified gateway.
  return {...verified,scope:a.scope,sessionId:a.sessionId,projects:verified.projects.filter(p=>a.projects.includes(p))};
}
function inScope(a:Who,t:Work){return a.tenantId===t.tenantId && a.scope===t.scope && a.projects.includes(t.project);}
function executorScope(a:Who,t:Work){return inScope(a,t) && (!a.coordinatorSub || a.coordinatorSub===t.coordinatorSub) && (!t.lane || a.lanes?.includes(t.lane)) && (!t.target || t.target===a.sub);}
function owned(a:Who,t:Work|undefined):Work {
  if(!t || !inScope(a,t) || t.coordinatorSub!==a.sub || a.identity!=='coordinator')return denial();return t;
}
async function targetOK(db:Surreal,t:Work,target:string,lane?:string){
  const p=await registered(db,target);
  if(p.identity!=='executor' || p.tenantId!==t.tenantId || !p.allowedScopes.includes(t.scope) || !p.projects.includes(t.project) ||
     (p.coordinatorSub && p.coordinatorSub!==t.coordinatorSub) || (lane && !p.lanes?.includes(lane)))return denial();
}
async function replay(db:Surreal,receipt:RecordId,signature:string):Promise<Output|undefined>{
  const row=await db.select<Receipt>(receipt);
  if(row && row.digest!==signature)return conflict();
  return row?.result;
}
type Guard = 'normal'|'claim'|'held'|'expired'|'release';
/** Only server constants are interpolated. One grant write also serializes revocation vs in-flight claims. */
async function change(db:Surreal, before:Work|undefined, next:Work, entry:Entry, opts:{
  actor?:Who; ownerCoordinator?:string; targetExecutor?:string; guard?:Guard; receipt?:RecordId; signature?:string; result?:Output; assets?:{sql:string;vars:Record<string,unknown>};
}={}):Promise<Output>{
  const mode=opts.guard??'normal';
  const seq=next.version, eventKey=next.taskId+':'+String(seq).padStart(10,'0');
  const body={...entry,kind:'dual_event',eventKey,taskId:next.taskId,version:seq,project:next.project,
    tenantId:next.tenantId,scope:next.scope,coordinatorSub:next.coordinatorSub,state:next.state,...(next.lane ? {lane:next.lane}:{})};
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
  const leaseGuard=mode==='claim' ? `IF array::len((SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$subject AND lease.sid=$sid AND lease.expiresAt>time::unix(time::now()) LIMIT 1)) > 0 { THROW 'dual race' };`
    : mode==='held' ? `IF $old.state != 'claimed' OR $old.lease.sub != $subject OR $old.lease.sid != $sid OR $old.lease.id != $lease_id OR $old.lease.expiresAt <= time::unix(time::now()) { THROW 'dual lease' };`
    : mode==='expired' ? `IF $old.state != 'claimed' OR $old.lease.expiresAt > time::unix(time::now()) { THROW 'dual race' };`
    : mode==='release' ? `IF $old.state != 'claimed' OR $old.lease.id != $lease_id { THROW 'dual race' };`:'';
  const result=opts.result??view(next);
  try {
    const sql=`BEGIN;
      ${guardActor}
      ${opts.receipt ? "LET $prior = SELECT * FROM ONLY $receipt; IF $prior != NONE { IF $prior.digest != $signature { THROW 'dual conflict' }; RETURN $prior.result; };" : ''}
      LET $old = SELECT * FROM ONLY $record;
      IF ($old.version ?? 0) != $expected { THROW 'dual race' };
      ${leaseGuard}
      ${opts.assets?.sql??''}
      ${before ? 'UPDATE ONLY' : 'CREATE ONLY'} $record CONTENT $next;
      CREATE ONLY $event CONTENT $entry;
      UPDATE ONLY $record SET updatedAt=time::now();
      ${opts.receipt ? 'CREATE ONLY $receipt CONTENT {kind:"dual_receipt", digest:$signature, result:$result};' : ''}
      RETURN $result;
      COMMIT;`;
    const arr=await db.query<unknown[]>(sql,{record:taskRef(next.taskId),event:new RecordId('audit','dual:'+eventKey),
      entry:{...body,at:new Date().toISOString()},next,result,expected:before?.version??0,receipt:opts.receipt,signature:opts.signature,
      lease_id:before?.lease?.id,...(opts.assets?.vars??{}),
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
    if(/dual forbidden/.test(m))return denial();
    if(opts.receipt && opts.signature && !a && !opts.ownerCoordinator && !opts.targetExecutor){const prior=await replay(db,opts.receipt,opts.signature);if(prior)return prior;}
    if(/dual lease/.test(m))throw new CompanyError('lease_expired','执行会话或租约已过期');
    if(/dual race|dual conflict|asset race|report asset conflict|already exists|transaction.*(conflict|retry)|conflict.*transaction|read or write conflict/i.test(m))return conflict();
    throw e;
  }
}
async function open(db:Surreal, input:Input, actor:string, a?:Who):Promise<Output>{
  const sub=a?.sub??key(input.coordinatorSub,'coordinatorSub'), project=key(input.project,'project');
  const provided=opt(input.taskId,'taskId');
  const title=provided && (input.title===undefined || input.title==='') ? '' : prose(input.title,'title',200), message=prose(input.message,'message'), rk=key(input.requestKey,'requestKey');
  const binding=a?undefined:await registered(db,sub);
  const requested=input.scope??binding?.scope;
  if(!a && (!isMcpScenarioScope(requested as string) || !binding!.allowedScopes.includes(requested as McpScenarioScope)))return denial();
  if(a && input.scope!==undefined && input.scope!==a.scope)return denial();
  const p=a??{...binding!,scope:requested as McpScenarioScope};
  if(p.identity!=='coordinator'||!p.projects.includes(project))return denial();
  const parentId=opt(input.parentTaskId,'parentTaskId');
  if(parentId){
    const parent=await get(db,parentId);
    if(!parent || parent.coordinatorSub!==sub || parent.project!==project || parent.scope!==p.scope || parent.tenantId!==p.tenantId || parent.state==='done')return denial();
  }
  const receipt=receiptRef(JSON.stringify(['open',actor,sub]),rk);
  const signature=digest('open',[sub,project,title,message,provided??null,parentId??null,...(input.scope!==undefined?[p.scope]:[])]);
  const prior=await replay(db,receipt,signature);
  if(prior){
    const previousTask=typeof prior.taskId==='string'?await get(db,prior.taskId):undefined;
    if(!previousTask || previousTask.coordinatorSub!==sub || previousTask.project!==project || previousTask.tenantId!==p.tenantId || previousTask.scope!==p.scope)return denial();
    return prior;
  }
  if(provided){
    const t=await get(db,provided);if(!t||t.coordinatorSub!==sub||t.project!==project||t.tenantId!==p.tenantId||t.scope!==p.scope||a)return denial();
    if(t.state==='done')return conflict();
    return change(db,t,{...t,ownerMessage:message,ownerMessageVersion:t.version+1,version:t.version+1},{action:'owner_message',actor,message},{ownerCoordinator:sub,receipt,signature,result:{...view({...t,version:t.version+1}),...(t.lastCoordinatorReply?{lastCoordinatorReply:t.lastCoordinatorReply}:{})}});
  }
  const t:Work={kind:'dual_task',taskId:uuid(),version:1,state:'open',coordinatorSub:sub,project,tenantId:p.tenantId,scope:p.scope,
    participants:[],title,ownerMessage:message,...(!a?{ownerMessageVersion:1}:{}),...(parentId?{parentTaskId:parentId}:{})};
  return change(db,undefined,t,{action:a?'coordinator_open':'owner_open',actor,message,title},{actor:a,...(!a?{ownerCoordinator:sub}:{}),receipt,signature});
}
export const ownerOpen = (db:Surreal,input:Input,actor:string) => open(db,input,actor);

async function issue(db:Surreal,a:Who,args:Input):Promise<Output> {
  const t=owned(a,await get(db,key(args.taskId,'taskId'))), expected=version(args.expectedVersion), msg=prose(args.message,'message'),
    action=key(args.action,'action'), rk=key(args.requestKey,'requestKey'), reportId=opt(args.reportId,'reportId'),
    target=opt(args.executorSub,'executorSub'),lane=opt(args.lane,'lane');
  const receipt=receiptRef(JSON.stringify(['command',a.sub]),rk),signature=digest(action,[t.taskId,expected,msg,reportId,target,lane]);
  const prior=await replay(db,receipt,signature);if(prior)return prior;
  if(t.version!==expected)return conflict();
  // Boss dialogue is not an employee-to-employee message or a verdict: it cannot consume a pending report.
  if(action==='reply_owner'){
    if(target||lane||reportId||t.state==='done'||!t.ownerMessageVersion||t.ownerMessageVersion===t.ownerReplyVersion)return conflict();
    const n={...t,version:t.version+1,ownerReplyVersion:t.ownerMessageVersion,lastCoordinatorReply:msg};
    return change(db,t,n,{action,actor:a.sub,message:msg},{actor:a,receipt,signature});
  }
  const reply=['accept','rework','next'].includes(action);
  if(reply ? t.state!=='awaiting_reply'||!t.reportId||t.reportId!==reportId :
     action==='dispatch' ? t.state!=='open'||reportId!==undefined :
     action==='supplement' ? t.state!=='blocked'||reportId!==undefined : true)return conflict();
  if(action==='accept'&&(target||lane))return invalid('通过不接受下一步派工参数');
  const next={...t,version:t.version+1};
  if(action==='accept'){next.state='done';}
  else {
    // A response to a report or blocker goes back to its author. No third-party company QA hand-off.
    if(action!=='dispatch' && target!==undefined && target!==t.lastExecutor)return denial();
    const to=action==='dispatch' ? target : t.lastExecutor;
    const nextLane=lane??t.lane;
    if(to)await targetOK(db,t,to,nextLane);
    if(to)next.target=to;else delete next.target;
    if(nextLane)next.lane=nextLane;else delete next.lane;
    next.state='queued';next.instruction=msg;delete next.reportId;
  }
  return change(db,t,next,{action,actor:a.sub,message:msg,...((t.lastExecutor??next.target)?{executorSub:t.lastExecutor??next.target}:{}),...(next.target?{recipientSub:next.target}:{}),...(reportId?{reportId}:{})},{actor:a,...(action!=='accept'&&next.target?{targetExecutor:next.target}:{}),receipt,signature});
}
const eligible = `kind='dual_task' AND tenantId=$tenant AND scope=$scope AND project IN $projects
  AND ($project_id=NONE OR project=$project_id) AND ($chosen_lane=NONE OR lane=$chosen_lane)
  AND ($bound=NONE OR coordinatorSub=$bound) AND (target=NONE OR target=$subject)
  AND (lane=NONE OR lane IN $lanes)`;
const heldView=(t:Work)=>({status:'claimed',next:{taskId:t.taskId,title:t.title,project:t.project,version:t.version,
  coordinatorSub:t.coordinatorSub,instruction:t.instruction,leaseId:t.lease!.id,expiresAt:t.lease!.expiresAt,
  guidance:'持本会话租约用 task_submit 提交真实测试报告，或 task_block 说明阻塞。图片先调用 report_assets_prepare 批量登记，再直传至返回地址；正文引用 asset://<assetId> 并提交对应 assetIds。不要发自由聊天或把签名地址写进正文。'}});
async function release(db:Surreal,t:Work,reason:'lease_expired'|'lease_revoked'){
  const n={...t,state:'queued' as const,version:t.version+1};delete n.lease;
  await change(db,t,n,{action:reason,actor:'system',executorSub:t.lease!.sub},{guard:reason==='lease_expired'?'expired':'release'});
}
async function pull(db:Surreal,a:Who,args:Input):Promise<Output>{
  const claim=args.claim===true, project=opt(args.project,'project'), lane=opt(args.lane,'lane');
  if((project && !a.projects.includes(project))||(lane && !a.lanes?.includes(lane)))return denial();
  const vars={projects:a.projects,scope:a.scope,tenant:a.tenantId,project_id:project,chosen_lane:lane,subject:a.sub,sid:a.sessionId,bound:a.coordinatorSub,lanes:a.lanes??[]};
  for(let attempt=0;attempt<5;attempt++){
    const [held]=await db.query<[Work[]]>(`SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE ${eligible} AND state='claimed' AND lease.sub=$subject AND lease.sid=$sid AND lease.expiresAt>time::unix(time::now()) ORDER BY taskId LIMIT 1;`,vars);
    if(held[0]) return heldView(held[0]);
    // A session cannot acquire two instructions by racing two scoped pulls.
    if(project || lane){
      const [other]=await db.query<[string[]]>("SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$subject AND lease.sid=$sid AND lease.expiresAt>time::unix(time::now()) LIMIT 1;",vars);
      if(other.length)return {status:'busy',next:null};
    }
    const [available]=await db.query<[Work[]]>(`SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE ${eligible} AND (state='queued' OR (state='claimed' AND lease.expiresAt<=time::unix(time::now()))) ORDER BY updatedAt,taskId LIMIT 1;`,vars);
    if(!available[0])return {status:'idle',next:null};
    if(!claim)return {status:'available',next:null,guidance:'有可领取指令；调用 work_next(claim=true) 后获取正文。'};
    const t=omitRecord(available[0]);
    try {
      if(t.state==='claimed'){await release(db,t,'lease_expired');continue;}
      const [stamp]=await db.query<[number]>('RETURN time::unix(time::now());');
      const n:Work={...t,state:'claimed',version:t.version+1,participants:[...new Set([...t.participants,a.sub])],
        lease:{id:uuid(),sub:a.sub,sid:a.sessionId,expiresAt:Number(stamp)+leaseSeconds}};
      await change(db,t,n,{action:'claim',actor:a.sub,executorSub:a.sub},{actor:a,guard:'claim'});
      return heldView(n);
    }catch(e){if(e instanceof CompanyError && e.code==='conflict')continue;throw e;}
  }
  throw new CompanyError('conflict','队列正在并发变化，请重试领取',true);
}
async function receive(db:Surreal,a:Who,tool:string,args:Input,store?:ReportStore):Promise<Output>{
  const id=key(args.taskId,'taskId'),lease=key(args.leaseId,'leaseId'),rk=key(args.requestKey,'requestKey');
  const report=tool==='task_submit',msg=prose(report?args.reportMarkdown:args.reason,report?'reportMarkdown':'reason',report?60000:8000);
  const t=await get(db,id);
  if(!t||!executorScope(a,t))return denial();
  const parsed=report?reportAssetInput(args):undefined;
  // Preserve phase-one receipt digests for text-only calls; normalize image metadata for retries.
  const receipt=receiptRef(JSON.stringify(['receive',a.sub,a.sessionId]),rk),signature=digest(tool,[id,lease,msg,...(parsed?.assetIds.length?[parsed.assetIds,parsed.localHints]:[])]);
  const afterCommit = async(result:Output) => {
    // Only an authenticated, committed image report can trigger low-water reclamation here.
    // Keep the immutable receipt unchanged even if storage cleanup needs a later normal request.
    if(report && store && parsed?.assetIds.length)await sweepReportAssets(db,store,store.maxBytes,true).catch(()=>undefined);
    return result;
  };
  const prior=await replay(db,receipt,signature);if(prior)return afterCommit(prior);
  if(t.state!=='claimed'||!t.lease||t.lease.sub!==a.sub||t.lease.sid!==a.sessionId||t.lease.id!==lease)return denial();
  const n:Work={...t,state:report?'awaiting_reply':'blocked',version:t.version+1,lastExecutor:a.sub};delete n.lease;
  if(report)n.reportId=uuid();else delete n.reportId;
  // Validate external objects before the DB transaction. A failure leaves the original lease and
  // report untouched. The activation statement independently CAS-checks the pending objects
  // inside the same transaction as the lease, immutable journal and idempotency receipt.
  const assets=report?await prepareReportAssets(db,a,id,lease,n.reportId!,args,store):undefined;
  const committed=await change(db,t,n,{action:report?'report':'block',actor:a.sub,executorSub:a.sub,message:msg,...(n.reportId?{reportId:n.reportId}:{}),...(assets?.assetIds.length?{assetIds:assets.assetIds}:{})},
    {actor:a,guard:'held',receipt,signature,assets});
  return afterCommit(committed);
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
export async function ownerAudit(db:Surreal,input:Input,store?:ReportStore) {
  const coordinator=opt(input.coordinatorSub,'coordinatorSub'),executor=opt(input.executorSub,'executorSub'),
    project=opt(input.project,'project'),taskId=opt(input.taskId,'taskId'),after=opt(input.after,'after');
  const limit=input.limit??20;
  if(!Number.isInteger(limit)||Number(limit)<1||Number(limit)>100)return invalid('limit 范围 1..100');
  // Seek inside this exact task's monotonic journal rather than walking unrelated audit keys.
  const auditRange=new RecordIdRange('audit',new BoundIncluded(taskId?'dual:'+taskId+':':'dual:'),new BoundExcluded(taskId?'dual:'+taskId+';':'dual;'));
  const taskRecords=taskId?taskRef(taskId):new RecordIdRange('company_meta',new BoundIncluded('dual:task:'),new BoundExcluded('dual:task;'));
  type AuditRow=Entry & {eventKey:string;taskId:string;version:number;at:string};
  const result=await db.query<[unknown,AuditRow[]]>(`
    LET $allowed_tasks = IF $executor != NONE { SELECT VALUE taskId FROM $taskRecords WHERE kind='dual_task' AND $executor IN participants
      AND ($task_id=NONE OR taskId=$task_id) AND ($project_id=NONE OR project=$project_id) AND ($coordinator=NONE OR coordinatorSub=$coordinator) };
    SELECT eventKey,taskId,version,project,coordinatorSub,executorSub,recipientSub,action,actor,message,title,reportId,assetIds,at,state,lane FROM $auditRange
    WHERE kind='dual_event' AND ($task_id=NONE OR taskId=$task_id) AND ($project_id=NONE OR project=$project_id)
      AND ($coordinator=NONE OR coordinatorSub=$coordinator) AND ($executor=NONE OR taskId IN ($allowed_tasks ?? []) OR executorSub=$executor OR recipientSub=$executor)
      AND ($cursor=NONE OR eventKey>$cursor) ORDER BY eventKey LIMIT $count;
  `,{coordinator,executor,project_id:project,task_id:taskId,cursor:after,count:Number(limit)+1,auditRange,taskRecords});
  const rows=result[1]??[];
  // Scrub historical free text before (never after) the trusted report store renders its ephemeral GET links.
  const events=rows.slice(0,Number(limit)).map(row=>({...row,
    ...(typeof row.title==='string'?{title:dualDisplayText(row.title)}:{}),
    ...(typeof row.message==='string'?{message:dualDisplayText(row.message)}:{})}));
  return {events:await renderReportAssets(db,events,store),...(rows.length>Number(limit)?{nextCursor:events[events.length-1]!.eventKey}:{})};
}
async function desk(db:Surreal,a:Who,tool:string,args:Input,store?:ReportStore):Promise<Output>{
  if(tool==='coordination_task'){
    const t=owned(a,await get(db,key(args.taskId,'taskId')));
    return {...view(t),project:t.project,title:t.title,ownerMessage:t.ownerMessage,lastCoordinatorReply:t.lastCoordinatorReply,instruction:t.instruction,
      ...(await ownerAudit(db,{coordinatorSub:a.sub,taskId:t.taskId,after:args.after,limit:args.limit},store))};
  }
  const project=opt(args.project,'project'),lane=opt(args.lane,'lane');
  if(project && !a.projects.includes(project))return denial();
  const [tasks]=await db.query<[Array<{taskId:string;version:number;state:State;title:string;project:string;reportId?:string;ownerAwaitingReply?:boolean}>]>(
    `SELECT taskId,version,state,title,project,reportId,updatedAt,(ownerMessageVersion!=NONE AND ownerMessageVersion!=(ownerReplyVersion ?? 0)) AS ownerAwaitingReply,
      IF state='awaiting_reply' {0} ELSE IF ownerMessageVersion!=NONE AND ownerMessageVersion!=(ownerReplyVersion ?? 0) {1} ELSE IF state='blocked' {1} ELSE IF state='open' {2} ELSE IF state='queued' {3} ELSE {4} AS priority
      FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND tenantId=$tenant AND scope=$scope AND coordinatorSub=$sub AND project IN $projects AND state!='done'
      AND ($project=NONE OR project=$project) AND ($lane=NONE OR lane=$lane) ORDER BY priority,updatedAt,taskId LIMIT 100;`,
    {sub:a.sub,projects:a.projects,tenant:a.tenantId,scope:a.scope,project,lane});
  const actionable=tasks.find(row=>row.ownerAwaitingReply || ['awaiting_reply','blocked','open'].includes(row.state));
  return {status:actionable?'actionable':tasks.length?'in_progress':'idle',next:actionable??null,tasks};

}
export async function dualCall(db:Surreal,actor:DualActor,tool:string,args:Input,store?:ReportStore):Promise<Output>{
  const a=await caller(db,actor);
  const stillAuthorized=async(result:Output)=>{
    const current=await caller(db,actor);
    if(a.tenantId!==current.tenantId || a.coordinatorSub!==current.coordinatorSub ||
      a.projects.some(p=>!current.projects.includes(p)) ||
      (a.lanes??[]).some(lane=>!current.lanes?.includes(lane)))return denial();
    return result;
  };
  if(a.identity==='executor'){
    if(tool==='work_next'){
      const result=await pull(db,a,args);
      // Terminal replies are receipts rather than additional work. The submitter can recover them
      // after a lost response. Do not expose any other executor's reports or unclaimed instructions.
      const [acceptances]=await db.query<[Output[]]>(`SELECT taskId,project,reportId,message,version,at FROM audit:⟨dual:⟩..⟨dual;⟩
        WHERE kind='dual_event' AND action='accept' AND executorSub=$sub AND tenantId=$tenant AND scope=$scope
        AND project IN $projects AND ($project=NONE OR project=$project) AND ($lane=NONE OR lane=$lane)
        AND ($bound=NONE OR coordinatorSub=$bound) AND (lane=NONE OR lane IN $lanes) ORDER BY at DESC,version DESC LIMIT 10;`,
        {sub:a.sub,tenant:a.tenantId,scope:a.scope,projects:a.projects,project:args.project,lane:args.lane,bound:a.coordinatorSub,lanes:a.lanes??[]});
      return stillAuthorized(acceptances.length ? {...result,recentAcceptances:acceptances} : result);
    }
    if(tool==='report_assets_prepare'){if(!store)throw new CompanyError('not_configured','报告图片存储未配置');return stillAuthorized(await reserveReportAssets(db,a,args,store));}
    if(tool==='task_submit'||tool==='task_block')return stillAuthorized(await receive(db,a,tool,args,store));
    return denial();
  }
  if(tool==='coordination_create')return stillAuthorized(await open(db,args,a.sub,a));
  if(tool==='coordination_dispatch')return stillAuthorized(await issue(db,a,args));
  if(['coordination_progress','coordination_task','work_next'].includes(tool)){
    if(args.claim===true)return denial();
    return stillAuthorized(await desk(db,a,tool,args,store));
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
