/** Live owner-approved cloud Agent permission management. No credentials in durable receipts. */
import { RecordId, type Surreal } from 'surrealdb';
import { canonicalJson, digestOf } from './command-guard.ts';
import { ROLES } from './contracts.ts';
import { parseCoordinationGrant, coordinationRecord } from './coordination.ts';
import { CompanyError } from './core-errors.ts';
import { MCP_PRINCIPALS_RECORD, MCP_PRINCIPAL_SUB, parseMcpPrincipalRow, parseDualIdentityFields,
  type McpPrincipal, type CloudAgentEnrollment, type DualIdentity } from './mcp-principals.ts';
import { cloudAgentScopes, isMcpScenarioScope, MCP_SCENARIO_SCOPES, type McpScenarioScope } from './mcp-scopes.ts';

import { parseExecutorWakeChannel, parseExecutorWakeChannelInput, hasRetiredExecutorWakeChannel, executorWakeChannelView, type ExecutorWakeChannel, type ExecutorWakeChannelView } from './executor-wake-channel.ts';

const KEY=/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const LANES=/^[A-Za-z0-9_-]{1,128}$/;
const invalid=():never=>{throw new CompanyError('invalid','云 Agent 权限参数无效');};
const denied=():never=>{throw new CompanyError('forbidden','不在本主体的执行者管理权限内');};
const conflict=():never=>{throw new CompanyError('conflict','权限或请求键已变化，请重新读取');};
const unavailable=():never=>{throw new CompanyError('temporarily_unavailable','权限操作无法安全确认或审计');};
const object=(v:unknown):Record<string,unknown>|undefined =>
  v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const refKey=(v:unknown):string=>typeof v==='string'&&KEY.test(v)?v:invalid();
const keys=(v:unknown, regex=LANES):string[]=>{
  if(!Array.isArray(v)||v.length>100||v.some(x=>typeof x!=='string'||!regex.test(x)))return invalid();
  return [...new Set(v as string[])].sort();
};
const includes=(have:readonly string[],want:readonly string[])=>want.every(x=>have.includes(x));
const eq=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const exact=(o:Record<string,unknown>,allow:readonly string[])=>{
  if(Object.keys(o).some(key=>!allow.includes(key)))invalid();
};
const recordBody=(raw:Record<string,unknown>)=>{const {id:_,...rest}=raw;return rest;};
const fence=(kind:'sub'|'session',id:string)=>new RecordId('company_meta','mcp_agent_revoke:'+kind+':'+id);
const receiptRef=(digest:string)=>new RecordId('company_meta','agent-permission:req:'+digest);
type CeilingRow={projects:string[];roles:string[];codeProjects:string[];lanes:string[]};
/** Explicit owner management permission, separate from the coordinator's own execution rights. */
export type ExecutorDelegation={scenes:Partial<Record<McpScenarioScope,CeilingRow>>};
export type PermissionActor={kind:'owner';sub:string}|{kind:'coordinator';sub:string;sessionId:string;scope:McpScenarioScope};
export interface PermissionPorts {
  tenantId:string;
  ownerSubjects?:readonly string[];
  /** Only existing authenticated IdP routes, caller cannot provide origin/path. */
  provision:(identityKey:string,label:string)=>Promise<string>;
  issueLogin:(identityKey:string,sub:string)=>Promise<{mcpUrl:string;loginUrl:string;expiresAt:unknown}>;
}
interface View {
  sub:string;identityKey:string;tenantId:string;identity:DualIdentity;
  defaultScope:McpScenarioScope;allowedScopes:McpScenarioScope[];projects:string[];roles:string[];
  codeProjects:string[];coordinatorSub:string|null;lanes:string[];revision:number;
  executorDelegation?:ExecutorDelegation;
  /** Always the redacted public projection; View is returned and journaled as-is. */
  wakeChannel?:ExecutorWakeChannelView;
}
interface Snapshot { raw:unknown[]; principals:McpPrincipal[] }
interface ActorAuthority { principal:McpPrincipal; grant:Record<string,unknown>; ceiling:ExecutorDelegation;
  subFence:Record<string,unknown>|undefined;sidFence:Record<string,unknown>|undefined }

