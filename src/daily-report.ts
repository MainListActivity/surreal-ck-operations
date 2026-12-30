/** Manual coordinator daily report journal. No timer, generated prose, employee task
 * data, or delegated coordinator rights. Facts read the dual-task/event key ranges only. */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { z } from 'zod';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import type { DualActor } from './dual-queue.ts';
import { dualDisplayText } from './dual-display-text.ts';
import { MCP_PRINCIPALS_RECORD, mcpPrincipalsOf } from './mcp-principals.ts';
import { cloudAgentScopes, type McpScenarioScope } from './mcp-scopes.ts';
import { sha256Hex } from './sha256.ts';
import { progressFactsOf } from './dual-progress.ts';

type Input = Record<string,unknown>;
const keys = ['created','dispatched','claimed','blocked','awaiting_reply','done','reworked','lease_expired','stale_queued'] as const;
type FactKey = typeof keys[number];
type Stats = Partial<Record<FactKey,number>>;
const actionMap:Record<string,FactKey>={owner_open:'created',coordinator_open:'created',dispatch:'dispatched',
  claim:'claimed',block:'blocked',report:'awaiting_reply',accept:'done',rework:'reworked',lease_expired:'lease_expired'};
const token = /^[A-Za-z0-9_.:-]{1,128}$/;
const reportKey = /^[a-f0-9]{64}$/;
const range=(table:string,prefix:string)=>new RecordIdRange(table,new BoundIncluded(prefix+':'),new BoundExcluded(prefix+';'));
const taskRange=range('company_meta','dual:task');
const eventRange=range('audit','dual');
const journalRange=range('company_meta','dual:daily');
const taskRef=(id:string)=>new RecordId('company_meta','dual:task:'+id);
const headRef=(id:string)=>new RecordId('company_meta','dual:daily:'+id);
const revRef=(id:string,v:number)=>new RecordId('audit','dual-daily:'+id+':'+String(v).padStart(10,'0'));
const fence=(kind:'sub'|'session',value:string)=>new RecordId('company_meta','mcp_agent_revoke:'+kind+':'+value);
const fail=(field:string):never=>{throw new CompanyError('invalid',field+' 无效');};
const denied=():never=>{throw new CompanyError('forbidden','日报只允许本授权场景和项目内的协调者操作');};
const conflict=():never=>{throw new CompanyError('conflict','日报版本或请求键已变化，请先回查');};
const unavailable=():never=>{throw new CompanyError('unavailable','无法安全确认日报事实或提交结果');};
const exact=(args:Input,fields:readonly string[])=>{if(Object.keys(args).some(k=>!fields.includes(k)))fail('参数');};
const optKey=(v:unknown,field:string)=>v===undefined?undefined:requiredKey(v,field);
function requiredKey(v:unknown,field:string):string {if(typeof v!=='string'||!token.test(v))return fail(field);return v;}
function optionalText(v:unknown,field:string,limit:number) {
  if(v===undefined)return undefined;
  if(typeof v!=='string'||!v.trim()||v.length>limit||/[\x00-\x1f\x7f]/.test(v)||dualDisplayText(v)!==v)return fail(field);
  return v.trim();
}
function prose(v:unknown,field:string,limit:number):string {
  // Raw HTML stays inert Markdown text in the shared safe renderer. Reject credentials
  // BEFORE persistence even inside code fences, relative URLs, or an encoded query.
  if(typeof v!=='string'||!v.trim()||v.length>limit||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v))return fail(field);
  let check=v;
  for(let depth=0;depth<3;depth++){
    if(dualDisplayText(check)!==check||/(?:\/api\/agent-login\b|[?&](?:code|access_token|id_token|refresh_token|client_secret|token|ticket|x-amz-[\w-]+)=)/i.test(check))return fail(field);
    const decoded=check.replace(/%([a-f0-9]{2})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16))).replace(/&(?:amp|#38|#x26);/gi,'&');
    if(decoded===check)break;check=decoded;
  }
  return v;
}
const day=(s:unknown):string=>{
  if(typeof s!=='string'||!/^\d{4}-\d\d-\d\d$/.test(s)||Number(s.slice(0,4))<1900||Number(s.slice(0,4))>9998)return fail('date');
  const t=Date.parse(s+'T00:00:00Z');
  if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,10)!==s)return fail('date');return s;
};
function windowOf(date:string,timezone:unknown){
  if(timezone!==undefined&&(typeof timezone!=='string'||timezone.length>100))return fail('timezone');
  const zone=timezone??'Asia/Shanghai';if(typeof zone!=='string'||!zone||/^[+-]/.test(zone))return fail('timezone');let fmt:Intl.DateTimeFormat;
  try {fmt=new Intl.DateTimeFormat('en-CA',{timeZone:zone as string,year:'numeric',month:'2-digit',day:'2-digit',calendar:'gregory',numberingSystem:'latn'});}
  catch{return fail('timezone');}
  const dateAt=(t:number)=>{const p=fmt.formatToParts(t);return ['year','month','day'].map(k=>p.find(x=>x.type===k)?.value).join('-');};
  // Locate the first instant of a local calendar date rather than assuming 24 h.
  // DST transitions and non-integral offsets are supported; nonexistent days fail closed.
  const first=(d:string)=>{
    const t=Date.parse(d+'T00:00:00Z');let l=t-48*3600000,h=t+48*3600000;
    while(l<h){const m=Math.floor((l+h)/2);if(dateAt(m)<d)l=m+1;else h=m;}
    return l;
  };
  const start=first(date);if(dateAt(start)!==date)return fail('date');
  const next=new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10), end=first(next);
  return {timezone:fmt.resolvedOptions().timeZone,start:new Date(start).toISOString(),end:new Date(end).toISOString()};
}
const statsShape=Object.fromEntries(keys.map(k=>[k,z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()])) as Record<FactKey,z.ZodOptional<z.ZodNumber>>;
export const dailyReportInput = z.object({
  action:z.enum(['collect','publish','list','get']), date:z.string().optional(),timezone:z.string().max(100).optional(),
  project:z.string().max(128).optional(),title:z.string().max(200).optional(),reportMarkdown:z.string().max(60000).optional(),
  taskIds:z.array(z.string().max(128)).max(100).optional(),stats:z.object(statsShape).strict().optional(),
  requestKey:z.string().max(128).optional(),expectedVersion:z.number().int().nonnegative().optional(),
  dateFrom:z.string().optional(),dateTo:z.string().optional(),keyword:z.string().max(200).optional(),
  reportId:z.string().optional(),version:z.number().int().positive().optional(),after:z.string().max(320).optional(),
  limit:z.number().int().min(1).max(50).optional(),
}).strict();

