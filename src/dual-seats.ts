/** A seat is a durable routing key, not a lease or an authorization grant.
 * The gateway supplies the authenticated actor; caller arguments never supply a subject, tenant or authority.
 * Business writers fence on the SAME seat row as close/rebind. An executor's in-flight lease is not a seat.
 */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import { readCoordinationTeam, changeCoordinationTeam, teamSeatTransitionSql, teamSummaries } from './dual-team.ts';
import { sessionHistory } from './dual-session-history.ts';
import { dailySafeProse } from './dual-display-text.ts';
import { seatPlaybook } from './dual-playbook.ts';
import type { DualActor } from './dual-queue.ts';
import { MCP_PRINCIPALS_RECORD, parseMcpPrincipalRow } from './mcp-principals.ts';
import { cloudAgentScopes, isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { sha256Hex } from './sha256.ts';

type Input = Record<string, unknown>;
export type SeatPrincipal = DualActor & { seatScopes?: readonly McpScenarioScope[]; tenantId?:string };
type Owner = { actor: string; tenantId: string };
type RequestActor = { kind:'coordinator'; p:SeatPrincipal } | { kind:'owner'; owner:Owner; sub:string };
type ClientKind = 'antigravity'|'claude_code'|'codex'|'other';
export type DualSeat = {
  kind:'dual_seat'; tenantId:string; coordinatorSub:string; coordinatorId:string;
  scope:McpScenarioScope; projects:string[]; state:'active'|'closed'; revision:number;
  clientKind?:ClientKind; label?:string; createdAt?:string; updatedAt?:string;
};
type Authority = {
  sub:string; tenantId:string; scopes:McpScenarioScope[]; projects:string[]; defaultScope:McpScenarioScope;
  registeredScopes:McpScenarioScope[]; actor:string; sid?:string; tokenExp?:number; asOwner:boolean;
};
const invalid=(field:string):never=>{ throw new CompanyError('invalid',field+' 无效'); };
const denied=():never=>{ throw new CompanyError('forbidden','不在当前协调席位授权范围'); };
const conflict=():never=>{ throw new CompanyError('conflict','席位、未结任务、版本或请求键冲突，请回查'); };
const hash=(value:unknown)=>sha256Hex(JSON.stringify(value));
const scopeOf=(value:unknown):McpScenarioScope=>typeof value==='string'&&isMcpScenarioScope(value)?value:invalid('scope');
const safeString=(v:string):boolean=>{
  if(/[\x00-\x1f\x7f]/.test(v))return false;
  try{dailySafeProse(v,'席位字段',256);return true;}catch{return false;}
};
const key=(v:unknown,field:string):string=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v)&&safeString(v)?v:invalid(field);
/** Client-supplied opaque ID: UUID, ULID, thread_*, session_*, rollout-*, etc. Not a credential. */
export const dualCoordinatorId=(v:unknown):string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(v)&&safeString(v)?v:invalid('coordinatorId');
const newId=(v:unknown):string=>{const id=dualCoordinatorId(v);return id==='default'?invalid('default 仅为历史兼容视图，coordinatorId'):id;};
const client=(v:unknown):ClientKind|undefined=>v===undefined?undefined:
  (v==='antigravity'||v==='claude_code'||v==='codex'||v==='other')?v:invalid('clientKind');
const labelOf=(v:unknown):string|undefined=>v===undefined?undefined:
  typeof v==='string'&&v.trim().length>0&&v.length<=80&&safeString(v)?v.trim():invalid('label');
const projectsOf=(v:unknown):string[]=>{
  if(!Array.isArray(v)||v.length<1||v.length>100)return invalid('projects');
  const p=v.map(x=>key(x,'project')).sort(); if(new Set(p).size!==p.length)return invalid('projects 重复'); return p;
};
const revisionOf=(v:unknown):number|undefined=>v===undefined?undefined:
  typeof v==='number'&&Number.isSafeInteger(v)&&v>=1?v:invalid('expectedRevision');