export function parseExecutorDelegation(raw:unknown):ExecutorDelegation {
  const value=object(raw);if(!value)return invalid();
  exact(value,['scenes']);
  const scenes=object(value.scenes);if(!scenes||Object.keys(scenes).length===0)return invalid();
  const out:ExecutorDelegation={scenes:{}};
  for(const [scope,data] of Object.entries(scenes)){
    if(!isMcpScenarioScope(scope))return invalid();
    const entry=object(data);if(!entry)return invalid();
    exact(entry,['projects','roles','codeProjects','lanes']);
    const row=grantFields('delegated',entry.projects,entry.roles,entry.codeProjects??[]);
    if(scope==='product.ops'&&row.codeProjects.length)return invalid();
    out.scenes[scope]={...row,lanes:keys(entry.lanes??[])};
  }
  return out;
}
function grantFields(subject:string,projects:unknown,roles:unknown,codeProjects:unknown) {
  const grant=parseCoordinationGrant({subject,enabled:true,projects:keys(projects),tasks:[],roles:keys(roles),codeProjects:keys(codeProjects)});
  if(grant.roles.includes('owner')||grant.roles.some(role=>!(ROLES as readonly string[]).includes(role)))return invalid();
  return {projects:grant.projects.sort(),roles:grant.roles.sort(),codeProjects:(grant.codeProjects??[]).sort()};
}
async function readSnapshot(db:Surreal):Promise<Snapshot>{
  const [rows]=await db.query<[Array<{principals?:unknown}>]>('SELECT principals FROM $record;',{record:MCP_PRINCIPALS_RECORD});
  const raw=rows?.[0]?.principals??[];
  if(!Array.isArray(raw))return unavailable();
  const principals=raw.map(parseMcpPrincipalRow).filter((p):p is McpPrincipal=>p!==undefined);
  return {raw,principals};
}
async function grantOf(db:Surreal,sub:string){return await db.select<Record<string,unknown>>(coordinationRecord('grant',sub))??undefined;}
const revisionOf=(g:Record<string,unknown>)=>{
  const revision=g.permissionRevision??0;return typeof revision==='number'&&Number.isSafeInteger(revision)&&revision>=0?revision:unavailable();
};
function viewOf(p:McpPrincipal,g:Record<string,unknown>):View{
  const a=p.cloudAgent;
  if(!p.enabled||!a||!a.identity||g.enabled!==true||g.subject!==p.sub||!Array.isArray(g.tasks)||g.tasks.length!==0)return denied();
  const scene=cloudAgentScopes(a);
  const fields=grantFields(p.sub,g.projects,g.roles,g.codeProjects??[]);
  const delegation=g.executorDelegation===undefined?undefined:parseExecutorDelegation(g.executorDelegation);
  if((delegation!==undefined&&a.identity!=='coordinator')||(!scene.allowedScopes.some(s=>s!=='product.ops')&&fields.codeProjects.length))return denied();
  return {sub:p.sub,identityKey:a.identityKey,tenantId:a.tenantId,identity:a.identity,defaultScope:scene.defaultScope,
    allowedScopes:[...scene.allowedScopes].sort(),...fields,coordinatorSub:a.coordinatorSub??null,lanes:[...(a.lanes??[])].sort(),
    ...(a.identity==='executor'?{wakeChannel:executorWakeChannelView(a.wakeChannel)}:{}),
    revision:revisionOf(g),...(delegation?{executorDelegation:delegation}:{})};
}
function targetOf(snapshot:Snapshot,input:Record<string,unknown>,tenant:string,actor:PermissionActor):McpPrincipal|undefined {
  if((input.sub===undefined)===(input.identityKey===undefined))return invalid();
  const value=refKey(input.sub??input.identityKey);
  const matches=snapshot.principals.filter(p=>input.sub!==undefined?p.sub===value:
    p.cloudAgent?.tenantId===tenant&&p.cloudAgent.identityKey===value);
  if(matches.length>1)return actor.kind==='coordinator'?denied():conflict();
  return matches[0];
}
function authorizeTarget(p:McpPrincipal|undefined,actor:PermissionActor,ports:PermissionPorts):McpPrincipal{
  if(!p?.cloudAgent||!p.enabled||p.cloudAgent.tenantId!==ports.tenantId||ports.ownerSubjects?.includes(p.sub)||
     (actor.kind==='coordinator'&&(p.sub===actor.sub||p.cloudAgent.identity!=='executor'||p.cloudAgent.coordinatorSub!==actor.sub)))
    return denied();
  return p;
}
async function authority(db:Surreal,snapshot:Snapshot,actor:PermissionActor,tenant:string):Promise<ActorAuthority|undefined>{
  if(actor.kind==='owner')return undefined;
  const principal=snapshot.principals.find(p=>p.sub===actor.sub);
  if(!principal?.enabled||principal.cloudAgent?.identity!=='coordinator'||principal.cloudAgent.tenantId!==tenant||
    principal.cloudAgent.scope!==actor.scope||!KEY.test(actor.sessionId))return denied();
  const [grant,subFence,sidFence]=await Promise.all([grantOf(db,actor.sub),db.select<Record<string,unknown>>(fence('sub',actor.sub)),
    db.select<Record<string,unknown>>(fence('session',actor.sessionId))]);
  if(!grant||grant.enabled!==true||grant.subject!==actor.sub||sidFence||
    (subFence&&(subFence.subject!==actor.sub||subFence.state!=='confirmed'))||grant.executorDelegation===undefined)return denied();
  let ceiling:ExecutorDelegation;try{ceiling=parseExecutorDelegation(grant.executorDelegation);}catch{return denied();}
  return {principal,grant,ceiling,subFence:subFence??undefined,sidFence:sidFence??undefined};
}
export async function executorManagerEnabled(db:Surreal,actor:PermissionActor,tenant:string):Promise<boolean>{
  if(actor.kind!=='coordinator')return false;
  try{return !!await authority(db,await readSnapshot(db),actor,tenant);}catch{return false;}
}
function withinCeiling(view:View,actor:PermissionActor,auth:ActorAuthority|undefined){
  if(actor.kind!=='coordinator')return;
  if(!auth||view.identity!=='executor'||view.coordinatorSub!==actor.sub||view.executorDelegation)return denied();
  for(const scope of view.allowedScopes){
    const cap=auth.ceiling.scenes[scope];
    if(!cap||!includes(cap.projects,view.projects)||!includes(cap.roles,view.roles)||!includes(cap.lanes,view.lanes)||
      (scope!=='product.ops'&&!includes(cap.codeProjects,view.codeProjects)))return denied();
  }
}
function desiredOf(input:Record<string,unknown>,prior:View|undefined,p:McpPrincipal,actor:PermissionActor):View {
  const enrolled=p.cloudAgent!;
  const identity=input.identity??prior?.identity??(actor.kind==='coordinator'?'executor':enrolled.identity);
  if(identity!=='coordinator'&&identity!=='executor')return invalid();
  if(Object.hasOwn(input,'wakeChannel')){if(identity!=='executor')return invalid();parseExecutorWakeChannelInput(input.wakeChannel);}
  if(actor.kind==='coordinator'&&identity!=='executor')return denied();
  if(input.defaultScope!==undefined&&input.scope!==undefined&&input.defaultScope!==input.scope)return invalid();
  const defaultScope=input.defaultScope??input.scope??prior?.defaultScope??enrolled.scope;
  if(typeof defaultScope!=='string'||!isMcpScenarioScope(defaultScope))return invalid();
  const allowedRaw=input.allowedScopes??(input.scope!==undefined?[defaultScope]:prior?.allowedScopes??[defaultScope]);
  if(!Array.isArray(allowedRaw)||allowedRaw.length===0||allowedRaw.length>3||
    allowedRaw.some(x=>typeof x!=='string'||!isMcpScenarioScope(x)))return invalid();
  const allowedScopes=[...new Set(allowedRaw as McpScenarioScope[])].sort();
  if(!allowedScopes.includes(defaultScope))return invalid();
  const fields=grantFields(p.sub,input.projects??prior?.projects,input.roles??prior?.roles,input.codeProjects??prior?.codeProjects??[]);
  if(!allowedScopes.some(s=>s!=='product.ops')&&fields.codeProjects.length)return invalid();
  let coordinatorSub:unknown,lanes:unknown;
  if(actor.kind==='coordinator'){
    if((input.coordinatorSub!==undefined&&input.coordinatorSub!==actor.sub)||input.executorDelegation!==undefined)return denied();
    coordinatorSub=actor.sub;lanes=input.lanes??prior?.lanes??[];
  }else if(identity==='executor'){
    coordinatorSub=input.coordinatorSub===null?undefined:input.coordinatorSub??prior?.coordinatorSub??undefined;
    lanes=input.lanes??prior?.lanes??[];
  }else if(input.coordinatorSub!==undefined||input.lanes!==undefined)return invalid();
  const dual=parseDualIdentityFields({identity,...(coordinatorSub===undefined?{}:{coordinatorSub}),...(lanes===undefined?{}:{lanes})});
  const delegation=identity==='coordinator'?
    (input.executorDelegation===null?undefined:input.executorDelegation===undefined?prior?.executorDelegation:parseExecutorDelegation(input.executorDelegation)):
    undefined;
  if(identity==='executor'&&input.executorDelegation!==undefined&&!(actor.kind==='owner'&&input.executorDelegation===null))return invalid();
  return {sub:p.sub,identityKey:enrolled.identityKey,tenantId:enrolled.tenantId,identity,defaultScope,allowedScopes,...fields,
    ...(identity==='executor'?{wakeChannel:executorWakeChannelView(Object.hasOwn(input,'wakeChannel')?input.wakeChannel:enrolled.wakeChannel)}:{}),
    coordinatorSub:dual.coordinatorSub??null,lanes:dual.lanes??[],revision:prior?.revision??0,...(delegation?{executorDelegation:delegation}:{})};
}

