/** Owner register grants permission to observe ONE existing, opt-in Paseo UUID. It does not create,
 * start, list, import or wake sessions. Runner input can update observations only, never authority.
 * Reads and mutations below are scoped to trusted dispatch context, not a request-supplied tenant. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { drainReasons, drainRef, drainStates, type DrainReason } from './dual-session-drain.ts';
import { sessionHistory } from './dual-session-history.ts';
import { dailySafeProse } from './dual-display-text.ts';
import { teamNoActiveLeaseSql } from './dual-team-lease.ts';
import { isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { sha256Hex } from './sha256.ts';
import { MCP_PRINCIPALS_RECORD, MCP_PRINCIPAL_SUB } from './mcp-principals.ts';

type Input=Record<string,unknown>;
type Owner={kind:string;sub:string;tenantId:string};
export const PASEO_FRESH_MS=5*60_000;
export type PaseoRegistration={tenantId:string;sessionId:string;registrationRevision:number};
export type PaseoStatus='ready'|'busy'|'needs_attention'|'offline';
export type PaseoObservation={status:PaseoStatus;online:boolean;archived?:boolean;provider?:string;model?:string;reasoning?:string;title?:string;pendingCount?:number};
const PASEO=/^paseo:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLOUD=/^cloud:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RUNNER=/^[A-Za-z0-9_-]{1,100}$/;
const IDENT=/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,254}$/;
const PROJECT=/^[a-z][a-z0-9_-]{0,40}$/;
const statusSet=new Set(['ready','busy','needs_attention','offline']);
const valid=(x:unknown,re:RegExp):x is string=>typeof x==='string'&&re.test(x);
const obj=(x:unknown):x is Input=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const fail=(field:string):never=>{throw new CompanyError('invalid','名册参数无效：'+field);};
const conflict=():never=>{throw new CompanyError('conflict','名册状态已变化、在使用或登记冲突');};
const denied=():never=>{throw new CompanyError('forbidden','仅老板可管理本租户名册');};
const unavailable=():never=>{throw new CompanyError('unavailable','当前无法确认名册状态');};
const fields=(o:Input,keys:string[])=>{if(!obj(o)||Object.keys(o).some(x=>!keys.includes(x)))fail('字段');};
const digest=(x:unknown)=>sha256Hex(JSON.stringify(x));
export const paseoRosterRef=(tenant:string,id:string)=>new RecordId('company_meta','dual:paseo:'+digest([tenant,id]));
export const teamMemberRef=(tenant:string,id:string)=>new RecordId('company_meta','dual:team:'+digest([tenant,id]));
// One physical UUID cannot become two candidates, even if a second tenant/runner also registers it.
const physicalRef=(id:string)=>new RecordId('company_meta','dual:paseo-reservation:'+digest(id));
const event=()=>new RecordId('audit','dual_session_roster:'+crypto.randomUUID());
const range='company_meta:⟨dual:paseo:⟩..⟨dual:paseo;⟩';
const safeMeta=(v:unknown,title:boolean):string|undefined=>{
  if(typeof v!=='string')return undefined;
  // No paths, markup, URL, Base64-like blobs, provider auth strings, env assignments or encoded data.
  if(!(title?/^[\p{L}\p{N}][\p{L}\p{N}\p{Zs}_.()·—-]{0,79}$/u:/^[\p{L}\p{N}][\p{L}\p{N}_.@-]{0,63}$/u).test(v)||
    /(?:[A-Za-z0-9_-]{34,}|(?:api[ _.-]?key|passwd|password|secret|token|bearer|authorization)(?:$|[ _.:-]))/i.test(v))return undefined;
  try{return dailySafeProse(v,'名册元数据',80);}catch{return undefined;}
};
const stringSet=(v:unknown,pred:(s:string)=>boolean,max:number):string[]=>{
  if(!Array.isArray(v)||v.length<1||v.length>max||!v.every(s=>typeof s==='string'&&pred(s)))return fail('projects/scopes');
  return [...new Set(v as string[])].sort();
};
const regHead=(v:unknown):v is PaseoRegistration&Input=>obj(v)&&valid(v.tenantId,IDENT)&&valid(v.sessionId,PASEO)&&Number.isSafeInteger(v.registrationRevision)&&Number(v.registrationRevision)>0;
const ackObject=(results:unknown[])=>{
  const r=results.find(x=>obj(x)&&obj(x.rosterAck));return obj(r)&&obj(r.rosterAck)?r.rosterAck:unavailable();
};
async function write(db:Surreal,sql:string,vars:Input){
  for(let i=0;;i++)try{return ackObject(await db.query<unknown[]>(sql,vars));}
  catch(e){if(e instanceof CompanyError)throw e;const m=e instanceof Error?e.message:'';
    if(m.includes('roster bad executor'))throw new CompanyError('forbidden','执行者未在本租户登记，或其授权未覆盖该会话');
    if(m.includes('roster bad project'))return fail('项目未获准');if(m.includes('roster conflict')||m.includes('team busy'))return conflict();
    if(/already exists|already contains|transaction.*(?:conflict|retry)|(?:conflict|retry).*transaction|read or write conflict/i.test(m)){if(i<3)continue;return conflict();}
    return unavailable();
  }
}
/** Tested at the read boundary too: stale heartbeats never leave a session "ready". No private path,
 * arbitrary text, transcript, raw error, credentials or raw Paseo record reaches a caller. */