const only=(args:Input,fields:string[])=>{if(Object.keys(args).some(k=>!fields.includes(k)))invalid('参数');};
const subset=(a:readonly string[],b:readonly string[])=>a.every(v=>b.includes(v));
const fence=(type:'sub'|'session',id:string)=>new RecordId('company_meta','mcp_agent_revoke:'+type+':'+id);

// Prefix partitioning avoids a global company_meta scan for seat discovery. Opaque client IDs never form SurrealQL.
const prefixOf=(tenant:string,sub?:string)=>'dual:seat:'+hash(tenant)+':'+(sub===undefined?'':hash([tenant,sub])+':');
const seatKey=(tenant:string,sub:string,id:string)=>prefixOf(tenant,sub)+hash([tenant,sub,id]);
export const dualSeatRecord=(tenantId:string,sub:string,id:string)=>new RecordId('company_meta',seatKey(tenantId,sub,id));
const taskRange=new RecordIdRange('company_meta',new BoundIncluded('dual:task:'),new BoundExcluded('dual:task;'));
const partition=(prefix:string,last?:string)=>new RecordIdRange('company_meta',last?new BoundExcluded(last):new BoundIncluded(prefix),new BoundExcluded(prefix.slice(0,-1)+';'));
function meta(v:unknown):DualSeat {
  if(!v||typeof v!=='object')return denied();
  const r=v as DualSeat;
  if(r.kind!=='dual_seat'||typeof r.tenantId!=='string'||typeof r.coordinatorSub!=='string'||!r.coordinatorId||r.coordinatorId==='default'||
    dualCoordinatorId(r.coordinatorId)!==r.coordinatorId||(r.state!=='closed'&&r.state!=='active')||!Number.isSafeInteger(r.revision)||r.revision<1||
    !isMcpScenarioScope(r.scope)||!Array.isArray(r.projects)||!r.projects.length||r.projects.length>100||
    r.projects.some(x=>typeof x!=='string')||new Set(r.projects).size!==r.projects.length)return denied();
  // Explicit projection. Never return an internal RecordId, fence, grant, login URL or new field by accident.
  return {kind:'dual_seat',tenantId:r.tenantId,coordinatorSub:r.coordinatorSub,coordinatorId:r.coordinatorId,
    scope:r.scope,projects:[...r.projects],revision:r.revision,state:r.state,
    ...(r.clientKind?{clientKind:client(r.clientKind)}:{}),...(r.label?{label:labelOf(r.label)}:{}),
    ...(typeof r.createdAt==='string'?{createdAt:r.createdAt}:{}),...(typeof r.updatedAt==='string'?{updatedAt:r.updatedAt}:{})};
}
function ownerCheck(owner:Owner){
  if(!owner||typeof owner.tenantId!=='string'||!owner.tenantId||typeof owner.actor!=='string'||!owner.actor||owner.actor.length>256||!safeString(owner.actor))denied();
}
async function authority(db:Surreal,request:RequestActor):Promise<Authority>{
  const p=request.kind==='coordinator'?request.p:undefined;
  if(request.kind==='owner')ownerCheck(request.owner);
  if(p&&(p.identity!=='coordinator'||!Array.isArray(p.projects)||!p.projects.every(x=>typeof x==='string')))return denied();
  const sub=key(request.kind==='owner'?request.sub:request.p.sub,'sub'),sid=p?key(p.sessionId,'session'):undefined;
  // One read snapshot, with only this coordinator's enrollment crossing the DB boundary. Other principals'
  // runner channels/URLs and unrelated grant fields must not be fetched merely to identify the caller.
  type Snapshot={found:unknown[];grant?:{subject?:string;enabled?:boolean;projects?:unknown[]};sf?:{state?:string;subject?:string};revoked:boolean;now:number};
  const [state]=await db.query<[Snapshot]>(`RETURN {
    found:((SELECT VALUE principals FROM ONLY $directory) ?? []).filter(|$p| $p.sub=$sub),
    grant:(SELECT subject,enabled,projects FROM ONLY $grant),
    sf:(SELECT subject,state FROM ONLY $sub_fence),
    revoked:IF $sid_fence!=NONE {record::exists($sid_fence)} ELSE {false}, now:time::unix(time::now())
  };`,{directory:MCP_PRINCIPALS_RECORD,grant:coordinationRecord('grant',sub),sub,sub_fence:fence('sub',sub),sid_fence:sid?fence('session',sid):undefined});
  if(!state||!Array.isArray(state.found))return denied();
  const {found,grant:g,sf}=state,row=parseMcpPrincipalRow(found[0]),a=row?.cloudAgent;
  if(found.length!==1||!row?.enabled||a?.identity!=='coordinator'||!a.tenantId||
    (p?.tenantId!==undefined&&p.tenantId!==a.tenantId)||(request.kind==='owner'&&request.owner.tenantId!==a.tenantId)||g?.enabled!==true||g.subject!==sub||!Array.isArray(g.projects)||
    !g.projects.every((x):x is string=>typeof x==='string')||(sf&&(sf.state!=='confirmed'||sf.subject!==sub))||state.revoked)return denied();
  if(p?.tokenExp!==undefined&&(!Number.isFinite(p.tokenExp)||!Number.isFinite(state.now)||p.tokenExp<=state.now))return denied();
  const {defaultScope,allowedScopes}=cloudAgentScopes(a);
  // The caller may have a narrower token or an alias path. Missing proof means ONLY the verified selected scene.
  const scopes=p?allowedScopes.filter(scope=>(p.seatScopes??[p.scope]).includes(scope)):allowedScopes;
  if(!scopes.length)return denied();
  return {sub,tenantId:a.tenantId,defaultScope,registeredScopes:allowedScopes,scopes,
    projects:[...new Set(g.projects as string[])].filter(x=>!p||p.projects.includes(x)).sort(),
    asOwner:request.kind==='owner',actor:request.kind==='owner'?request.owner.actor:sub,sid,tokenExp:p?.tokenExp};
}
function allowed(a:Authority,seat:DualSeat,active:boolean){
  if(seat.tenantId!==a.tenantId||seat.coordinatorSub!==a.sub||!a.scopes.includes(seat.scope)||!subset(seat.projects,a.projects)||
     (active&&seat.state!=='active'))denied();
}
async function resolve(db:Surreal,a:Authority,id:string,active:boolean):Promise<DualSeat>{
  if(id==='default'){
    if(!a.scopes.includes(a.defaultScope))return denied();
    return {kind:'dual_seat',tenantId:a.tenantId,coordinatorSub:a.sub,coordinatorId:'default',scope:a.defaultScope,
      projects:[...a.projects],state:'active',revision:0};
  }
  const seat=meta(await db.select<DualSeat>(dualSeatRecord(a.tenantId,a.sub,id)));
  if(seat.coordinatorId!==id)return denied();
  allowed(a,seat,active);return seat;
}
export async function resolveDualSeat(db:Surreal,principal:SeatPrincipal,args:Input) {
  return resolve(db,await authority(db,{kind:'coordinator',p:principal}),dualCoordinatorId(args.coordinatorId),true);
}