const eventKey=()=>new Date().toISOString()+':'+crypto.randomUUID();
const eventRecord=(key:string)=>new RecordId('audit','agent_permission:'+key);
async function denyAudit(db:Surreal,actor:{kind:'owner'|'coordinator'|'executor'|'unknown';sub:string},input:Record<string,unknown>,outcome:'denied'|'error',reason:string){
  const key=eventKey();
  try{
    // Record only identifiers already registered by the owner. An arbitrary
    // refused argument might contain a credential accidentally; never persist it.
    const snapshot=await readSnapshot(db);
    const matches=snapshot.principals.filter(p=>p.cloudAgent&&(input.sub!==undefined?p.sub===input.sub:p.cloudAgent.identityKey===input.identityKey));
    const target=matches.length===1?matches[0]:undefined;
    await db.query('CREATE ONLY $event CONTENT $body;', {event:eventRecord(key),body:{kind:'agent_permission',eventKey:key,
      actorKind:actor.kind,actorSub:MCP_PRINCIPAL_SUB.test(actor.sub)?actor.sub:'unknown',
      targetSub:target?.sub??null,identityKey:target?.cloudAgent?.identityKey??null,
      action:'permission_request',outcome,reason,at:new Date().toISOString(),before:null,after:null}});
  }catch{return unavailable();}
}
export async function auditExecutorManagementDenial(db:Surreal,actorSub:string,kind:'coordinator'|'executor'|'unknown',input:Record<string,unknown>={},reason:'forbidden'|'invalid'='forbidden'){
  await denyAudit(db,{kind,sub:actorSub},input,'denied',reason);
}

