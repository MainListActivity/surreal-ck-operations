/** Logical session identity is NOT an OAuth session id. Only owner-enrolled cloud
 * identity keys or explicitly bound opt-in Paseo UUIDs can be used for dispatch. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { teamMemberRef, paseoRosterRef } from './dual-roster.ts';
import { MCP_PRINCIPALS_RECORD, MCP_PRINCIPAL_SUB } from './mcp-principals.ts';
import { cloudAgentScopes, type McpScenarioScope } from './mcp-scopes.ts';
import type { DualActor } from './dual-queue.ts';

export type SessionTask = {tenantId:string;coordinatorSub:string;coordinatorId?:string;project:string;scope:McpScenarioScope;lane?:string};
export type SessionTarget = {sessionId:string;sub:string;runnerId?:string};
type Obj=Record<string,unknown>;
type Principal = {sub:string;identityKey:string;tenantId:string;projects:string[];scopes:McpScenarioScope[];coordinatorSub?:string;lanes?:string[]};
const denied=():never=>{throw new CompanyError('forbidden','执行会话不在当前主体或协调席位团队及项目授权范围');};
const bad=():never=>{throw new CompanyError('invalid','执行会话参数无效或重复');};
export const isLogicalSessionId=(v:unknown):v is string=>typeof v==='string'&&(/^(?:cloud:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|paseo:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/).test(v);
const strList=(v:unknown):v is string[]=>Array.isArray(v)&&v.every(x=>typeof x==='string');
const subOk=(v:unknown):v is string=>typeof v==='string'&&MCP_PRINCIPAL_SUB.test(v);
const teamRange='company_meta:⟨dual:team:⟩..⟨dual:team;⟩';
const object=(v:unknown):v is Obj=>!!v&&typeof v==='object'&&!Array.isArray(v);
const grantRef=(sub:string)=>new RecordId('company_meta','coordination:grant:'+sub);
const fenceRef=(sub:string)=>new RecordId('company_meta','mcp_agent_revoke:sub:'+sub);
async function principal(db:Surreal,query:{sub?:string;identityKey?:string;tenant?:string}):Promise<Principal>{
  const [state]=await db.query<[Obj]>(`RETURN {
    rows:((SELECT VALUE principals FROM ONLY $registry) ?? []).filter(|$p|
      IF $sub!=NONE {$p.sub=$sub} ELSE {$p.cloudAgent.identityKey=$key AND $p.cloudAgent.tenantId=$tenant})
    .map(|$p| {sub:$p.sub, enabled:$p.enabled, identity:$p.cloudAgent.identity, identityKey:$p.cloudAgent.identityKey,
      tenantId:$p.cloudAgent.tenantId, scope:$p.cloudAgent.scope, defaultScope:$p.cloudAgent.defaultScope,
      allowedScopes:$p.cloudAgent.allowedScopes, coordinatorSub:$p.cloudAgent.coordinatorSub, lanes:$p.cloudAgent.lanes})
  };`,{registry:MCP_PRINCIPALS_RECORD,sub:query.sub,key:query.identityKey,tenant:query.tenant});
  const rows=state?.rows;
  if(!Array.isArray(rows)||rows.length!==1||!object(rows[0]))return denied();
  const p=rows[0];
  if(p.enabled!==true||p.identity!=='executor'||!subOk(p.sub)||typeof p.identityKey!=='string'||!isLogicalSessionId('cloud:'+p.identityKey)||typeof p.tenantId!=='string'||!p.tenantId||
    (query.tenant!==undefined&&p.tenantId!==query.tenant)||(p.coordinatorSub!==undefined&&!subOk(p.coordinatorSub))||
    (p.lanes!==undefined&&!strList(p.lanes)))return denied();
  let scopes:McpScenarioScope[];try{scopes=cloudAgentScopes({scope:p.scope,defaultScope:p.defaultScope,allowedScopes:p.allowedScopes}).allowedScopes;}catch{return denied();}
  const [granted]=await db.query<[Obj]>(`RETURN {grant:(SELECT subject,enabled,projects FROM ONLY $grant),fence:(SELECT subject,state FROM ONLY $fence)};`,{grant:grantRef(p.sub),fence:fenceRef(p.sub)});
  const g=granted?.grant,f=granted?.fence;
  if(!object(g)||g.enabled!==true||g.subject!==p.sub||!strList(g.projects)||(f!==undefined&&f!==null&&(!object(f)||f.state!=='confirmed'||f.subject!==p.sub)))return denied();
  return {sub:p.sub,identityKey:p.identityKey,tenantId:p.tenantId,projects:g.projects,scopes,
    ...(typeof p.coordinatorSub==='string'?{coordinatorSub:p.coordinatorSub}:{}),...(strList(p.lanes)?{lanes:p.lanes}:{})};
}
async function optedIn(db:Surreal,tenant:string,sid:string) {
  const [r]=await db.query<[Obj]>(`SELECT kind,enabled,archived,confirmedActive,tenantId,sessionId,executorSub,runnerId,projects,scopes,registrationRevision FROM ONLY $r;`,{r:paseoRosterRef(tenant,sid)});
  if(!object(r)||r.kind!=='dual_paseo_roster'||r.tenantId!==tenant||r.sessionId!==sid||r.enabled!==true||r.confirmedActive!==true||r.archived!==false||
    !subOk(r.executorSub)||typeof r.runnerId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(r.runnerId)||!strList(r.projects)||!strList(r.scopes)||
    !Number.isSafeInteger(r.registrationRevision)||Number(r.registrationRevision)<1)return denied();
  return {sub:r.executorSub,runnerId:r.runnerId,projects:r.projects,scopes:r.scopes};
}
/** Compute the effective queue scope/project ceiling of the selected logical executor.
 * A Paseo binding may itself be narrower than the account and than the request's default scene. */