export function paseoRosterView(raw:unknown,now=Date.now()) {
  if(!obj(raw)||!regHead(raw)||raw.kind!=='dual_paseo_roster'||raw.enabled!==true||raw.confirmedActive!==true||raw.archived!==false||
     !valid(raw.runnerId,RUNNER)||!Array.isArray(raw.projects)||!raw.projects.length||raw.projects.some(x=>!valid(x,PROJECT))||
     !Array.isArray(raw.scopes)||!raw.scopes.length||raw.scopes.some(x=>typeof x!=='string'||!isMcpScenarioScope(x))||
     typeof raw.observedAt!=='string'||!Number.isFinite(Date.parse(raw.observedAt)))return undefined;
  const ms=Date.parse(raw.observedAt),fresh=ms<=now+5000&&ms>=now-PASEO_FRESH_MS;
  const online=raw.online===true&&fresh&&statusSet.has(String(raw.status))&&raw.status!=='offline';
  const provider=safeMeta(raw.provider,false),model=safeMeta(raw.model,false),reasoning=safeMeta(raw.reasoning,false);
  const title=safeMeta(raw.ownerTitle,true)??safeMeta(raw.title,true);
  return {sessionId:raw.sessionId,kind:'paseo' as const,projects:[...raw.projects] as string[],scopes:[...raw.scopes] as McpScenarioScope[],
    status:online?raw.status as PaseoStatus:'offline' as const,online,observedAt:raw.observedAt,
    ...(valid(raw.executorSub,MCP_PRINCIPAL_SUB)?{executorSub:raw.executorSub}:{}),...(title?{title}:{}),...(provider?{provider}:{}),...(model?{model}:{}),...(reasoning?{reasoning}:{}),
    ...(online&&Number.isSafeInteger(raw.pendingCount)&&Number(raw.pendingCount)>=0?{pendingCount:Math.min(Number(raw.pendingCount),10000)}:{})};
}
/** Only exact owner-registered keys of this runner. Not a call to Paseo list or a directory scan.
 * Returns only the three routing fields; no account/project metadata is sent to the inspector. */