interface LeasePlan { record:RecordId;event:RecordId;beforeVersion:number;leaseId:string;next:Record<string,unknown>;entry:Record<string,unknown> }
/** The target grant is part of the same CAS and every queue claim writes its fence. */
async function leasePlans(db:Surreal,next:View):Promise<LeasePlan[]>{
  const [rows]=await db.query<[Record<string,unknown>[]]>(
    "SELECT * FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND lease.sub=$sub LIMIT 201;",{sub:next.sub});
  if(rows.length>200)return unavailable();
  return rows.flatMap(row=>{
    const lease=object(row.lease);
    if(next.identity==='executor'&&next.allowedScopes.includes(row.scope as McpScenarioScope)&&
      next.projects.includes(String(row.project))&&(!next.coordinatorSub||row.coordinatorSub===next.coordinatorSub)&&
      (row.lane===undefined||row.lane===null||next.lanes.includes(String(row.lane))))return [];
    if(!lease||typeof lease.id!=='string'||!Number.isSafeInteger(row.version)||typeof row.taskId!=='string')return unavailable();
    const version=Number(row.version)+1,key=row.taskId+':'+String(version).padStart(10,'0');
    const {lease:_,...task}=recordBody(row);
    return [{record:new RecordId('company_meta','dual:task:'+row.taskId),event:new RecordId('audit','dual:'+key),
      beforeVersion:Number(row.version),leaseId:lease.id,next:{...task,version,state:'queued'},
      entry:{kind:'dual_event',eventKey:key,taskId:row.taskId,version,project:row.project,tenantId:row.tenantId,
        scope:row.scope,coordinatorSub:row.coordinatorSub,...(row.coordinatorId?{coordinatorId:row.coordinatorId}:{}),state:'queued',action:'lease_revoked',actor:'system',
        executorSub:next.sub,at:new Date().toISOString(),...(row.lane?{lane:row.lane}:{})}}];
  });
}
async function protectCoordinator(db:Surreal,prior:View|undefined,next:View,snapshot:Snapshot){
  if(prior?.identity!=='coordinator')return;
  const shrinking=next.identity!=='coordinator'||next.defaultScope!==prior.defaultScope||!includes(next.projects,prior.projects);
  if(!shrinking)return;
  const bound=snapshot.principals.some(p=>p.enabled&&p.cloudAgent?.coordinatorSub===prior.sub);
  const [rows]=await db.query<[unknown[]]>("SELECT taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND coordinatorSub=$sub AND state!='done' LIMIT 1;",{sub:prior.sub});
  if(bound||rows.length)throw new CompanyError('conflict','协调者仍有归属执行者或未结工单；先处理归属/工作，再调整身份场景或收缩项目');
}
async function boundGrantOf(db:Surreal,snapshot:Snapshot,next:View,actor:PermissionActor):Promise<Record<string,unknown>|undefined>{
  if(!next.coordinatorSub)return undefined;
  const p=snapshot.principals.find(x=>x.sub===next.coordinatorSub);
  const grant=p?await grantOf(db,p.sub):undefined;
  if(!p?.enabled||p.cloudAgent?.identity!=='coordinator'||p.cloudAgent.tenantId!==next.tenantId||
    !grant||grant.subject!==p.sub||grant.enabled!==true)return invalid();
  // Management delegation is explicit and may cover projects beyond the
  // coordinator's own dispatch rights; it never expands those dispatch rights.
  if(actor.kind==='owner'&&!includes(keys(grant.projects),next.projects)){
    if(grant.executorDelegation===undefined)return invalid();
    const cap=parseExecutorDelegation(grant.executorDelegation);
    for(const scope of next.allowedScopes){
      const row=cap.scenes[scope];
      if(!row||!includes(row.projects,next.projects)||!includes(row.roles,next.roles)||!includes(row.lanes,next.lanes)||
        (scope!=='product.ops'&&!includes(row.codeProjects,next.codeProjects)))return invalid();
    }
  }
  return grant;
}
async function verifyProjects(db:Surreal,next:View):Promise<RecordId[]>{
  const keys=[...new Set([...next.projects,...Object.values(next.executorDelegation?.scenes??{}).flatMap(x=>x?.projects??[])])];
  const ids=keys.map(p=>new RecordId('project',p));
  const [rows]=await db.query<[unknown[]]>('SELECT id FROM project WHERE id IN $ids;',{ids});
  if(rows.length!==ids.length)return invalid();return ids;
}
function principalFor(p:McpPrincipal,next:View,wakeChannel:ExecutorWakeChannel):McpPrincipal {
  const enrollment:CloudAgentEnrollment={identityKey:next.identityKey,tenantId:next.tenantId,identity:next.identity,
    scope:next.defaultScope,defaultScope:next.defaultScope,allowedScopes:next.allowedScopes,
    ...(next.identity==='executor'&&wakeChannel.kind!=='pull_only'?{wakeChannel}:{}),
    ...(next.coordinatorSub?{coordinatorSub:next.coordinatorSub}:{}),...(next.identity==='executor'?{lanes:next.lanes}:{})};
  return {...p,providers:[next.identity==='coordinator'?'company-coordinator':'cloud-agent'],cloudAgent:enrollment,
    updated_at:new Date().toISOString(),enabled:true};
}
type PermissionResult={status:'created'|'updated'|'unchanged'|'inspected';permissions:View;eventKey:string;replayed?:boolean};
interface PermissionReceipt { digest:string;result:PermissionResult }
async function readReceipt(db:Surreal,record:RecordId,signature:string):Promise<PermissionResult|undefined>{
  const found=await db.select<PermissionReceipt>(record);
  if(!found)return undefined;
  if(found.digest!==signature||!object(found.result)||!object(found.result.permissions))return conflict();
  return found.result;
}
const samePermissionView=(current:View,saved:View)=>eq(current,saved.identity==='executor'&&(saved.wakeChannel===undefined||hasRetiredExecutorWakeChannel(saved.wakeChannel))?
  {...saved,wakeChannel:executorWakeChannelView(undefined)}:saved);