const guardSql=`
  LET $reg=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$p| $p.sub=$subject);
  LET $ca=$reg[0].cloudAgent;
  LET $g=SELECT * FROM ONLY $grant;
  LET $sf=SELECT * FROM ONLY $sub_fence;
  IF array::len($reg)!=1 OR $reg[0].enabled!=true OR $ca.identity!='coordinator' OR $ca.tenantId!=$tenant
     OR $ca.scope!=$default_scope OR ($ca.defaultScope ?? $ca.scope)!=$default_scope
     OR ($ca.allowedScopes ?? [$ca.scope])!=$registered_scopes OR $scope NOT IN $registered_scopes
     OR $g.enabled!=true OR $g.subject!=$subject OR array::len(array::intersect($projects,$g.projects))!=array::len($projects)
     OR ($sf!=NONE AND ($sf.state!='confirmed' OR $sf.subject!=$subject))
     OR ($sid_fence!=NONE AND (SELECT * FROM ONLY $sid_fence)!=NONE) OR ($expiry!=NONE AND $expiry<=time::unix(time::now())) {THROW 'seat forbidden'};
  UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1 RETURN NONE;
`;
// Read/validate the receipt INSIDE the same transaction as the mutation, after current authorization.
const priorSql=`LET $prior=SELECT * FROM ONLY $receipt;
  IF $prior!=NONE AND $prior.digest!=$digest {THROW 'seat conflict'};
  IF $prior=NONE {`;