export async function registeredPaseoSessions(db:Surreal,runnerId:string):Promise<PaseoRegistration[]>{
  if(!valid(runnerId,RUNNER))return [];
  const [rows]=await db.query<[unknown[]]>(`SELECT tenantId,sessionId,registrationRevision FROM ${range}
    WHERE kind='dual_paseo_roster' AND enabled=true AND runnerId=$runner AND archived!=true;`,{runner:runnerId});
  return (Array.isArray(rows)?rows:[]).filter(regHead).map(({tenantId,sessionId,registrationRevision})=>({tenantId,sessionId,registrationRevision}));
}
export async function observePaseoSession(db:Surreal,runnerId:string,reg:PaseoRegistration,o:PaseoObservation):Promise<void>{
  if(!valid(runnerId,RUNNER)||!regHead(reg)||!o||typeof o.online!=='boolean'||!statusSet.has(o.status))return;
  const archived=o.archived===true,confirmed=o.online===true&&o.archived===false&&o.status!=='offline';
  const ref=paseoRosterRef(reg.tenantId,reg.sessionId);
  const allowed=`kind='dual_paseo_roster' AND enabled=true AND runnerId=$runner AND tenantId=$tenant AND sessionId=$roster_sid
                AND registrationRevision=$revision AND archived!=true`;
  if(!confirmed){
    await db.query(`UPDATE $ref SET status='offline',online=false,observedAt=<string>time::now()
      ${archived?',archived=true,confirmedActive=false,provider=NONE,model=NONE,reasoning=NONE,title=NONE,pendingCount=NONE':''}
      WHERE ${allowed} RETURN NONE;`,{ref,runner:runnerId,tenant:reg.tenantId,roster_sid:reg.sessionId,revision:reg.registrationRevision});return;
  }
  // Explicit projection before serializing query variables. No untrusted object spread.
  const n=typeof o.pendingCount==='number'&&Number.isSafeInteger(o.pendingCount)&&o.pendingCount>=0?Math.min(o.pendingCount,10000):undefined;
  await db.query(`UPDATE $ref SET status=$status,online=true,confirmedActive=true,archived=false,observedAt=<string>time::now(),
    provider=$provider,model=$model,reasoning=$reasoning,title=$title,pendingCount=$pending WHERE ${allowed} RETURN NONE;`,
    {ref,runner:runnerId,tenant:reg.tenantId,roster_sid:reg.sessionId,revision:reg.registrationRevision,
      status:n!==undefined&&n>0?'needs_attention':o.status,provider:safeMeta(o.provider,false),model:safeMeta(o.model,false),
      reasoning:safeMeta(o.reasoning,false),title:safeMeta(o.title,true),pending:n});
}
async function register(db:Surreal,input:Input,owner:Owner){
  const enabled=input.enabled;
  if(typeof enabled!=='boolean'||!valid(input.sessionId,PASEO))return fail('enabled/sessionId');
  fields(input,enabled?['sessionId','runnerId','projects','scopes','enabled','title','expectedRevision','executorSub']:['sessionId','enabled','expectedRevision']);
  const id=input.sessionId,tenant=owner.tenantId,revision=input.expectedRevision;
  if(revision!==undefined&&(!Number.isSafeInteger(revision)||Number(revision)<0))return fail('expectedRevision');
  if(enabled&&!valid(input.runnerId,RUNNER))return fail('runnerId');
  if(input.executorSub!==undefined&&!valid(input.executorSub,MCP_PRINCIPAL_SUB))return fail('executorSub');
  const projects=enabled?stringSet(input.projects,s=>PROJECT.test(s),100):[];
  const scopes=enabled?stringSet(input.scopes,isMcpScenarioScope,3):[];
  const title=safeMeta(input.title,true);
  if(input.title!==undefined&&!title)return fail('title');
  const vars={record:paseoRosterRef(tenant,id),member:teamMemberRef(tenant,id),lock:physicalRef(id),audit:event(),actor:owner.sub,tenant,roster_sid:id,
    enabled,runner:input.runnerId,projects,scopes,owner_title:title,expected:revision,executor_input:input.executorSub,registry:MCP_PRINCIPALS_RECORD};
  const sql=`BEGIN;
    LET $old=SELECT * FROM ONLY $record;
    LET $lockRow=SELECT * FROM ONLY $lock;
    LET $holder=SELECT * FROM ONLY $member;
    LET $v=$old.registrationRevision ?? 0;
    IF ($old!=NONE AND ($old.kind!='dual_paseo_roster' OR $old.sessionId!=$roster_sid OR $old.tenantId!=$tenant))
      OR ($expected!=NONE AND $v!=$expected) OR ($lockRow!=NONE AND ($lockRow.kind!='dual_paseo_reservation' OR $lockRow.sessionId!=$roster_sid)) {THROW 'roster conflict'};
    IF $lockRow!=NONE AND $lockRow.tenantId!=$tenant {
      IF $enabled!=true OR $lockRow.rosterRecord=NONE OR $lockRow.teamRecord=NONE {THROW 'roster conflict'};
      LET $prior=SELECT kind,enabled,tenantId,sessionId FROM ONLY $lockRow.rosterRecord;
      IF $prior.kind!='dual_paseo_roster' OR $prior.enabled!=false OR $prior.tenantId!=$lockRow.tenantId
        OR $prior.sessionId!=$roster_sid OR record::exists($lockRow.teamRecord) {THROW 'roster conflict'};
    };
    LET $bound_sub=$executor_input ?? $old.executorSub;
    LET $changed=IF $enabled {$old.enabled!=true OR $old.archived=true OR $old.runnerId!=$runner OR $old.projects!=$projects OR $old.scopes!=$scopes OR $old.ownerTitle!=$owner_title OR $old.executorSub!=$bound_sub}
      ELSE {$old.enabled=true};
    IF $enabled {
      LET $permitted=SELECT VALUE record::id(id) FROM project
        WHERE record::id(id) IN $projects AND (tenantId=NONE OR tenantId=$tenant) AND (tenant_id=NONE OR tenant_id=$tenant);
      IF array::len(array::intersect($permitted,$projects))!=array::len($projects) {THROW 'roster bad project'};
      IF $lockRow=NONE AND $old.enabled=true {THROW 'roster conflict'};
      IF $bound_sub!=NONE {
        LET $matches=((SELECT VALUE principals FROM ONLY $registry) ?? []).filter(|$p| $p.sub=$bound_sub);
        LET $p=$matches[0];
        LET $grant=type::record('company_meta','coordination:grant:'+$bound_sub);
        LET $g=SELECT subject,enabled,projects FROM ONLY $grant;
        LET $f=SELECT state,subject FROM ONLY type::record('company_meta','mcp_agent_revoke:sub:'+$bound_sub);
        IF array::len($matches)!=1 OR $p.enabled!=true OR $p.cloudAgent.identity!='executor' OR $p.cloudAgent.tenantId!=$tenant
          OR $g.enabled!=true OR $g.subject!=$bound_sub OR array::len(array::intersect($g.projects ?? [],$projects))!=array::len($projects)
          OR array::len(array::intersect($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope],$scopes))!=array::len($scopes)
          OR ($f!=NONE AND ($f.state!='confirmed' OR $f.subject!=$bound_sub))
          OR ($holder!=NONE AND $p.cloudAgent.coordinatorSub!=NONE AND $holder.coordinatorSub!=$p.cloudAgent.coordinatorSub) {THROW 'roster bad executor'};
        IF $changed {UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1 RETURN NONE;};
      };
    };
    IF $changed {
      IF $enabled AND $holder!=NONE {THROW 'roster conflict'};
      IF $enabled {
        UPSERT ONLY $lock CONTENT {kind:'dual_paseo_reservation',tenantId:$tenant,sessionId:$roster_sid,rosterRecord:$record,teamRecord:$member};
        UPSERT ONLY $record CONTENT {kind:'dual_paseo_roster',tenantId:$tenant,sessionId:$roster_sid,runnerId:$runner,
          enabled:true,projects:$projects,scopes:$scopes,executorSub:$bound_sub,ownerTitle:$owner_title,confirmedActive:false,archived:false,
          status:'offline',online:false,registrationRevision:$v+1,updatedAt:<string>time::now()};
      } ELSE {
        IF $holder=NONE {DELETE ONLY $lock RETURN NONE;};
        UPDATE ONLY $record CONTENT {kind:'dual_paseo_roster',tenantId:$tenant,sessionId:$roster_sid,runnerId:$old.runnerId,executorSub:$old.executorSub,enabled:false,confirmedActive:false,
          registrationRevision:$v+1,updatedAt:<string>time::now()} RETURN NONE;
      };
      CREATE ONLY $audit CONTENT {kind:'dual_session_roster_event',action:'register',actor:$actor,tenantId:$tenant,sessionId:$roster_sid,
        enabled:$enabled,executorSub:IF $enabled {$bound_sub} ELSE {NONE},previousExecutorSub:$old.executorSub,revision:$v+1,at:<string>time::now()};
    } ELSE {
      IF $enabled!=true AND $old.enabled=false AND $holder=NONE AND $lockRow.tenantId=$tenant {DELETE ONLY $lock RETURN NONE;};
    };
    RETURN {rosterAck:{sessionId:$roster_sid,enabled:$enabled,executorSub:IF $enabled {$bound_sub} ELSE {NONE},registrationRevision:IF $changed {$v+1} ELSE {$v},changed:$changed}};
    COMMIT;`;
  return write(db,sql,vars);
}
async function forceRelease(db:Surreal,input:Input,owner:Owner){
  fields(input,['sessionId']);if(!valid(input.sessionId,PASEO)&&!valid(input.sessionId,CLOUD))return fail('sessionId');
  const id=input.sessionId,tenant=owner.tenantId;
  return write(db,`BEGIN; LET $old=SELECT * FROM ONLY $member;
    IF $old!=NONE {
      IF $old.kind!='dual_team_member' OR $old.tenantId!=$tenant OR $old.sessionId!=$roster_sid {THROW 'roster conflict'};
      IF $old.executorSub!=NONE {
        LET $grant=type::record('company_meta','coordination:grant:'+$old.executorSub);
        IF record::exists($grant){ UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1 RETURN NONE; };
      };
      LET $roster=IF $paseo_id!=NONE {SELECT * FROM ONLY $record} ELSE {NONE};
      LET $executor_sub=$old.executorSub;
      LET $runner_id=$roster.runnerId;
      IF ($paseo_id!=NONE AND ($runner_id=NONE OR $roster.tenantId!=$tenant OR $roster.sessionId!=$roster_sid))
        OR ($paseo_id=NONE AND (type::is_string($executor_sub)=false OR $executor_sub='')) { THROW 'roster conflict' };
      ${teamNoActiveLeaseSql}
      DELETE ONLY $member RETURN NONE;
      IF $paseo_id!=NONE AND $roster.enabled=false {
        LET $guard=SELECT * FROM ONLY $lock;
        IF $guard.tenantId=$tenant AND $guard.sessionId=$roster_sid {DELETE ONLY $lock RETURN NONE;};
      };
      CREATE ONLY $audit CONTENT {kind:'dual_session_roster_event',action:'force_release',actor:$actor,tenantId:$tenant,sessionId:$roster_sid,at:<string>time::now()};
    }; RETURN {rosterAck:{sessionId:$roster_sid,released:$old!=NONE}};COMMIT;`,
    {member:teamMemberRef(tenant,id),record:paseoRosterRef(tenant,id),lock:physicalRef(id),
      roster_sid:id,session_id:id,paseo_id:id.startsWith('paseo:')?id.slice(6):undefined,tenant,actor:owner.sub,audit:event()});
}
async function setDraining(db:Surreal,input:Input,owner:Owner){
  fields(input,['sessionId','draining','drainReason']);
  const {sessionId:id,draining,drainReason}=input;
  if(!valid(id,PASEO)&&!valid(id,CLOUD))return fail('sessionId');
  if(typeof draining!=='boolean')return fail('draining');
  if(drainReason!==undefined&&(!draining||!drainReasons.includes(drainReason as DrainReason)))return fail('drainReason');
  const tenant=owner.tenantId,cloud=id.startsWith('cloud:');
  return write(db,`BEGIN;
    ${cloud?`LET $matches=((SELECT VALUE principals FROM ONLY $registry) ?? []).filter(|$p| $p.cloudAgent.tenantId=$tenant AND $p.cloudAgent.identityKey=$identity_key);
      LET $p=$matches[0];
      IF array::len($matches)!=1 OR $p.enabled!=true OR $p.cloudAgent.identity!='executor' {THROW 'roster bad executor'};
      LET $g=SELECT subject,enabled,projects FROM ONLY type::record('company_meta','coordination:grant:'+$p.sub);
      LET $f=SELECT subject,state FROM ONLY type::record('company_meta','mcp_agent_revoke:sub:'+$p.sub);
      IF $g.subject!=$p.sub OR $g.enabled!=true OR array::len($g.projects ?? [])=0 OR ($f!=NONE AND ($f.state!='confirmed' OR $f.subject!=$p.sub)) {THROW 'roster bad executor'};`:
    `LET $r=SELECT kind,tenantId,sessionId,enabled,confirmedActive,archived FROM ONLY $native;
      IF $r.kind!='dual_paseo_roster' OR $r.tenantId!=$tenant OR $r.sessionId!=$roster_sid OR $r.enabled!=true OR $r.confirmedActive!=true OR $r.archived!=false {THROW 'roster bad executor'};`}
    LET $old=SELECT * FROM ONLY $record;
    IF $old!=NONE AND ($old.kind!='dual_session_drain' OR $old.tenantId!=$tenant OR $old.sessionId!=$roster_sid) {THROW 'roster conflict'};
    LET $changed=($old.draining ?? false)!=$draining OR $old.drainReason!=$reason;
    LET $at=<string>time::now();
    IF $changed {
      UPSERT ONLY $record SET kind='dual_session_drain',tenantId=$tenant,sessionId=$roster_sid,draining=$draining,drainReason=$reason,drainUpdatedAt=$at,drainUpdatedBy=$actor RETURN NONE;
      CREATE ONLY $audit CONTENT {kind:'dual_session_roster_event',action:'set_draining',tenantId:$tenant,sessionId:$roster_sid,actor:$actor,
        previousDraining:($old.draining ?? false),previousDrainReason:$old.drainReason,draining:$draining,drainReason:$reason,at:$at} RETURN NONE;
    };
    RETURN {rosterAck:{sessionId:$roster_sid,changed:$changed,draining:$draining,drainReason:($reason ?? NULL),
      drainUpdatedAt:(IF $changed {$at} ELSE {$old.drainUpdatedAt} ?? NULL),drainUpdatedBy:(IF $changed {$actor} ELSE {$old.drainUpdatedBy} ?? NULL)}}; COMMIT;`,
    {actor:owner.sub,tenant,registry:MCP_PRINCIPALS_RECORD,identity_key:id.slice(6),native:paseoRosterRef(tenant,id),record:drainRef(tenant,id),
      roster_sid:id,draining,reason:draining?(drainReason??'manual'):undefined,audit:event()});
}
type CloudList=(db:Surreal,tenant:string)=>Promise<object[]>;
export async function ownerSessionRoster(db:Surreal,command:string,input:Input,owner:Owner,cloud:CloudList):Promise<object>{
  if(owner?.kind!=='owner'||!valid(owner.tenantId,IDENT)||!valid(owner.sub,IDENT))return denied();
  switch(command){
    case 'mcp.session_roster.set_draining':return setDraining(db,input,owner);
    case 'mcp.session_roster.register':return register(db,input,owner);
    case 'mcp.session_roster.force_release':return forceRelease(db,input,owner);
    case 'mcp.session_roster.history':{
      fields(input,['sessionId','project','eventAction','eventKey','limit','cursor']);
      return sessionHistory(db,{tenantId:owner.tenantId},input.sessionId,input);
    }
    case 'mcp.session_roster.list':{
      fields(input,[]);
      const [rows]=await db.query<[unknown[]]>(`SELECT kind,tenantId,sessionId,runnerId,registrationRevision,confirmedActive,archived,enabled,projects,scopes,executorSub,
        status,online,observedAt,ownerTitle,title,provider,model,reasoning,pendingCount FROM ${range}
        WHERE kind='dual_paseo_roster' AND tenantId=$tenant AND enabled=true AND archived!=true
          AND (executorSub=NONE OR executorSub IN ((SELECT VALUE principals FROM ONLY $reg) ?? [])
            .filter(|$p| $p.enabled=true AND $p.cloudAgent.tenantId=$tenant AND $p.cloudAgent.identity='executor').map(|$p| $p.sub))
        ORDER BY sessionId;`,{tenant:owner.tenantId,reg:MCP_PRINCIPALS_RECORD});
      const paseo=rows.map(r=>paseoRosterView(r)).filter(s=>s!==undefined);
      const states=await drainStates(db,owner.tenantId,paseo.map(r=>r.sessionId));
      return {sessions:[...await cloud(db,owner.tenantId),...paseo.map(r=>({...r,...states.get(r.sessionId)}))]};
    }
    default:return fail('command');
  }
}