interface Authority {sub:string;sid:string;scope:McpScenarioScope;tenantId:string;projects:string[]}
async function authority(db:Surreal,actor:DualActor):Promise<Authority>{
  if(actor.identity!=='coordinator'||!token.test(actor.sub)||!token.test(actor.sessionId))return denied();
  const [ps,g,sf,ss]=await Promise.all([mcpPrincipalsOf(db),db.select<Input>(coordinationRecord('grant',actor.sub)),
    db.select<Input>(fence('sub',actor.sub)),db.select(fence('session',actor.sessionId))]);
  const p=ps.find(x=>x.sub===actor.sub),a=p?.cloudAgent;
  if(!p?.enabled||a?.identity!=='coordinator'||!g||g.enabled!==true||g.subject!==actor.sub||!Array.isArray(g.projects)||
    !g.projects.every(x=>typeof x==='string')||ss||(sf&&(sf.subject!==actor.sub||sf.state!=='confirmed')))return denied();
  try{if(!cloudAgentScopes(a).allowedScopes.includes(actor.scope))return denied();}catch{return denied();}
  const projects=[...new Set((g.projects as string[]).filter(x=>actor.projects.includes(x)))].sort();
  if(!projects.length)return denied();
  return {sub:actor.sub,sid:actor.sessionId,scope:actor.scope,tenantId:a.tenantId,projects};
}
const authVars=(a:Authority)=>({sub:a.sub,sid:a.sid,scope:a.scope,tenant:a.tenantId,projects:a.projects,
  registration:MCP_PRINCIPALS_RECORD,grant:coordinationRecord('grant',a.sub),subFence:fence('sub',a.sub),sidFence:fence('session',a.sid)});
const authPredicate="coordinatorSub=$sub AND tenantId=$tenant AND scope=$scope";
const reportPredicate="kind='dual_daily_report' AND "+authPredicate+" AND array::len(array::intersect(projects,$projects))=array::len(projects)";
const taskPredicate="kind='dual_task' AND "+authPredicate+" AND project IN $projects";
const eventPredicate="kind='dual_event' AND "+authPredicate+" AND project IN $projects";
const ownedProjects=(a:Authority,wanted:string[])=>wanted.every(x=>a.projects.includes(x));