const permittedFence=(row:Record<string,unknown>|undefined,sub:string)=>!row||(row.subject===sub&&row.state==='confirmed');

type CommitInput={snapshot:Snapshot;actor:PermissionActor;auth?:ActorAuthority;p:McpPrincipal;
  beforeGrant?:Record<string,unknown>;afterGrant?:Record<string,unknown>;afterPrincipal?:McpPrincipal;
  next:View;prior?:View;boundGrant?:Record<string,unknown>;targetFence?:Record<string,unknown>;
  ids:RecordId[];plans:LeasePlan[];result:PermissionResult;operation:string;receipt?:RecordId;signature?:string};
async function commitPermission(db:Surreal,c:CommitInput):Promise<PermissionResult>{
  const targetGrant=coordinationRecord('grant',c.p.sub);
  const after=c.afterPrincipal===undefined?c.snapshot.raw:
    [...c.snapshot.raw.filter(value=>object(value)?.sub!==c.p.sub),c.afterPrincipal];
  const actorGuard=c.auth? `
    IF (SELECT * FROM ONLY $actor_grant) != $actor_before
       OR (SELECT * FROM ONLY $actor_sub_fence) != $actor_sub_before
       OR (SELECT * FROM ONLY $actor_sid_fence) != NONE { THROW 'agent permission conflict' };
    UPDATE ONLY $actor_grant SET dualFence=(dualFence ?? 0)+1;
  `:'';
  const boundGuard=c.boundGrant&&c.next.coordinatorSub!==c.actor.sub?
    "IF (SELECT * FROM ONLY $bound_grant) != $bound_before { THROW 'agent permission conflict' };":'';
  const coordinatorShrink=c.prior?.identity==='coordinator'&&
    (c.next.identity!=='coordinator'||c.next.defaultScope!==c.prior.defaultScope||!includes(c.next.projects,c.prior.projects));
  const ownerGuard=coordinatorShrink?
    "IF array::len((SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND coordinatorSub=$target_sub AND state!='done' LIMIT 1)) > 0 { THROW 'agent permission conflict' };":'';
  const update=c.afterPrincipal!==undefined?
    "UPSERT ONLY $record SET principals=$after; UPSERT ONLY $target_grant CONTENT $grant_after;":
    "UPDATE ONLY $target_grant SET dualFence=(dualFence ?? 0)+1;";
  const event=c.result.eventKey;
  const body={kind:'agent_permission',eventKey:event,actorKind:c.actor.kind,actorSub:c.actor.sub,
    targetSub:c.p.sub,identityKey:c.next.identityKey,tenantId:c.next.tenantId,action:c.operation,
    outcome:c.result.status,at:new Date().toISOString(),before:c.prior??null,after:c.result.permissions,
    releasedLeases:c.plans.length};
  try{
    await db.query(`BEGIN;
      IF ((SELECT VALUE principals FROM ONLY $record) ?? []) != $before { THROW 'agent permission conflict' };
      IF (SELECT * FROM ONLY $target_grant) != $target_before
         OR (SELECT * FROM ONLY $target_fence) != $target_fence_before { THROW 'agent permission conflict' };
      ${actorGuard}
      ${boundGuard}
      ${ownerGuard}
      IF array::len((SELECT VALUE id FROM project WHERE id IN $ids)) != array::len($ids) { THROW 'agent permission conflict' };
      ${update}
      FOR $plan IN $plans {
        LET $r=$plan.record; LET $e=$plan.event; LET $old=SELECT * FROM ONLY $r;
        IF $old.version != $plan.beforeVersion OR $old.state != 'claimed' OR $old.lease.id != $plan.leaseId
           OR $old.lease.sub != $target_sub { THROW 'agent permission conflict' };
        UPDATE ONLY $r CONTENT $plan.next;
        UPDATE ONLY $r SET updatedAt=time::now();
        CREATE ONLY $e CONTENT $plan.entry;
      };
      CREATE ONLY $event CONTENT $body;
      ${c.receipt?"CREATE ONLY $receipt CONTENT {kind:'agent_permission_receipt',digest:$signature,result:$result};":''}
      COMMIT;`,{
      record:MCP_PRINCIPALS_RECORD,before:c.snapshot.raw,after,target_grant:targetGrant,target_before:c.beforeGrant,
      target_fence:fence('sub',c.p.sub),target_fence_before:c.targetFence,
      grant_after:c.afterGrant,target_sub:c.p.sub,event:eventRecord(event),body,plans:c.plans,ids:c.ids,
      receipt:c.receipt,signature:c.signature,result:c.result,
      ...(c.auth?{actor_grant:coordinationRecord('grant',c.actor.sub),actor_before:c.auth.grant,
        actor_sub_fence:fence('sub',c.actor.sub),actor_sub_before:c.auth.subFence,
        actor_sid_fence:fence('session',(c.actor as Extract<PermissionActor,{kind:'coordinator'}>).sessionId)}:{}),
      ...(c.boundGrant&&c.next.coordinatorSub!==c.actor.sub?{bound_grant:coordinationRecord('grant',c.next.coordinatorSub!),bound_before:c.boundGrant}:{})
    });
  }catch(error){
    if(c.receipt&&c.signature){
      const prior=await readReceipt(db,c.receipt,c.signature);
      if(prior)return prior;
    }
    if(/agent permission conflict|already exists|transaction.*(conflict|retry)|conflict.*transaction|read or write conflict/i.test(error instanceof Error?error.message:''))return conflict();
    return unavailable();
  }
  const confirmed=await db.select<Record<string,unknown>>(eventRecord(event));
  if(!confirmed||confirmed.eventKey!==event||confirmed.targetSub!==c.p.sub)return unavailable();
  return c.result;
}
async function currentTarget(db:Surreal,input:Record<string,unknown>,actor:PermissionActor,ports:PermissionPorts){
  const snapshot=await readSnapshot(db),auth=await authority(db,snapshot,actor,ports.tenantId);
  const p=authorizeTarget(targetOf(snapshot,input,ports.tenantId,actor),actor,ports);
  const grant=await grantOf(db,p.sub);
  if(!grant)return denied();
  const view=viewOf(p,grant);
  withinCeiling(view,actor,auth);
  const targetFence=await db.select<Record<string,unknown>>(fence('sub',p.sub))??undefined;
  if(!permittedFence(targetFence,p.sub))return denied();
  return {snapshot,auth,p,grant,view,targetFence};
}
async function deliverLink(db:Surreal,actor:PermissionActor,ports:PermissionPorts,result:PermissionResult){
  const target={sub:result.permissions.sub};
  const before=await currentTarget(db,target,actor,ports);
  if(!samePermissionView(before.view,result.permissions))return conflict();
  // Only a post-commit successful authorization can request a short-lived link.
  const link=await ports.issueLogin(before.view.identityKey,before.view.sub);
  const current=await currentTarget(db,target,actor,ports);
  if(!samePermissionView(current.view,result.permissions))return conflict();
  const auditResult:PermissionResult={status:'inspected',eventKey:eventKey(),permissions:current.view};
  await commitPermission(db,{snapshot:current.snapshot,actor,auth:current.auth,p:current.p,beforeGrant:current.grant,
    next:current.view,prior:current.view,targetFence:current.targetFence,ids:await verifyProjects(db,current.view),
    plans:[],result:auditResult,operation:'login_link_issued'});
  // Link only in this response; no audit or receipt body contains it.
  return {...result,...link};
}
const allowedInput=['action','identityKey','sub','requestKey','expectedRevision','identity','scope','defaultScope','allowedScopes',
  'projects','roles','codeProjects','coordinatorSub','lanes','executorDelegation','label','issueLogin','wakeChannel'] as const;