type Ack={coordinatorId:string;fromCoordinatorId?:string;revision:number;state:'active'|'closed';movedTasks?:number};
const ackEnd=`CREATE ONLY $receipt CONTENT {kind:'dual_seat_receipt',digest:$digest,ack:$ack};
  }; RETURN (SELECT VALUE ack FROM ONLY $receipt); COMMIT;`;
function writeVars(a:Authority,scope:McpScenarioScope,projects:string[],rk:string,op:string,params:unknown){
  if(!a.scopes.includes(scope)||!subset(projects,a.projects))return denied();
  const rid=hash([a.tenantId,a.sub,a.asOwner?'owner':'coordinator',a.actor,rk]);
  return {tenant:a.tenantId,subject:a.sub,actor:a.actor,as_owner:a.asOwner,scope,projects,default_scope:a.defaultScope,
    registered_scopes:a.registeredScopes,grant:coordinationRecord('grant',a.sub),registration:MCP_PRINCIPALS_RECORD,
    sub_fence:fence('sub',a.sub),sid_fence:a.sid?fence('session',a.sid):undefined,expiry:a.tokenExp,
    receipt:new RecordId('company_meta','dual:seat-req:'+rid),audit:new RecordId('audit','dual_seat:'+rid),digest:hash([op,params])};
}
async function commit(db:Surreal,sql:string,vars:Input):Promise<Ack>{
  for(let i=0;;i++){
    try{
      const result=await db.query<unknown[]>(sql,vars);
      const ack=result.find(x=>x&&typeof x==='object'&&!Array.isArray(x)&&'coordinatorId' in x&&'revision' in x) as Ack|undefined;
      if(!ack)throw new CompanyError('unavailable','席位事务未返回可核对的回执');return ack;
    }catch(e){
      if(e instanceof CompanyError)throw e;
      const message=e instanceof Error?e.message:'';
      if(message.includes('seat forbidden'))return denied();
      if(message.includes('team busy'))throw new CompanyError('conflict','团队会话仍有有效租约，不能关闭席位');
      if(message.includes('seat conflict'))return conflict();
      // One of two identical concurrent calls may lose a physical storage race. Retry the entire guarded
      // statement: it will return the winner's receipt, or an actual incompatible logical state.
      if(/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict|already exists|already contains/i.test(message)){
        if(i<4)continue;return conflict();
      }
      throw e;
    }
  }
}
async function open(db:Surreal,a:Authority,input:Input):Promise<Ack>{
  only(input,['action','coordinatorId','scope','projects','clientKind','label','requestKey']);
  const scope=scopeOf(input.scope),projects=projectsOf(input.projects),rk=key(input.requestKey,'requestKey'),
    kind=client(input.clientKind),label=labelOf(input.label);
  const id=input.coordinatorId===undefined?'seat-'+hash([a.tenantId,a.sub,rk]).slice(0,40):newId(input.coordinatorId);
  const vars=writeVars(a,scope,projects,rk,'open',[input.coordinatorId??null,scope,projects,kind??null,label??null]);
  const row={kind:'dual_seat',tenantId:a.tenantId,coordinatorSub:a.sub,coordinatorId:id,scope,projects,
    ...(kind?{clientKind:kind}:{}),...(label?{label}:{}),state:'active',revision:1};
  const sql=`BEGIN; ${guardSql}
    LET $old=SELECT * FROM ONLY $record;
    IF $old!=NONE AND ($old.kind!='dual_seat' OR $old.tenantId!=$tenant OR $old.coordinatorSub!=$subject OR $old.coordinatorId!=$seat_id
      OR $old.state!='active' OR $old.scope!=$scope OR $old.projects!=$projects OR $old.clientKind!=$row.clientKind OR $old.label!=$row.label) {THROW 'seat conflict'};
    ${priorSql}
    IF $old=NONE {
      CREATE ONLY $record CONTENT object::extend($row,{createdAt:<string>time::now(),updatedAt:<string>time::now()});
      CREATE ONLY $audit CONTENT {kind:'dual_seat_event',action:'open',tenantId:$tenant,coordinatorSub:$subject,coordinatorId:$seat_id,
        scope:$scope,projects:$projects,revision:1,actor:$actor,asOwner:$as_owner,at:<string>time::now()};
    };
    LET $ack={coordinatorId:$seat_id,revision:($old.revision ?? 1),state:'active'};
    ${ackEnd}`;
  return commit(db,sql,{...vars,record:dualSeatRecord(a.tenantId,a.sub,id),row,seat_id:id});
}