interface TaskSnapshot {taskId:string;title:string;state:string;version:number;project:string;scope:string;tenantId:string;coordinatorSub:string;
  executorSub?:string;reportId?:string;lease?:{id:string;sub:string;sid:string;expiresAt:number};stateEnteredAt?:unknown;updatedAt?:unknown}
function taskProject(a:Authority,project:string|undefined){
  if(project&&!a.projects.includes(project))return denied();
  return project?[project]:a.projects;
}
function findResult<T>(results:unknown[],field:string):T{
  const found=results.find(r=>r&&typeof r==='object'&&!Array.isArray(r)&&field in r);
  if(!found)return unavailable();return found as T;
}
const taskProjection='taskId,title,state,version,project,scope,tenantId,coordinatorSub,(lease.sub ?? target ?? lastExecutor) AS executorSub,reportId,lease,stateEnteredAt,updatedAt';
const safe=(s:unknown)=>typeof s==='string'?dualDisplayText(s):undefined;
const shortSub=(s:string)=>s.length>12?s.slice(0,8)+'…'+s.slice(-4):s.slice(0,Math.max(1,Math.floor(s.length/2)))+'…';
async function collect(db:Surreal,a:Authority,input:Input){
  exact(input,['action','date','timezone','project']);
  const date=day(input.date),window=windowOf(date,input.timezone),projects=taskProject(a,optKey(input.project,'project'));
  // DB group/count only. One bounded list of tasks with dated events plus a bounded
  // list of current unfinished carryovers; metadata states are CURRENT, not reconstructed.
  const queuedEntered="(stateEnteredAt ?? (SELECT VALUE <datetime>at FROM $events WHERE kind='dual_event' AND taskId=$parent.taskId AND action IN $queuedActions ORDER BY version DESC LIMIT 1)[0])";
  const sql=`BEGIN;
    RETURN {
      actions:(SELECT action,count() AS n FROM $events WHERE ${eventPredicate} AND at >= $start AND at < $end AND action IN $actions GROUP BY action),
      touched:(SELECT taskId,count() AS n FROM $events WHERE ${eventPredicate} AND at >= $start AND at < $end GROUP BY taskId ORDER BY taskId LIMIT 51),
      active:(SELECT ${taskProjection} FROM $tasks WHERE ${taskPredicate} AND state!='done' ORDER BY updatedAt DESC,taskId LIMIT 51),
      states:(SELECT state,count() AS n FROM $tasks WHERE ${taskPredicate} GROUP BY state),
      stale:(SELECT count() AS n FROM $tasks WHERE ${taskPredicate} AND state='queued' AND ${queuedEntered} != NONE AND ${queuedEntered} <= time::now()-2h GROUP ALL),
      staleUnknown:(SELECT count() AS n FROM $tasks WHERE ${taskPredicate} AND state='queued' AND ${queuedEntered}=NONE GROUP ALL)
    };
    COMMIT;`;
  const args={...authVars(a),projects,events:eventRange,tasks:taskRange,start:window.start,end:window.end,actions:Object.keys(actionMap),queuedActions:['dispatch','supplement','rework','next','lease_expired','lease_revoked']};
  const res=findResult<{actions:{action:string;n:number}[];touched:{taskId:string}[];active:TaskSnapshot[];states:{state:string;n:number}[];stale:{n:number}[];staleUnknown:{n:number}[]}>(await db.query<unknown[]>(sql,args),'actions');
  const refs=res.touched.slice(0,50).map(row=>taskRef(row.taskId));
  const [touched]=refs.length?await db.query<[TaskSnapshot[]]>(`SELECT ${taskProjection} FROM $refs WHERE ${taskPredicate};`,{...args,refs}):[[]];
  const ordered=new Map<string,TaskSnapshot>();for(const task of touched)ordered.set(task.taskId,task);
  for(const task of res.active)ordered.set(task.taskId,task);
  const selected=[...ordered.values()].slice(0,50);
  const latest=selected.map(r=>new RecordId('audit','dual:'+r.taskId+':'+String(r.version).padStart(10,'0')));
  const result=selected.length?await db.query<unknown[]>(`
    SELECT taskId,action,at FROM $latest WHERE ${eventPredicate};
    RETURN ((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$p| $p.sub IN $subjects AND $p.cloudAgent.tenantId=$tenant).map(|$p| {sub:$p.sub,label:$p.label,identityKey:$p.cloudAgent.identityKey});
    ${selected.map((_,i)=>`SELECT count() AS n FROM $history${i} WHERE ${eventPredicate} AND action='block' AND at >= $start AND at < $end GROUP ALL;`).join('\n')}
  `,
    {...args,latest,subjects:[...new Set(selected.flatMap(r=>r.executorSub?[r.executorSub]:[]))],
    ...Object.fromEntries(selected.map((r,i)=>['history'+i,range('audit','dual:'+r.taskId)]))}):[[],[]];
  const events=new Map((result[0] as {taskId:string;action:string;at?:string}[]).map(r=>[r.taskId,r]));
  const profiles=new Map((result[1] as {sub:string;label?:string;identityKey?:string}[]).map(r=>[r.sub,r]));
  const progress=await progressFactsOf(db,selected as Parameters<typeof progressFactsOf>[1]);
  const stats=Object.fromEntries(keys.map(k=>[k,0])) as Record<FactKey,number>;
  for(const e of res.actions){const name=actionMap[e.action];if(name)stats[name]+=Number(e.n);}
  stats.stale_queued=Number(res.stale[0]?.n??0);
  const stateCounts=Object.fromEntries(res.states.map(s=>[s.state,Number(s.n)]));
  const tasks=selected.map((row,i)=>{
    const ev=events.get(row.taskId),person=row.executorSub?profiles.get(row.executorSub):undefined,heartbeat=progress.get(row.taskId);
    return {taskId:row.taskId,project:row.project,title:safe(row.title),state:row.state,version:row.version,
      ...(row.executorSub?{executor:{sub:shortSub(row.executorSub),label:safe(person?.label),identityKey:safe(person?.identityKey)}}:{}),
      latestAction:ev?.action,latestAt:ev?.at,blockCount:Number((result[i+2] as {n:number}[]|undefined)?.[0]?.n??0),
      reportId:row.reportId,queuedSeconds:heartbeat?.queuedSeconds,lastHeartbeatAt:heartbeat?.lastHeartbeatAt,progressNote:safe(heartbeat?.progressNote)};
  });
  return {date,...window,asOf:new Date().toISOString(),stats,stateCounts,staleQueuedUnknown:Number(res.staleUnknown[0]?.n??0),tasks,truncated:res.touched.length>50||res.active.length>50||ordered.size>50,
    semantics:{actionCounts:'本地日期时间窗内真实事件，按动作计数（report 对应 awaiting_reply、accept 对应 done）',
      currentStates:'任务摘要及状态为查询时真实快照（含当前未结案承接任务），不是历史日末快照',
      staleQueued:'当前 queued 且真实最近进入状态时间（旧任务回查进入队列事件）超过两小时；无法确定进入时间的单列 staleQueuedUnknown',blockCount:'该时间窗内阻塞事件数'}};
}