/** Owner updates, or coordinator managed executor inspect/onboard/update. Never sends arbitrary IdP requests. */
export async function manageAgentPermissions(db:Surreal,input:Record<string,unknown>,actor:PermissionActor,ports:PermissionPorts):Promise<unknown>{
  try{
    if(Object.hasOwn(input,'wakeChannel')){if(actor.kind!=='owner')return denied();parseExecutorWakeChannelInput(input.wakeChannel);}
    exact(input,allowedInput);
    const action=input.action??'update';
    if((action!=='inspect'&&action!=='onboard'&&action!=='update')|| (actor.kind==='owner'&&action==='onboard'))return invalid();
    if(input.issueLogin!==undefined&&typeof input.issueLogin!=='boolean')return invalid();
    if(input.expectedRevision!==undefined&&(!Number.isSafeInteger(input.expectedRevision)||Number(input.expectedRevision)<0))return invalid();
    if(action==='inspect'){
      exact(input,['action','sub','identityKey']);
      const c=await currentTarget(db,input,actor,ports);
      const result:PermissionResult={status:'inspected',permissions:c.view,eventKey:eventKey()};
      await commitPermission(db,{snapshot:c.snapshot,actor,auth:c.auth,p:c.p,beforeGrant:c.grant,next:c.view,prior:c.view,
        targetFence:c.targetFence,ids:await verifyProjects(db,c.view),plans:[],result,operation:'inspect'});
      return result;
    }
    const requestKey=refKey(input.requestKey);
    const signature=await digestOf(input), receipt=receiptRef((await digestOf([actor.kind,actor.sub,requestKey])).slice(7));
    let snapshot=await readSnapshot(db),auth=await authority(db,snapshot,actor,ports.tenantId);
    const replay=await readReceipt(db,receipt,signature);
    if(replay){
      const c=await currentTarget(db,{sub:replay.permissions.sub},actor,ports);
      if(!samePermissionView(c.view,replay.permissions))return conflict();
      return {...replay,permissions:c.view,replayed:true}; // no replay of a one-time link
    }
    let p=targetOf(snapshot,input,ports.tenantId,actor),beforeGrant:Record<string,unknown>|undefined,previous:View|undefined;
    if(action==='onboard'){
      if(actor.kind!=='coordinator'||input.identityKey===undefined||input.sub!==undefined)return denied();
      if(p)return denied();
      const identityKey=refKey(input.identityKey);
      const label=typeof input.label==='string'?input.label.trim():identityKey;
      if(!label||label.length>80||/[\r\n]/.test(label))return invalid();
      // Validate full proposed permissions/ceiling before contacting the IdP.
      const placeholder:McpPrincipal={sub:'pending',enabled:true,label,providers:['cloud-agent'],
        cloudAgent:{tenantId:ports.tenantId,identityKey,identity:'executor',scope:'product.iterate'}};
      const proposed=desiredOf(input,undefined,placeholder,actor);
      withinCeiling(proposed,actor,auth);await verifyProjects(db,proposed);
      const sub=await ports.provision(identityKey,label);
      if(!MCP_PRINCIPAL_SUB.test(sub)||sub===actor.sub||ports.ownerSubjects?.includes(sub))return denied();
      snapshot=await readSnapshot(db);auth=await authority(db,snapshot,actor,ports.tenantId);
      if(snapshot.principals.some(entry=>entry.sub===sub||entry.cloudAgent?.tenantId===ports.tenantId&&entry.cloudAgent.identityKey===identityKey))return conflict();
      if(await grantOf(db,sub))return conflict();
      p={...placeholder,sub};
    }else{
      if(input.label!==undefined)return invalid();
      p=authorizeTarget(p,actor,ports);
      beforeGrant=await grantOf(db,p.sub);
      if(!beforeGrant)return denied();
      previous=viewOf(p,beforeGrant);
      withinCeiling(previous,actor,auth);
      if(input.expectedRevision!==undefined&&input.expectedRevision!==previous.revision)return conflict();
    }
    if(!p)return denied();
    const targetFence=await db.select<Record<string,unknown>>(fence('sub',p.sub))??undefined;
    if(!permittedFence(targetFence,p.sub))return denied();
    let next=desiredOf(input,previous,p,actor);
    withinCeiling(next,actor,auth);
    await protectCoordinator(db,previous,next,snapshot);
    const boundGrant=await boundGrantOf(db,snapshot,next,actor),ids=await verifyProjects(db,next);
    const oldWake=parseExecutorWakeChannel(p.cloudAgent?.wakeChannel);
    const wakeChannel=next.identity==='executor'?(Object.hasOwn(input,'wakeChannel')?parseExecutorWakeChannelInput(input.wakeChannel):oldWake):parseExecutorWakeChannel(null);
    // Two webhook URLs on the same host have identical public views; compare the normalized
    // private config separately. Only the public view enters immutable receipts and audit.
    const legacyWake=hasRetiredExecutorWakeChannel(object(object(snapshot.raw.find(value=>object(value)?.sub===p!.sub))?.cloudAgent)?.wakeChannel);
    const changed=!previous||!eq(previous,next)||!eq(oldWake,wakeChannel)||(legacyWake&&Object.hasOwn(input,'wakeChannel'));
    if(changed)next={...next,revision:(previous?.revision??0)+1};
    const afterGrant=changed?{...(beforeGrant?recordBody(beforeGrant):{}),subject:p.sub,enabled:true,projects:next.projects,
      roles:next.roles,tasks:[],codeProjects:next.codeProjects,permissionRevision:next.revision,
      executorDelegation:next.executorDelegation,
      dualFence:Number(beforeGrant?.dualFence??0)+1,issuedBy:actor.sub,issuedAt:new Date().toISOString()}:undefined;
    const result:PermissionResult={status:!previous?'created':changed?'updated':'unchanged',permissions:next,eventKey:eventKey()};
    const plans=changed&&previous?await leasePlans(db,next):[];
    const committed=await commitPermission(db,{snapshot,actor,auth,p,beforeGrant,afterGrant,afterPrincipal:changed?principalFor(p,next,wakeChannel):undefined,
      next,prior:previous,boundGrant,targetFence,ids,plans,result,operation:action,receipt,signature});
    const confirmed=await readReceipt(db,receipt,signature);
    if(!confirmed||!eq(confirmed,committed))return unavailable();
    if(committed.eventKey!==result.eventKey){
      const c=await currentTarget(db,{sub:committed.permissions.sub},actor,ports);
      if(!samePermissionView(c.view,committed.permissions))return conflict();
      return {...committed,permissions:c.view,replayed:true};
    }
    if(input.issueLogin===true||action==='onboard'&&input.issueLogin!==false)return await deliverLink(db,actor,ports,result);
    return result;
  }catch(error){
    await denyAudit(db,actor,input,error instanceof CompanyError&&error.code==='forbidden'?'denied':'error',
      error instanceof CompanyError?error.code:'unavailable');
    if(error instanceof CompanyError)throw error;
    return unavailable();
  }
}