export async function executorSlot(db:Surreal,a:DualActor,requested?:unknown,directedQueue=false){
  if(a.identity!=='executor'||!subOk(a.sub)||!strList(a.projects))return denied();
  const p=await principal(db,{sub:a.sub,tenant:a.tenantId});
  const scopes=p.scopes.filter(s=>(directedQueue?(a.queueScopes??[a.scope]):[a.scope]).includes(s));
  const projects=p.projects.filter(x=>a.projects.includes(x));
  if(!scopes.length||!projects.length)return denied();
  const canonical='cloud:'+p.identityKey;
  if(requested===undefined||requested===canonical)return {id:canonical,scopes,projects};
  if(!isLogicalSessionId(requested)||!requested.startsWith('paseo:'))return denied();
  const r=await optedIn(db,p.tenantId,requested);
  const slotScopes=scopes.filter(sc=>r.scopes.includes(sc)),slotProjects=projects.filter(pk=>r.projects.includes(pk));
  if(r.sub!==p.sub||!slotScopes.length||!slotProjects.length)return denied();
  return {id:requested,scopes:slotScopes,projects:slotProjects};
}
export async function executorSession(db:Surreal,a:DualActor,requested?:unknown):Promise<string>{
  return (await executorSlot(db,a,requested)).id;
}
export async function seatSession(db:Surreal,t:SessionTask,sid:unknown):Promise<SessionTarget>{
  if(!isLogicalSessionId(sid))return denied();
  const [m]=await db.query<[Obj]>(`SELECT kind,tenantId,sessionId,coordinatorSub,coordinatorId,executorSub,runnerId FROM ONLY $m;`,{m:teamMemberRef(t.tenantId,sid)});
  if(!object(m)||m.kind!=='dual_team_member'||m.tenantId!==t.tenantId||m.sessionId!==sid||m.coordinatorSub!==t.coordinatorSub||m.coordinatorId!==(t.coordinatorId??'default'))return denied();
  let p:Principal,runnerId:string|undefined;
  if(sid.startsWith('cloud:')){
    p=await principal(db,{identityKey:sid.slice(6),tenant:t.tenantId});
    if(m.executorSub!==p.sub)return denied();
  }else{
    const r=await optedIn(db,t.tenantId,sid);
    p=await principal(db,{sub:r.sub,tenant:t.tenantId});runnerId=r.runnerId;
    if(m.executorSub!==r.sub||m.runnerId!==r.runnerId||!r.projects.includes(t.project)||!r.scopes.includes(t.scope))return denied();
  }
  if(!p.projects.includes(t.project)||!p.scopes.includes(t.scope)||(p.coordinatorSub&&p.coordinatorSub!==t.coordinatorSub)||(t.lane&&!p.lanes?.includes(t.lane)))return denied();
  return {sub:p.sub,sessionId:sid,...(runnerId?{runnerId}:{})};
}
export async function seatParticipantSessions(db:Surreal,t:SessionTask,raw?:unknown):Promise<string[]>{
  if(raw!==undefined){
    if(!Array.isArray(raw)||raw.length>100||!raw.every(isLogicalSessionId)||new Set(raw).size!==raw.length)return bad();
    for(const sid of raw)await seatSession(db,t,sid);
    return [...raw].sort();
  }
  const [ids]=await db.query<[unknown[]]>(`SELECT VALUE sessionId FROM ${teamRange} WHERE kind='dual_team_member' AND tenantId=$tenant AND coordinatorSub=$coord AND coordinatorId=$seat ORDER BY sessionId LIMIT 101;`,{tenant:t.tenantId,coord:t.coordinatorSub,seat:t.coordinatorId??'default'});
  if(!Array.isArray(ids)||ids.length>100||!ids.every(isLogicalSessionId)||new Set(ids).size!==ids.length)return bad();
  const eligible:string[]=[];
  // Unbound Stage 1 observations remain visible; they cannot join a dispatchable participant set.
  for(const sid of ids)try{await seatSession(db,t,sid);eligible.push(sid);}catch(e){if(!(e instanceof CompanyError)||e.code!=='forbidden')throw e;}
  return eligible;
}
/** For use INSIDE task mutation transaction, after caller/owner seat authorization.
 * Frozen member/roster/grant refs are derived exclusively by the backend. SQL repeats
 * ownership, binding, enrollment and project/scope checks even for a prior read. */