async function mutate(db:Surreal,a:Authority,input:Input):Promise<Ack>{
  const rebind=input.action==='rebind';
  only(input,rebind?['action','fromCoordinatorId','coordinatorId','expectedRevision','requestKey','clientKind','label']:
    ['action','coordinatorId','expectedRevision','requestKey']);
  const from=newId(rebind?input.fromCoordinatorId:input.coordinatorId),to=rebind?newId(input.coordinatorId):from;
  if(rebind&&from===to)return invalid('新旧 coordinatorId 相同');
  const rk=key(input.requestKey,'requestKey'),rev=revisionOf(input.expectedRevision),source=await resolve(db,a,from,false);
  const kind=client(input.clientKind),label=labelOf(input.label);
  const vars=writeVars(a,source.scope,source.projects,rk,rebind?'rebind':'close',[from,to,rev??null,kind??null,label??null]);
  // Rebind is never a merge. Destination must be unused and all open tasks must still match the source binding.
  // ClientKind belongs to the destination conversation (unknown when omitted), not the source.
  // State, assignment, progress and executor lease are never replaced. Bumping task.version rejects stale full-row writers.
  const sql=`BEGIN; ${guardSql} ${priorSql}
    LET $old=SELECT * FROM ONLY $source;
    IF $old.kind!='dual_seat' OR $old.tenantId!=$tenant OR $old.coordinatorSub!=$subject OR $old.coordinatorId!=$from
      OR $old.scope!=$scope OR $old.projects!=$projects {THROW 'seat forbidden'};
    IF $old.state!='active' OR ($revision!=NONE AND $old.revision!=$revision) {THROW 'seat conflict'};
    LET $at=<string>time::now();
    ${rebind?`
    IF (SELECT * FROM ONLY $dest)!=NONE {THROW 'seat conflict'};
    LET $tasks=SELECT id,taskId,version,scope,project,state,lane FROM $taskRange WHERE kind='dual_task'
      AND tenantId=$tenant AND coordinatorSub=$subject AND coordinatorId=$from AND state!='done';
    FOR $t IN $tasks {
      IF $t.scope!=$scope OR $t.project NOT IN $projects {THROW 'seat forbidden'};
      LET $v=$t.version+1;
      UPDATE ONLY $t.id SET coordinatorId=$to,clientKind=$dest_row.clientKind,version=$v,updatedAt=time::now() RETURN NONE;
      LET $seq=<string>$v;
      LET $eventKey=$t.taskId+':'+string::slice('0000000000',0,math::max([0,10-string::len($seq)]))+$seq;
      CREATE ONLY type::record('audit','dual:'+$eventKey) CONTENT {kind:'dual_event',eventKey:$eventKey,taskId:$t.taskId,version:$v,
        project:$t.project,scope:$scope,tenantId:$tenant,coordinatorSub:$subject,coordinatorId:$to,clientKind:$dest_row.clientKind,state:$t.state,lane:$t.lane,
        action:'seat_rebind',actor:$actor,fromCoordinatorId:$from,at:$at};
    };
    CREATE ONLY $dest CONTENT object::extend($dest_row,{createdAt:$at,updatedAt:$at});
    LET $ack={coordinatorId:$to,fromCoordinatorId:$from,revision:1,state:'active',movedTasks:array::len($tasks)};
    `:`
    IF array::len((SELECT VALUE taskId FROM $taskRange WHERE kind='dual_task' AND tenantId=$tenant AND coordinatorSub=$subject
      AND coordinatorId=$from AND state!='done' LIMIT 1))!=0 {THROW 'seat conflict'};
    LET $ack={coordinatorId:$from,revision:$old.revision+1,state:'closed'};
    `}
    ${teamSeatTransitionSql(rebind)}
    UPDATE ONLY $source SET revision=$old.revision+1,state='closed',updatedAt=$at RETURN NONE;
    CREATE ONLY $audit CONTENT object::extend($ack,{kind:'dual_seat_event',action:$action,tenantId:$tenant,coordinatorSub:$subject,
      actor:$actor,asOwner:$as_owner,scope:$scope,projects:$projects,sourceRevision:$old.revision+1,at:$at});
    ${ackEnd}`;
  return commit(db,sql,{...vars,source:dualSeatRecord(a.tenantId,a.sub,from),dest:dualSeatRecord(a.tenantId,a.sub,to),
    from,to,revision:rev,action:input.action,taskRange,dest_row:{kind:'dual_seat',tenantId:a.tenantId,coordinatorSub:a.sub,coordinatorId:to,
      scope:source.scope,projects:source.projects,state:'active',revision:1,clientKind:kind,label:label??source.label}});
}