/** Owner-only fixed query with chronological event key pagination, no upstream credentials. */
export async function agentPermissionAudit(db:Surreal,input:Record<string,unknown>){
  exact(input,['identityKey','sub','limit','after']);
  if((input.identityKey===undefined)===(input.sub===undefined))return invalid();
  const identityKey=input.identityKey===undefined?undefined:refKey(input.identityKey);
  let sub=input.sub===undefined?undefined:refKey(input.sub);
  if(identityKey!==undefined){
    const matches=(await readSnapshot(db)).principals.filter(p=>p.cloudAgent?.identityKey===identityKey);
    if(matches.length>1)return conflict();
    sub=matches[0]?.sub;
  }
  const limit=input.limit===undefined?50:input.limit;
  if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>100)return invalid();
  const after=input.after===undefined?undefined:refKey(input.after);
  const [rows]=await db.query<[Record<string,unknown>[]]>(`
    SELECT eventKey, actorKind, actorSub, targetSub, identityKey, tenantId, action, outcome, reason, at, before, after, releasedLeases
    FROM audit:⟨agent_permission:⟩..⟨agent_permission;⟩ WHERE kind='agent_permission'
    AND (($sub!=NONE AND (targetSub=$sub OR actorSub=$sub)) OR ($key!=NONE AND identityKey=$key))
    AND ($after=NONE OR eventKey<$after) ORDER BY eventKey DESC LIMIT $limit;`,{sub,key:identityKey,after,limit:limit+1});
  const events=rows.slice(0,limit);
  return {events,...(rows.length>limit?{nextCursor:events.at(-1)?.eventKey}:{})};
}