interface Daily {
  kind:'dual_daily_report';reportId:string;date:string;coordinatorSub:string;tenantId:string;scope:McpScenarioScope;
  project?:string;projects:string[];version:number;title:string;reportMarkdown:string;taskIds:string[];stats:Stats;
  statsSource?:'coordinator';createdAt:string;updatedAt:string;
}
const headOwned=(a:Authority,row:Daily)=>row.coordinatorSub===a.sub&&row.tenantId===a.tenantId&&row.scope===a.scope&&
  Array.isArray(row.projects)&&ownedProjects(a,row.projects);
const writeGate=`
  LET $g=SELECT * FROM ONLY $grant;
  LET $sf=SELECT * FROM ONLY $subFence;
  LET $who=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$p| $p.sub=$sub AND $p.enabled=true AND
    $p.cloudAgent.identity='coordinator' AND $p.cloudAgent.tenantId=$tenant AND $scope IN ($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope]));
  IF array::len($who)!=1 OR $g.enabled!=true OR $g.subject!=$sub OR array::len(array::intersect($wanted,$g.projects ?? []))!=array::len($wanted)
     OR (SELECT * FROM ONLY $sidFence)!=NONE OR ($sf!=NONE AND ($sf.subject!=$sub OR $sf.state!='confirmed')) {THROW 'daily forbidden'};
  UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1;
`;
function inputStats(raw:unknown):Stats {
  if(raw===undefined)return {};
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return fail('stats');
  const out:Stats={};
  for(const k of keys){
    if(!Object.hasOwn(raw,k))continue;
    const value=(raw as Input)[k];if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)return fail('stats');
    out[k]=value;
  }
  if(Object.keys(raw).some(k=>!keys.includes(k as FactKey)))return fail('stats');
  return out;
}
async function publish(db:Surreal,a:Authority,input:Input){
  exact(input,['action','date','title','reportMarkdown','project','taskIds','stats','requestKey','expectedVersion']);
  const date=day(input.date),project=optKey(input.project,'project'),wanted=taskProject(a,project),rk=requiredKey(input.requestKey,'requestKey');
  const title=prose(input.title,'title',200),reportMarkdown=prose(input.reportMarkdown,'reportMarkdown',60000),stats=inputStats(input.stats);
  if(input.taskIds!==undefined&&(!Array.isArray(input.taskIds)||input.taskIds.length>100))return fail('taskIds');
  const taskIds=[...new Set((input.taskIds as unknown[]|undefined??[]).map(x=>requiredKey(x,'taskIds')))].sort();
  const expected=input.expectedVersion??0;if(typeof expected!=='number'||!Number.isSafeInteger(expected)||expected<0||expected>=9999999999)return fail('expectedVersion');
  const id=sha256Hex(JSON.stringify([date,a.sub,project??null]));
  const signature=sha256Hex(JSON.stringify([id,expected,title,reportMarkdown,taskIds,stats,project??null]));
  const receipt=new RecordId('company_meta','dual:daily:req:'+sha256Hex(JSON.stringify([a.tenantId,a.sub,a.scope,rk])));
  const current=headRef(id),version=expected+1,at=new Date().toISOString();
  const row={kind:'dual_daily_report',reportId:id,date,coordinatorSub:a.sub,tenantId:a.tenantId,scope:a.scope,project,projects:wanted,
    version,title,reportMarkdown,taskIds,stats,...(Object.keys(stats).length?{statsSource:'coordinator'}:{}),updatedAt:at};
  const ack={reportId:id,date,project,version,updatedAt:at};
  const sql=`BEGIN;
    ${writeGate}
    LET $old=SELECT * FROM ONLY $current;
    IF $old!=NONE AND ($old.kind!='dual_daily_report' OR $old.coordinatorSub!=$sub OR $old.tenantId!=$tenant OR $old.scope!=$scope
      OR array::len(array::intersect($old.projects,$projects))!=array::len($old.projects)) {THROW 'daily forbidden'};
    LET $t=SELECT taskId FROM $taskRefs WHERE ${taskPredicate} AND project IN $wanted;
    IF array::len($t)!=array::len($taskIds) {THROW 'daily forbidden'};
    LET $prior=SELECT * FROM ONLY $receipt;
    IF $prior!=NONE {
      IF $prior.digest!=$signature OR $old=NONE {THROW 'daily conflict'};
      IF array::len(array::intersect($prior.projects,$projects))!=array::len($prior.projects) {THROW 'daily forbidden'};
    } ELSE {
      IF ($old.version ?? 0)!=$expected {THROW 'daily conflict'};
      LET $next=object::extend($row,{createdAt:$old.createdAt ?? $at});
      IF $old=NONE { CREATE ONLY $current CONTENT $next; } ELSE { UPDATE ONLY $current CONTENT $next; };
      CREATE ONLY $journal CONTENT object::extend($next,{kind:'dual_daily_revision'});
      CREATE ONLY $receipt CONTENT {kind:'dual_daily_receipt',digest:$signature,result:$ack,projects:$wanted};
    };
    RETURN $prior.result ?? $ack;
    COMMIT;`;
  const vars={...authVars(a),wanted,current,receipt,journal:revRef(id,version),row,expected,signature,taskIds,taskRefs:taskIds.map(taskRef),ack,at};
  for(let attempt=0;attempt<2;attempt++){
    try{return findResult<typeof ack>(await db.query<unknown[]>(sql,vars),'reportId');}
    catch(e){
      const m=e instanceof Error?e.message:'';
      if(m.includes('daily forbidden'))return denied();
      if(m.includes('daily conflict'))return conflict();
      if(/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict|already exists/i.test(m)){
        if(!attempt)continue;return conflict();
      }
      if(e instanceof CompanyError)throw e;
      throw e;
    }
  }
  return conflict();
}
const pageSize=(v:unknown)=>{
  const n=v??20;if(typeof n!=='number'||!Number.isInteger(n)||n<1||n>50)return fail('limit');return n;
};
const encode=(raw:string)=>btoa(raw).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
function decode(v:unknown):string[]{
  if(typeof v!=='string'||v.length>320||! /^[A-Za-z0-9_-]+$/.test(v))return fail('after');
  try{const raw=atob(v.replaceAll('-','+').replaceAll('_','/'));if(encode(raw)!==v)return fail('after');return raw.split('|');}
  catch{return fail('after');}
}
type ListRow=Omit<Daily,'reportMarkdown'|'taskIds'>&{taskCount:number};
const listProjection='reportId,date,coordinatorSub,tenantId,scope,project,projects,version,title,stats,statsSource,createdAt,updatedAt,array::len(taskIds) AS taskCount';
type Name={sub:string;label?:string;identityKey?:string};
async function namesOf(db:Surreal,rows:readonly {coordinatorSub:string}[]){
  const [p]=await db.query<[Name[]]>(`RETURN ((SELECT VALUE principals FROM ONLY $ref) ?? []).filter(|$p| $p.sub IN $subjects)
      .map(|$p| {sub:$p.sub,label:$p.label,identityKey:$p.cloudAgent.identityKey});`,
      {ref:MCP_PRINCIPALS_RECORD,subjects:[...new Set(rows.map(x=>x.coordinatorSub))]});
  return new Map((p??[]).map(x=>[x.sub,x]));
}
function rowView(row:ListRow,person?:Name){
  return {reportId:row.reportId,date:row.date,coordinatorSub:row.coordinatorSub,coordinatorLabel:safe(person?.label),coordinatorIdentityKey:safe(person?.identityKey),
    project:row.project,version:row.version,title:safe(row.title),stats:inputStats(row.stats),statsSource:row.statsSource,
    updatedAt:row.updatedAt,taskCount:row.taskCount};
}
async function list(db:Surreal,input:Input,a?:Authority){
  exact(input,['action','date','dateFrom','dateTo','project','coordinatorSub','keyword','after','limit']);
  const limit=pageSize(input.limit),dateFrom=input.date!==undefined?day(input.date):input.dateFrom!==undefined?day(input.dateFrom):undefined,
    dateTo=input.date!==undefined?day(input.date):input.dateTo!==undefined?day(input.dateTo):undefined,
    project=optKey(input.project,'project'),coordinator=optionalText(input.coordinatorSub,'coordinatorSub',128),
    keyword=optionalText(input.keyword,'keyword',200)?.toLowerCase();
  if(a&&coordinator!==undefined)return denied();
  if(dateFrom&&dateTo&&dateFrom>dateTo)return fail('date range');
  if(project&&a&&!a.projects.includes(project))return denied();
  const sig=sha256Hex(JSON.stringify([a?.sub??'',a?.tenantId??'',a?.scope??'',dateFrom??'',dateTo??'',project??'',coordinator??'',keyword??''])).slice(0,16);
  let cursorDate:string|undefined,cursorId:string|undefined;
  if(input.after!==undefined){const x=decode(input.after);if(x.length!==3||!reportKey.test(x[1]!)||x[2]!==sig)return fail('after');cursorDate=day(x[0]);cursorId=x[1];}
  const where=[a?reportPredicate:"kind='dual_daily_report'"];
  if(dateFrom)where.push('date >= $dateFrom');
  if(dateTo)where.push('date <= $dateTo');
  if(project)where.push('project=$project');
  if(coordinator)where.push('(coordinatorSub=$coordinator OR coordinatorSub IN $coordinators)');
  if(keyword)where.push('string::contains(string::lowercase(title),$keyword)');
  if(cursorDate)where.push('(date<$cursorDate OR (date=$cursorDate AND reportId>$cursorId))');
  const results=await db.query<unknown[]>(`
    ${coordinator?`LET $coordinators=((SELECT VALUE principals FROM ONLY $people) ?? []).filter(|$p| $p.cloudAgent.identity='coordinator' AND
      ($p.label=$coordinator OR $p.cloudAgent.identityKey=$coordinator)).map(|$p| $p.sub);`:''}
    SELECT ${listProjection} FROM $rows WHERE ${where.join(' AND ')} ORDER BY date DESC,reportId LIMIT $limit;
  `,{...(a?authVars(a):{}),rows:journalRange,people:MCP_PRINCIPALS_RECORD,dateFrom,dateTo,project,coordinator,keyword,cursorDate,cursorId,limit:limit+1});
  const rows=results[results.length-1] as ListRow[];
  if(!Array.isArray(rows))return unavailable();
  const page=rows.slice(0,limit),names=await namesOf(db,page);
  return {reports:page.map(r=>rowView(r,names.get(r.coordinatorSub))),
    ...(rows.length>limit&&page.length?{nextCursor:encode([page[page.length-1]!.date,page[page.length-1]!.reportId,sig].join('|'))}:{})};
}
async function get(db:Surreal,input:Input,a?:Authority){
  exact(input,['action','reportId','version','after','limit']);
  const id=input.reportId;if(typeof id!=='string'||!reportKey.test(id))return fail('reportId');
  const version=input.version,limit=pageSize(input.limit);
  if(version!==undefined&&(typeof version!=='number'||!Number.isSafeInteger(version)||version<1||version>9999999999))return fail('version');
  const head=await db.select<Daily>(headRef(id));if(!head||head.kind!=='dual_daily_report'||(a&&!headOwned(a,head)))return denied();
  const chosen=version===undefined||version===head.version?head:await db.select<Daily>(revRef(id,version));
  if(!chosen||chosen.reportId!==id||(a&&!headOwned(a,chosen)))return denied();
  let last:number|undefined;
  const sig=sha256Hex(JSON.stringify([id,a?.sub??'',a?.scope??''])).slice(0,16);
  if(input.after!==undefined){const x=decode(input.after);last=Number(x[0]);if(x.length!==2||!Number.isSafeInteger(last)||last<1||x[1]!==sig)return fail('after');}
  const [revisions,tasks]=await db.query<[{version:number;title:string;updatedAt:string}[],{taskId:string;title:string;project:string;state:string;version:number}[]]>(`
    SELECT version,title,updatedAt FROM $history WHERE kind='dual_daily_revision' AND reportId=$rid
      ${a?"AND "+authPredicate+" AND array::len(array::intersect(projects,$projects))=array::len(projects)":''}
      ${last?"AND version<$last":''} ORDER BY version DESC LIMIT $limit;
    SELECT taskId,title,project,state,version FROM $taskRefs WHERE kind='dual_task' AND coordinatorSub=$sub AND tenantId=$tenant AND scope=$scope
      AND project IN $allowedProjects;
  `,{...(a?authVars(a):{}),history:range('audit','dual-daily:'+id),rid:id,last,limit:limit+1,taskRefs:chosen.taskIds.map(taskRef),
    sub:chosen.coordinatorSub,tenant:chosen.tenantId,scope:chosen.scope,allowedProjects:a?a.projects:chosen.projects});
  const names=await namesOf(db,[chosen]),history=revisions.slice(0,limit);
  const allowed=new Set(tasks.map(t=>t.taskId));
  return {report:{...rowView({...chosen,taskCount:chosen.taskIds.length},names.get(chosen.coordinatorSub)),reportMarkdown:safe(chosen.reportMarkdown),
      createdAt:chosen.createdAt,taskIds:a?chosen.taskIds.filter(taskId=>allowed.has(taskId)):chosen.taskIds,tasks:tasks.map(t=>({...t,title:safe(t.title)}))},
    revisions:history.map(r=>({...r,title:safe(r.title)})),...(revisions.length>limit&&history.length?{nextCursor:encode([history[history.length-1]!.version,sig].join('|'))}:{})};
}
export async function dailyReport(db:Surreal,actor:DualActor,input:Input){
  const a=await authority(db,actor);
  const result=await (input.action==='collect'?collect(db,a,input):input.action==='publish'?publish(db,a,input):input.action==='list'?list(db,input,a):input.action==='get'?get(db,input,a):fail('action'));
  const current=await authority(db,actor);
  if(current.tenantId!==a.tenantId||!ownedProjects(current,a.projects))return denied();
  return result;
}
/** Authentication/owner guard is at the existing owner /api/cmd and CLI dispatch. */
export function ownerDailyReport(db:Surreal,input:Input){
  return input.action===undefined||input.action==='list'?list(db,input):input.action==='get'?get(db,input):fail('action');
}