async function list(db:Surreal,tenant:string,input:Input,a?:Authority,sub=a?.sub):Promise<{seats:(DualSeat&{openTaskCount:number})[];nextCursor?:string}>{
  only(input,['action','includeClosed','limit','cursor']);
  const limit=input.limit??25,closed=input.includeClosed??false;
  if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>100)return invalid('limit 范围 1..100');
  if(typeof closed!=='boolean')return invalid('includeClosed');
  const prefix=prefixOf(tenant,sub),filter=hash([tenant,sub??null,closed,a?[[...a.scopes].sort(),a.projects]:null]).slice(0,24);
  // The cursor is not an authority. Even a constructed cursor can only seek inside this exact tenant/subject prefix.
  const cursor=input.cursor;
  let last:string|undefined;
  if(cursor!==undefined){
    if(typeof cursor!=='string'||cursor.length>180)return invalid('cursor');
    const [fingerprint,suffix,...extra]=cursor.split('.');
    if(extra.length||fingerprint!==filter||!suffix||!(sub?/^[0-9a-f]{64}$/:/^[0-9a-f]{64}:[0-9a-f]{64}$/).test(suffix))return invalid('cursor');
    last=prefix+suffix;
  }
  type Bucket={coordinatorId:string;coordinatorSub:string;project:string;scope:McpScenarioScope;n:number};
  const raw=await db.query<unknown[]>(`BEGIN;
    LET $rows=(SELECT kind,coordinatorId,coordinatorSub,tenantId,scope,projects,clientKind,label,state,revision,createdAt,updatedAt,id
      FROM $range WHERE kind='dual_seat' AND tenantId=$tenant AND ($subject=NONE OR coordinatorSub=$subject)
      AND ($closed OR state='active')
      ${a?'AND scope IN $scopes AND array::len(array::intersect(projects,$granted))=array::len(projects)':''}
      ORDER BY id LIMIT $n);
    LET $ids=$rows.map(|$r| $r.coordinatorId);
    LET $subs=$rows.map(|$r| $r.coordinatorSub);
    LET $counts=IF array::len($ids)>0 {(SELECT coordinatorId,coordinatorSub,project,scope,count() AS n FROM $tasks
      WHERE kind='dual_task' AND tenantId=$tenant AND coordinatorSub IN $subs AND coordinatorId IN $ids AND state!='done'
        ${a?'AND scope IN $scopes AND project IN $granted':''}
      GROUP BY coordinatorId,coordinatorSub,project,scope)} ELSE {[]};
    RETURN {rows:$rows,counts:$counts}; COMMIT;`,
    {range:partition(prefix,last),tasks:taskRange,tenant,subject:sub,closed,scopes:a?.scopes,granted:a?.projects,n:limit+1});
  const result=raw.find(x=>x&&typeof x==='object'&&!Array.isArray(x)&&'rows' in x) as {rows:unknown[];counts:Bucket[]}|undefined;
  if(!result||!Array.isArray(result.rows)||!Array.isArray(result.counts))throw new CompanyError('unavailable','席位列表查询结果无效');
  const seats=result.rows.slice(0,limit).map(r=>{
    const s=meta(r);
    if(s.tenantId!==tenant||(sub!==undefined&&s.coordinatorSub!==sub))return denied();
    if(a)allowed(a,s,false);
    const buckets=result.counts.filter(b=>b.coordinatorId===s.coordinatorId&&b.coordinatorSub===s.coordinatorSub&&b.scope===s.scope&&s.projects.includes(b.project));
    return {...s,openTaskCount:buckets.reduce((n,b)=>n+b.n,0)};
  });
  const end=seats.at(-1);
  return {seats,...(end&&result.rows.length>limit?{nextCursor:filter+'.'+seatKey(tenant,end.coordinatorSub,end.coordinatorId).slice(prefix.length)}:{})};
}
async function withPlaybook(db:Surreal,req:RequestActor,seat:DualSeat,active:boolean){
  const playbook=await seatPlaybook(db,{tenantId:seat.tenantId,scope:seat.scope,projects:seat.projects});
  const [teamSummary]=await teamSummaries(db,[seat]);
  const fresh=await resolve(db,await authority(db,req),seat.coordinatorId,active);
  if(fresh.tenantId!==seat.tenantId||fresh.scope!==seat.scope||!subset(seat.projects,fresh.projects))return denied();
  return {coordinatorId:fresh.coordinatorId,seat:{...fresh,teamSummary},teamSummary,effectivePermissions:{scope:fresh.scope,projects:fresh.state==='active'?fresh.projects:[]},...playbook};
}
/** Coordinator-only. Never pass a service/owner session here to simulate another principal. */
export async function coordinationSeat(db:Surreal,principal:SeatPrincipal,input:Input):Promise<Input>{
  const req:RequestActor={kind:'coordinator',p:principal},a=await authority(db,req);
  if(input.action==='open'){
    const ack=await open(db,a,input);
    return withPlaybook(db,req,await resolve(db,a,ack.coordinatorId,true),true);
  }
  if(input.action==='get'){
    only(input,['action','coordinatorId']);
    return withPlaybook(db,req,await resolve(db,a,dualCoordinatorId(input.coordinatorId),false),false);
  }
  if(input.action==='list'){
    const result=await list(db,a.tenantId,input,a);
    const teams=await teamSummaries(db,result.seats);
    // The subject could have been deauthorized or a project removed while the page was counted.
    const fresh=await authority(db,req);
    if(fresh.tenantId!==a.tenantId)return denied();
    for(const seat of result.seats)allowed(fresh,seat,false);
    return {...result,seats:result.seats.map((s,i)=>({...s,teamSummary:teams[i]}))};
  }
  if(input.action==='close'||input.action==='rebind'){
    const ack=await mutate(db,a,input);
    // A receipt never conveys access to a revoked project.
    const current=await authority(db,req);
    if(current.tenantId!==a.tenantId)return denied();
    await resolve(db,current,ack.coordinatorId,false);return {...ack};
  }
  return invalid('action');
}
// Uses the same trusted issuer, live grant/session fences, seat identity and scenario
// ceiling as the pre-existing coordination_seat path; caller cannot supply any of them.
export async function coordinationTeam(db:Surreal,p:SeatPrincipal,input:Input):Promise<Input>{
  const req:RequestActor={kind:'coordinator',p},a=await authority(db,req);
  const op=input.action,id=newId(input.coordinatorId);
  const s=await resolve(db,a,id,true);
  if(op==='discover'||op==='inspect'||op==='recommend'||op==='history'){
    only(input,op==='history'?['action','coordinatorId','executorSessionId','project','eventAction','eventKey','limit','cursor']:
      op==='recommend'?['action','coordinatorId','project','modules','taskType','message','sessionId']:['action','coordinatorId']);
    // A seat grants project/scene access, not ownership of another seat; company outgoing
    // instructions are shared across seats in that authorized slice, never with executors.
    const result=op==='history'?await sessionHistory(db,s,input.executorSessionId,input):await readCoordinationTeam(db,s,op,input);
    const current=await resolve(db,await authority(db,req),id,true);
    if(current.scope!==s.scope||!subset(s.projects,current.projects))return denied();
    return result;
  }
  if(op!=='add'&&op!=='remove')return invalid('action');
  only(input,['action','coordinatorId','sessionId']);
  // Set membership is intrinsically idempotent. The transaction writes an event only on a state change.
  const vars=writeVars(a,s.scope,s.projects,'team-'+id,op,[input.sessionId]);
  return changeCoordinationTeam(db,s,op,input.sessionId,guardSql,{...vars,seat:dualSeatRecord(a.tenantId,a.sub,id)});
}
/** Only the verified owner command dispatcher calls this, with the configured tenant (not request data). */
export async function ownerDualSeat(db:Surreal,owner:Owner,input:Input):Promise<Input>{
  ownerCheck(owner);
  const {coordinatorSub,...args}=input;
  if(args.action==='list')return list(db,owner.tenantId,args,undefined,coordinatorSub===undefined?undefined:key(coordinatorSub,'coordinatorSub'));
  if(args.action!=='close'&&args.action!=='rebind')return invalid('action');
  const req:RequestActor={kind:'owner',owner,sub:key(coordinatorSub,'coordinatorSub')};
  const ack=await mutate(db,await authority(db,req),args);return {...ack};
}
/** Route new owner instructions to a nonlegacy seat in the same authenticated tenant. Never choose a
 * random conversation. For callers without a client ID a dedicated, deterministically named inbox
 * makes concurrent / repeated handoffs discoverable via list(). The old default view remains read/act-on-history only. */