export const sessionCheckVars=(t:SessionTask,targets:readonly SessionTarget[])=>({
  dual_session_context:{tenant:t.tenantId,coordinator:t.coordinatorSub,seat:t.coordinatorId??'default',project:t.project,scope:t.scope,lane:t.lane},
  dual_session_checks:targets.map(x=>({sessionId:x.sessionId,sub:x.sub,runnerId:x.runnerId,
    member:teamMemberRef(t.tenantId,x.sessionId),roster:paseoRosterRef(t.tenantId,x.sessionId),grant:grantRef(x.sub),fence:fenceRef(x.sub)})),
  dual_session_directory:MCP_PRINCIPALS_RECORD
});
export const sessionChecksSql=`
  LET $session_checks_valid=$dual_session_checks.map(|$sc| {
    LET $cx=$dual_session_context;
    LET $mbr=SELECT kind,tenantId,sessionId,coordinatorSub,coordinatorId,executorSub,runnerId FROM ONLY $sc.member;
    LET $ps=((SELECT VALUE principals FROM ONLY $dual_session_directory) ?? []).filter(|$p| $p.sub=$sc.sub);
    LET $p=$ps[0]; LET $ca=$p.cloudAgent;
    LET $gg=SELECT subject,enabled,projects FROM ONLY $sc.grant;
    LET $ff=SELECT subject,state FROM ONLY $sc.fence;
    LET $base=$mbr.kind='dual_team_member' AND $mbr.tenantId=$cx.tenant AND $mbr.sessionId=$sc.sessionId AND $mbr.coordinatorSub=$cx.coordinator
      AND $mbr.coordinatorId=$cx.seat AND $mbr.executorSub=$sc.sub AND array::len($ps)=1 AND $p.enabled=true
      AND $ca.identity='executor' AND $ca.tenantId=$cx.tenant AND ($ca.coordinatorSub=NONE OR $ca.coordinatorSub=$cx.coordinator)
      AND ($cx.lane=NONE OR $cx.lane IN ($ca.lanes ?? [])) AND $cx.scope IN ($ca.allowedScopes ?? [$ca.scope])
      AND $gg.enabled=true AND $gg.subject=$sc.sub AND $cx.project IN ($gg.projects ?? [])
      AND ($ff=NONE OR ($ff.state='confirmed' AND $ff.subject=$sc.sub));
    LET $rr=IF $sc.runnerId!=NONE {SELECT kind,enabled,confirmedActive,archived,registrationRevision,tenantId,sessionId,executorSub,runnerId,projects,scopes FROM ONLY $sc.roster} ELSE {NONE};
    LET $native=IF $sc.runnerId!=NONE {
      $rr.kind='dual_paseo_roster' AND $rr.enabled=true AND $rr.confirmedActive=true AND $rr.archived=false
        AND ($rr.registrationRevision ?? 0)>=1 AND $rr.tenantId=$cx.tenant AND $rr.sessionId=$sc.sessionId AND $rr.executorSub=$sc.sub
        AND $rr.runnerId=$sc.runnerId AND $mbr.runnerId=$sc.runnerId AND $cx.project IN ($rr.projects ?? [])
        AND $cx.scope IN ($rr.scopes ?? [])
    } ELSE {'cloud:'+$ca.identityKey=$sc.sessionId};
    RETURN $base=true AND $native=true;
  });
  IF !array::all($session_checks_valid) {THROW 'dual forbidden'};
  FOR $sc IN $dual_session_checks {
    IF $sc.runnerId!=NONE {UPDATE ONLY $sc.roster SET teamFence=(teamFence ?? 0)+1 RETURN NONE;};
    UPDATE ONLY $sc.member SET teamFence=(teamFence ?? 0)+1 RETURN NONE;
    UPDATE ONLY $sc.grant SET dualFence=(dualFence ?? 0)+1 RETURN NONE;
  };
`;
