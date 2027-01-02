import { drainStates, drainDenied } from './dual-session-drain.ts';
import { recommendAffinity } from './dual-team-affinity.ts';
import { teamNoActiveLeaseSql } from './dual-team-lease.ts';
/** Stage 1 is roster discovery and exclusive seat membership only. Never spin up a
 * session, invoke a message endpoint, or copy a task, credential or conversation body. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { dailySafeProse } from './dual-display-text.ts';
import { isoDateTimeOf } from './iso-time.ts';
import { MCP_PRINCIPALS_RECORD } from './mcp-principals.ts';
import { isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { sha256Hex } from './sha256.ts';
import type { DualSeat } from './dual-seats.ts';

type Input=Record<string,unknown>;
type Status='ready'|'busy'|'needs_attention'|'offline';
type Row={sessionId:string;kind:'cloud'|'paseo';projects:string[];scopes:McpScenarioScope[];status:Status;
  online:boolean|null;pendingCount:number|null;observedAt:string|null;dispatchable?:boolean;draining?:boolean;title?:string;provider?:string;model?:string;reasoning?:string};
type Member={sessionId:string;coordinatorId:string;coordinatorSub:string};
type Snapshot={rows:Row[];members:Member[]};
const notAllowed=():never=>{throw new CompanyError('forbidden','会话不在当前席位可管理范围');};
const bad=():never=>{throw new CompanyError('invalid','团队操作参数无效');};
const clash=():never=>{throw new CompanyError('conflict','该会话已有独占归属，请选择其他会话');};
const busy=():never=>{throw new CompanyError('conflict','会话仍有有效租约，不能移出');};
const invalidStore=():never=>{throw new CompanyError('unavailable','无法读取可信名册');};
const key=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const project=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const legalSessionId=(x:unknown):x is string=>typeof x==='string'&&(
  (x.startsWith('cloud:')&&key(x.slice(6)))||(x.startsWith('paseo:')&&uuid.test(x.slice(6))));
const ref=(kind:'team'|'paseo',tenant:string,id:string)=>new RecordId('company_meta','dual:'+kind+':'+sha256Hex(JSON.stringify([tenant,id])));
const cleanText=(x:unknown,max=100)=>{
  if(typeof x!=='string'||x===''||/[\\/\r\n\t]|(?:https?|file):|@|[?&](?:code|ticket)=/i.test(x))return undefined;
  if(!/^[\p{L}\p{N}][\p{L}\p{N} ._()（）-]{0,79}$/u.test(x)||/[A-Za-z0-9_=-]{32,}/.test(x))return undefined;
  try{return dailySafeProse(x,'名册元数据',max);}catch{return undefined;}
};
const cleanList=<T extends string>(x:unknown,guard:(s:unknown)=>s is T):T[]=>Array.isArray(x)&&x.every(guard)?[...new Set(x)].sort():[];
const shared=(a:string[],b:readonly string[])=>a.filter(x=>b.includes(x));
const freshFor=5*60*1000;
const teamRange='company_meta:⟨dual:team:⟩..⟨dual:team;⟩';
const paseoRange='company_meta:⟨dual:paseo:⟩..⟨dual:paseo;⟩';
const tasks='company_meta:⟨dual:task:⟩..⟨dual:task;⟩';
const enabledCloudFilter=`$p.enabled=true AND $p.cloudAgent.identity='executor' AND $p.cloudAgent.tenantId=$tenant`;
// A confirmed sub fence means the owner has explicitly re-enabled this subject (same rule
// as the existing dual-queue lifecycle). Pending, malformed and revoked fences deny.
const cloudFenceOk=`($f=NONE OR ($f.state='confirmed' AND $f.subject=$p.sub))`;
async function snapshot(db:Surreal,tenant:string,subject?:string,scopes?:readonly McpScenarioScope[],projects?:readonly string[],ids?:string[]):Promise<Snapshot>{
  // The database itself drops unrelated registrations, wake configuration, authorization
  // attributes, titles of private Paseo sessions and task bodies before returning this projection.
  type State={cloud:Input[];paseo:Input[];members:Member[];held:{sub:string;sessionId?:string}[];now:number};
  const raw=await db.query<unknown[]>(`BEGIN;
    LET $entries=((SELECT VALUE principals FROM ONLY $registry) ?? []).filter(|$p| ${enabledCloudFilter}
      AND ($subject=NONE OR $p.cloudAgent.coordinatorSub=NONE OR $p.cloudAgent.coordinatorSub=$subject)
      AND ($scopes=NONE OR array::len(array::intersect($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope],$scopes))>0));
    LET $cloud=$entries.map(|$p| {
      LET $g=SELECT subject,enabled,projects FROM ONLY type::record('company_meta','coordination:grant:'+$p.sub);
      LET $f=SELECT state,subject FROM ONLY type::record('company_meta','mcp_agent_revoke:sub:'+$p.sub);
      LET $pr=IF $projects=NONE {$g.projects ?? []} ELSE {array::intersect($g.projects ?? [],$projects)};
      RETURN IF $g.enabled=true AND $g.subject=$p.sub AND ${cloudFenceOk} AND array::len($pr)>0 {{
        sub:$p.sub, sessionId:'cloud:'+$p.cloudAgent.identityKey, title:$p.label, projects:$pr,
        scopes:IF $scopes=NONE {$p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope]} ELSE {array::intersect($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope],$scopes)}
      }} ELSE {NONE};
    }).filter(|$r| $r!=NONE);
    LET $subs=$cloud.map(|$r| $r.sub);
    RETURN {cloud:$cloud,
      held:(SELECT lease.sub AS sub,lease.executorSessionId AS sessionId FROM ${tasks} WHERE kind='dual_task' AND tenantId=$tenant AND state='claimed'
        AND lease.sub IN $subs AND lease.expiresAt>time::unix(time::now())),
      paseo:IF $include_paseo {(SELECT sessionId,executorSub,status,online,confirmedActive,observedAt,provider,model,reasoning,(ownerTitle ?? title) AS title,pendingCount,
        IF $projects=NONE {projects} ELSE {array::intersect(projects,$projects)} AS projects,
        IF $scopes=NONE {scopes} ELSE {array::intersect(scopes,$scopes)} AS scopes FROM ${paseoRange}
        WHERE kind='dual_paseo_roster' AND tenantId=$tenant AND enabled=true AND archived=false AND confirmedActive=true AND registrationRevision>=1 AND type::is_string(runnerId) AND type::is_string(observedAt)
          AND ($projects=NONE OR array::len(array::intersect(projects,$projects))>0)
          AND ($scopes=NONE OR array::len(array::intersect(scopes,$scopes))>0))} ELSE {[]},
      members:IF $ids!=NONE {(SELECT sessionId,coordinatorSub,coordinatorId FROM ${teamRange}
        WHERE kind='dual_team_member' AND tenantId=$tenant AND ($subject=NONE OR coordinatorSub=$subject) AND coordinatorId IN $ids)} ELSE {[]},
      now:time::unix(time::now())}; COMMIT;
    `,{tenant,subject,scopes,projects,ids,include_paseo:ids!==undefined,registry:MCP_PRINCIPALS_RECORD});
  const state=raw.find(v=>!!v&&typeof v==='object'&&'cloud' in v&&'members' in v) as State|undefined;
  if(!state||![state.cloud,state.paseo,state.members,state.held].every(Array.isArray)||!Number.isFinite(state.now))return invalidStore();
  const rows:Row[]=[],badIds=new Set<string>(),seen=new Set<string>();
  for(const [kind,arr] of [['cloud',state.cloud],['paseo',state.paseo]] as const){
    for(const r of arr){
      if(!legalSessionId(r.sessionId)||!r.sessionId.startsWith(kind+':'))continue;
      if(seen.has(r.sessionId)){badIds.add(r.sessionId);continue;}seen.add(r.sessionId);
      let ps=cleanList(r.projects,project),ss=cleanList(r.scopes,(x:unknown):x is McpScenarioScope=>typeof x==='string'&&isMcpScenarioScope(x));
      if(kind==='paseo'&&r.executorSub!==undefined&&r.executorSub!==null){
        const bound=state.cloud.filter(p=>p.sub===r.executorSub);
        if(bound.length!==1)continue;
        ps=shared(ps,cleanList(bound[0]!.projects,project));
        ss=ss.filter(x=>cleanList(bound[0]!.scopes,(v:unknown):v is McpScenarioScope=>typeof v==='string'&&isMcpScenarioScope(v)).includes(x));
      }
      if(!ps.length||!ss.length)continue;
      const isCloud=kind==='cloud',at=isoDateTimeOf(r.observedAt)||null;
      const elapsed=at?state.now*1000-Date.parse(at):Infinity;
      const live=r.online===true&&elapsed>=-2000&&elapsed<=freshFor;
      const active=state.held.some(h=>h.sessionId===r.sessionId||(!h.sessionId&&isCloud&&h.sub===r.sub));
      const status:Status=isCloud?(active?'busy':'ready'):
        live&&(r.status==='ready'||r.status==='busy'||r.status==='needs_attention')?(active&&r.status==='ready'?'busy':r.status):'offline';
      const fields:Record<string,string>={};for(const k of ['title','provider','model','reasoning']){
        const s=cleanText(r[k]);if(s)fields[k]=s;
      }
      // An enabled cloud account with no lease is eligible, not proof the client
      // is connected. Do not manufacture a provider, heartbeat or online timestamp.
      rows.push({kind,sessionId:r.sessionId,projects:ps,scopes:ss,status,
        online:isCloud?null:live&&status!=='offline',observedAt:isCloud?null:at,
        pendingCount:!isCloud&&Number.isSafeInteger(r.pendingCount)&&Number(r.pendingCount)>=0?Number(r.pendingCount):null,dispatchable:isCloud||typeof r.executorSub==='string',...fields});
    }
  }
  const filtered=rows.filter(r=>!badIds.has(r.sessionId)).sort((a,b)=>a.sessionId.localeCompare(b.sessionId));
  const states=await drainStates(db,tenant,filtered.map(r=>r.sessionId));
  return {rows:filtered.map(r=>({...r,...states.get(r.sessionId),dispatchable:r.dispatchable===true&&!states.get(r.sessionId)!.draining})),members:state.members};
}
export async function ownerCloudRoster(db:Surreal,tenant:string):Promise<object[]>{
  return (await snapshot(db,tenant)).rows;
}
function visible(s:DualSeat,data:Snapshot,inspect:boolean){
  if(s.state!=='active')return [];
  const owned=new Set(data.members.filter(m=>m.coordinatorId===s.coordinatorId&&m.coordinatorSub===s.coordinatorSub).map(m=>m.sessionId));
  return data.rows.filter(r=>(!inspect||owned.has(r.sessionId))&&r.scopes.includes(s.scope)&&shared(r.projects,s.projects).length)
    .map(r=>({...r,projects:shared(r.projects,s.projects),scopes:[s.scope],member:owned.has(r.sessionId)}));
}
type Summary={count:number;cloud:number;paseo:number};
export async function teamSummaries(db:Surreal,seats:DualSeat[]):Promise<Summary[]>{
  if(!seats.length)return [];
  const groups=new Map<string,DualSeat[]>();
  for(const s of seats){const k=JSON.stringify([s.tenantId,s.coordinatorSub]);groups.set(k,[...(groups.get(k)??[]),s]);}
  const out=new Map<DualSeat,Summary>();
  for(const a of groups.values()){
    const live=a.filter(s=>s.state==='active'&&s.coordinatorId!=='default');
    // No global principal/roster query for empty teams. Occupancy-only results never
    // leave the server; nonempty summaries re-authorize each member against today's grants.
    let data:Snapshot={rows:[],members:[]};
    if(live.length){
      const ids=live.map(s=>s.coordinatorId);
      const [v]=await db.query<[unknown[]]>(`SELECT VALUE sessionId FROM ${teamRange} WHERE kind='dual_team_member'
        AND tenantId=$tenant AND coordinatorSub=$who AND coordinatorId IN $ids LIMIT 1;`,{tenant:live[0]!.tenantId,who:live[0]!.coordinatorSub,ids});
      if(v?.length)data=await snapshot(db,live[0]!.tenantId,live[0]!.coordinatorSub,[...new Set(live.map(s=>s.scope))],[...new Set(live.flatMap(s=>s.projects))],ids);
    }
    for(const s of a){const rows=visible(s,data,true);const cloud=rows.filter(r=>r.kind==='cloud').length;out.set(s,{count:rows.length,cloud,paseo:rows.length-cloud});}
  }
  return seats.map(s=>out.get(s)!);
}
export async function readCoordinationTeam(db:Surreal,s:DualSeat,action:'discover'|'inspect'|'recommend',args:Record<string,unknown>={}){
  if(s.coordinatorId==='default')return bad();
  const data=await snapshot(db,s.tenantId,s.coordinatorSub,[s.scope],s.projects,[s.coordinatorId]);
  let rows=visible(s,data,action!=='discover');
  if(action==='recommend'&&args.sessionId!==undefined){
    if(!legalSessionId(args.sessionId))return bad();
    const row=rows.find(r=>r.sessionId===args.sessionId&&(args.project===undefined||r.projects.includes(String(args.project))));
    if(!row)return notAllowed();
    if(row.draining)return drainDenied();
    rows=[row];
  }
  return {action,coordinatorId:s.coordinatorId,...(action==='discover'?{availabilityNote:'dispatchable 表示登记授权允许入队，不证明客户端在线、订阅此项目或已收到通知。'}:{}),sessions:action==='recommend'?await recommendAffinity(db,s,rows.filter(r=>r.dispatchable===true),args):rows};
}
// Invoked from the existing guarded seat close/rebind transaction. An add/remove
// fences the seat row; rebind moves all members along with tasks, or nothing at all.
export const teamSeatTransitionSql=(rebind:boolean)=>`
  LET $members=(SELECT id,sessionId,executorSub,runnerId FROM ${teamRange} WHERE kind='dual_team_member' AND tenantId=$tenant
    AND coordinatorSub=$subject AND coordinatorId=$from);
  FOR $m IN $members {
    ${rebind?'UPDATE ONLY $m.id SET coordinatorId=$to,updatedAt=$at RETURN NONE;':`
      LET $session_id=$m.sessionId; LET $executor_sub=$m.executorSub; LET $runner_id=$m.runnerId;
      LET $paseo_id=IF string::starts_with($session_id,'paseo:') {string::slice($session_id,6)} ELSE {NONE};
      IF $executor_sub!=NONE {LET $eg=type::record('company_meta','coordination:grant:'+$executor_sub); IF record::exists($eg) {UPDATE ONLY $eg SET dualFence=(dualFence ?? 0)+1 RETURN NONE;};};
      ${teamNoActiveLeaseSql}
      DELETE ONLY $m.id RETURN NONE;`}
  };
`;
export async function changeCoordinationTeam(db:Surreal,s:DualSeat,op:'add'|'remove',sid:unknown,guardSql:string,vars:Input){
  if(s.coordinatorId==='default'||!legalSessionId(sid))return bad();
  const cloud=sid.startsWith('cloud:'),add=op==='add',rid=crypto.randomUUID();
  const target=cloud?`
    LET $matches=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$p| $p.cloudAgent.identityKey=$id_key AND $p.cloudAgent.tenantId=$tenant);
    IF array::len($matches)!=1 {THROW 'team denied'};
    LET $p=$matches[0]; LET $executor_sub=$p.sub; LET $runner_id=NONE;
    LET $eg=type::record('company_meta','coordination:grant:'+$p.sub);
    LET $g=SELECT subject,enabled,projects FROM ONLY $eg;
    LET $f=SELECT state,subject FROM ONLY type::record('company_meta','mcp_agent_revoke:sub:'+$p.sub);
    IF !($p.enabled=true AND $p.cloudAgent.identity='executor' AND $scope IN ($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope])
      AND ($p.cloudAgent.coordinatorSub=NONE OR $p.cloudAgent.coordinatorSub=$subject)
      AND $g.enabled=true AND $g.subject=$p.sub AND array::len(array::intersect($projects,$g.projects))>0 AND ${cloudFenceOk}) {THROW 'team denied'};
    UPDATE ONLY $eg SET dualFence=(dualFence ?? 0)+1 RETURN NONE;
  `:`
    LET $p=SELECT kind,enabled,archived,confirmedActive,tenantId,sessionId,runnerId,executorSub,projects,scopes,observedAt,registrationRevision FROM ONLY $native;
    IF $p.kind!='dual_paseo_roster' OR $p.tenantId!=$tenant OR $p.sessionId!=$session_id OR $p.enabled!=true
      OR $p.confirmedActive!=true OR $p.archived!=false OR type::is_string($p.runnerId)=false OR type::is_string($p.observedAt)=false OR ($p.registrationRevision ?? 0)<1 OR $scope NOT IN $p.scopes OR array::len(array::intersect($projects,$p.projects))=0 {THROW 'team denied'};
    LET $executor_sub=$p.executorSub; LET $runner_id=$p.runnerId;
    IF $executor_sub!=NONE {
      LET $sub_principals=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$q| $q.sub=$executor_sub AND $q.enabled=true AND $q.cloudAgent.identity='executor' AND $q.cloudAgent.tenantId=$tenant AND $scope IN ($q.cloudAgent.allowedScopes ?? [$q.cloudAgent.scope]) AND ($q.cloudAgent.coordinatorSub=NONE OR $q.cloudAgent.coordinatorSub=$subject));
      LET $eg=type::record('company_meta','coordination:grant:'+$executor_sub);
      LET $g=SELECT subject,enabled,projects FROM ONLY $eg;
      LET $f=SELECT state,subject FROM ONLY type::record('company_meta','mcp_agent_revoke:sub:'+$executor_sub);
      IF array::len($sub_principals)!=1 OR $g.enabled!=true OR $g.subject!=$executor_sub OR array::len(array::intersect(array::intersect($projects,$g.projects),$p.projects))=0 OR ($f!=NONE AND ($f.state!='confirmed' OR $f.subject!=$executor_sub)) {THROW 'team denied'};
      UPDATE ONLY $eg SET dualFence=(dualFence ?? 0)+1 RETURN NONE;
    };
    UPDATE ONLY $native SET teamFence=(teamFence ?? 0)+1 RETURN NONE;
  `;
  const sql=`BEGIN; ${guardSql}
    LET $ss=SELECT kind,state,tenantId,coordinatorSub,coordinatorId,scope,projects FROM ONLY $seat;
    IF $ss.kind!='dual_seat' OR $ss.state!='active' OR $ss.tenantId!=$tenant OR $ss.coordinatorSub!=$subject
      OR $ss.coordinatorId!=$seat_id OR $ss.scope!=$scope OR $ss.projects!=$projects {THROW 'team denied'};
    UPDATE ONLY $seat SET dualFence=(dualFence ?? 0)+1 RETURN NONE; ${target}
    LET $old=SELECT kind,sessionId,tenantId,coordinatorSub,coordinatorId FROM ONLY $member;
    IF $old!=NONE AND ($old.kind!='dual_team_member' OR $old.sessionId!=$session_id OR $old.tenantId!=$tenant OR $old.coordinatorSub!=$subject OR $old.coordinatorId!=$seat_id) {THROW 'team conflict'};
    ${add?`IF $old=NONE {
      CREATE ONLY $member CONTENT {kind:'dual_team_member',sessionId:$session_id,tenantId:$tenant,coordinatorSub:$subject,coordinatorId:$seat_id,
        executorSub:$executor_sub,runnerId:$runner_id,updatedAt:<string>time::now()};
    };`:`IF $old!=NONE { ${teamNoActiveLeaseSql} DELETE ONLY $member RETURN NONE; };`}
    IF ${add?'$old=NONE':'$old!=NONE'} {CREATE ONLY $audit CONTENT {kind:'dual_team_event',tenantId:$tenant,actorSub:$subject,coordinatorId:$seat_id,action:$op,sessionId:$session_id,at:<string>time::now()};};
    RETURN {sessionId:$session_id,member:$adding}; COMMIT;`;
  const bindings={...vars,session_id:sid,op,adding:add,seat_id:s.coordinatorId,
    member:ref('team',s.tenantId,sid),native:ref('paseo',s.tenantId,sid),id_key:sid.slice(6),paseo_id:cloud?undefined:sid.slice(6),audit:new RecordId('audit','dual_team:'+rid)};
  for(let n=0;;n++){
    try{
      const results=await db.query<unknown[]>(sql,bindings);
      const r=results.find(x=>x&&typeof x==='object'&&'member' in x&&'sessionId' in x);
      if(!r)invalidStore();
      return {sessionId:sid,member:add};
    }catch(e){
      if(e instanceof CompanyError)throw e;
      const msg=e instanceof Error?e.message:'';
      if(/team denied|seat forbidden/.test(msg))return notAllowed();
      if(msg.includes('team busy'))return busy();
      if(msg.includes('team conflict'))return clash();
      if(/(transaction|read or write).*conflict|transaction.*retry|already (exists|contains)/i.test(msg)){if(n<5)continue;return clash();}
      throw e;
    }
  }
}