export async function ownerResolveTaskSeat(db:Surreal,owner:Owner,input:Input):Promise<DualSeat>{
  ownerCheck(owner);
  const req:RequestActor={kind:'owner',owner,sub:key(input.coordinatorSub,'coordinatorSub')},a=await authority(db,req);
  const project=key(input.project,'project'),scope=input.scope===undefined?undefined:scopeOf(input.scope);
  if(!a.projects.includes(project)||(scope!==undefined&&!a.scopes.includes(scope)))return denied();
  if(input.coordinatorId!==undefined){
    const seat=await resolve(db,a,newId(input.coordinatorId),true);
    if((scope!==undefined&&seat.scope!==scope)||!seat.projects.includes(project))return denied();return seat;
  }
  const scene=scope??a.defaultScope,base=hash([a.tenantId,a.sub,scene,project]),keyPart=key(input.requestKey,'requestKey');
  // If an older inbox was explicitly retired, open a fresh one for this owner request, never resurrect it.
  const original='owner-inbox-'+base.slice(0,30);
  const old=await db.select<DualSeat>(dualSeatRecord(a.tenantId,a.sub,original));
  const id=old?.state==='closed'?original+'-'+hash(keyPart).slice(0,20):original;
  const ack=await open(db,a,{action:'open',coordinatorId:id,scope:scene,projects:[project],
    requestKey:'inbox-'+hash([scene,project,id,keyPart]),clientKind:'other',label:'老板派工收件席'});
  return resolve(db,await authority(db,req),ack.coordinatorId,true);
}
