/** Manual coordinator daily report journal. No timer, generated prose, employee task
 * data, or delegated coordinator rights. Facts read the dual-task/event key ranges only. */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { z } from 'zod';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import type { DualActor } from './dual-queue.ts';
import { dualDisplayText, dailySafeProse as prose } from './dual-display-text.ts';
import { dualCoordinatorId as seatKey, dualSeatRecord, resolveDualSeat } from './dual-seats.ts';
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
// Distinct record prefixes: never mutate the task journal or mix reminders with report heads.
const requestRange=range('company_meta','dual:daily-request');
type SeatKey={sub:string;tenantId:string;scope:McpScenarioScope;coordinatorId:string};
const markerKey=(date:string,a:SeatKey)=>sha256Hex(JSON.stringify([date,a.tenantId,a.sub,a.coordinatorId,a.scope]));
const markerRef=(date:string,a:SeatKey)=>new RecordId('company_meta','dual:daily-request:'+markerKey(date,a));
// Never treat an explicitly stored "default", NULL, or other malformed value as historical.
const storedSeat=(id:string)=>id==='default'?undefined:id;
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

const day=(s:unknown):string=>{
  if(typeof s!=='string'||!/^\d{4}-\d\d-\d\d$/.test(s)||Number(s.slice(0,4))<1900||Number(s.slice(0,4))>9998)return fail('date');
  const t=Date.parse(s+'T00:00:00Z');
  if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,10)!==s)return fail('date');return s;
};
function timezoneFormatter(timezone:unknown){
  if(timezone!==undefined&&(typeof timezone!=='string'||timezone.length>100))return fail('timezone');
  const zone=timezone??'Asia/Shanghai';if(typeof zone!=='string'||!zone||/^[+-]/.test(zone))return fail('timezone');let fmt:Intl.DateTimeFormat;
  try {fmt=new Intl.DateTimeFormat('en-CA',{timeZone:zone as string,year:'numeric',month:'2-digit',day:'2-digit',calendar:'gregory',numberingSystem:'latn'});}
  catch{return fail('timezone');}
  return fmt;
}
function windowOf(date:string,timezone:unknown){
  const fmt=timezoneFormatter(timezone);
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
const DAY_MS=86400000, FUTURE_MS=300000;
function isoTime(raw:unknown,field:string):string {
  if(typeof raw!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(raw))return fail(field);
  day(raw.slice(0,10));
  const t=Date.parse(raw);if(!Number.isFinite(t)||Number(raw.slice(11,13))>23||Number(raw.slice(14,16))>59||Number(raw.slice(17,19))>59)return fail(field);
  // SurrealDB's atomic transaction timestamp carries up to nine decimal digits.
  // Date.parse is only millisecond precision; preserve the remaining digits when
  // normalizing the offset to UTC so a published window round-trips losslessly.
  const fractional=/\.(\d{1,9})/.exec(raw)?.[1]??'';
  const iso=new Date(t).toISOString();
  return fractional.length>3?iso.slice(0,20)+fractional+'Z':iso;
}
function instantNanos(iso:string):bigint {
  const fraction=(/\.(\d{1,9})/.exec(iso)?.[1]??'').padEnd(9,'0');
  return BigInt(Date.parse(iso))*1000000n+BigInt(fraction.slice(3));
}
function rollingWindow(end:string){
  const start=new Date(Date.parse(end)-DAY_MS).toISOString().slice(0,19)+end.slice(19);
  return {windowStart:start,windowEnd:end,windowHours:24,generatedAt:end};
}
const statsShape=Object.fromEntries(keys.map(k=>[k,z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()])) as Record<FactKey,z.ZodOptional<z.ZodNumber>>;
export const dailyReportInput = z.object({
  coordinatorId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/).describe('本客户端的协调席位 ID；仅用 default 读取历史无席位日报'),
  action:z.enum(['collect','publish','list','get']), date:z.string().optional(),timezone:z.string().max(100).optional(),
  asOf:z.string().optional(),windowMode:z.enum(['rolling_24h','calendar_day']).optional(),windowStart:z.string().optional(),windowEnd:z.string().optional(),
  project:z.string().max(128).optional(),title:z.string().max(200).optional(),reportMarkdown:z.string().max(60000).optional(),
  taskIds:z.array(z.string().max(128)).max(100).optional(),stats:z.object(statsShape).strict().optional(),
  requestKey:z.string().max(128).optional(),expectedVersion:z.number().int().nonnegative().optional(),
  dateFrom:z.string().optional(),dateTo:z.string().optional(),keyword:z.string().max(200).optional(),
  reportId:z.string().optional(),version:z.number().int().positive().optional(),after:z.string().max(320).optional(),
  limit:z.number().int().min(1).max(50).optional(),
}).strict();

interface Authority extends SeatKey {sid:string;projects:string[];tokenExp?:number}
type SeatRow={kind:string;tenantId:string;coordinatorSub:string;coordinatorId:string;scope:McpScenarioScope;projects:string[];state:string};
function validProjects(v:unknown):v is string[]{
  return Array.isArray(v)&&v.length>0&&v.every(x=>typeof x==='string'&&token.test(x))&&new Set(v).size===v.length;
}
async function authority(db:Surreal,actor:DualActor,id:string,allowEmpty=false):Promise<Authority>{
  if(actor.identity!=='coordinator'||(actor.coordinatorId!==undefined&&actor.coordinatorId!==id))return denied();
  const seat=await resolveDualSeat(db,actor,{coordinatorId:id});
  if(!seat.projects.length&&!allowEmpty)return denied();
  return {sub:actor.sub,sid:actor.sessionId,scope:seat.scope,tenantId:seat.tenantId,projects:seat.projects,coordinatorId:id,tokenExp:actor.tokenExp};
}
const authVars=(a:Authority)=>({sub:a.sub,sid:a.sid,scope:a.scope,tenant:a.tenantId,projects:a.projects,tokenExp:a.tokenExp,
  seatId:storedSeat(a.coordinatorId),seatRef:dualSeatRecord(a.tenantId,a.sub,a.coordinatorId),seatProjects:a.projects,
  registration:MCP_PRINCIPALS_RECORD,grant:coordinationRecord('grant',a.sub),subFence:fence('sub',a.sub),sidFence:fence('session',a.sid)});
const authPredicate="coordinatorSub=$sub AND tenantId=$tenant AND scope=$scope AND coordinatorId=$seatId";
const reportPredicate="kind='dual_daily_report' AND "+authPredicate+" AND array::len(array::intersect(projects,$projects))=array::len(projects)";
const taskPredicate="kind='dual_task' AND "+authPredicate+" AND project IN $projects";
const eventPredicate="kind='dual_event' AND "+authPredicate+" AND project IN $projects";
const ownedProjects=(a:Authority,wanted:string[])=>wanted.every(x=>a.projects.includes(x));
const reminderPredicate="kind='dual_daily_request' AND "+authPredicate+" AND array::len(array::intersect(projects,$projects))=array::len(projects)";
const REPORT_KEY_ZONE='UTC' as const;
function dateKey(now:Date,zone:string=REPORT_KEY_ZONE):string {
  if(!Number.isFinite(now.getTime()))return fail('clock');
  const p=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
    calendar:'gregory',numberingSystem:'latn'}).formatToParts(now);
  return ['year','month','day'].map(k=>p.find(x=>x.type===k)?.value).join('-');
}
type HintReason='owner_requested'|'rolling_24h_unpublished'|'new_activity_since_last_publish'|'up_to_date';
export interface DailyReportHint {
  coordinatorId:string;scope:McpScenarioScope;due:boolean;date:string;timezone:typeof REPORT_KEY_ZONE;currentVersion:number;reason:HintReason;windowStart:string;windowEnd:string;windowHours:24;
  requestedAt?:string;note?:string;
}
interface Reminder {coordinatorId?:string;kind:'dual_daily_request';markerId:string;requestId:string;date:string;coordinatorSub:string;tenantId:string;
  scope:McpScenarioScope;projects:string[];requestedAt:string;note?:string;state:'pending'|'fulfilled';
  reportId?:string;fulfilledVersion?:number;fulfilledAt?:string}
type LatestReport={version:number;updatedAt:string;reportId:string};
/** Read-only rolling signal; owner requests always take precedence. */
export async function dailyReportHint(db:Surreal,actor:DualActor,now=new Date()):Promise<DailyReportHint>{
  if(actor.identity!=='coordinator')return denied();
  const id=seatKey(actor.coordinatorId),a=await authority(db,actor,id,true);
  const today=dateKey(now),window=rollingWindow(now.toISOString());
  const results=await db.query<unknown[]>(`BEGIN;
    LET $requested=(SELECT markerId,requestId,date,requestedAt,note FROM $requests WHERE ${reminderPredicate}
      AND state='pending' ORDER BY date ASC,requestedAt ASC,markerId ASC LIMIT 1);
    LET $latest=(SELECT version,updatedAt,reportId,<datetime>updatedAt AS published FROM $reports
      WHERE ${reportPredicate} AND <datetime>updatedAt <= <datetime>$now ORDER BY published DESC,reportId LIMIT 1);
    LET $dated=(SELECT version,updatedAt,reportId,<datetime>updatedAt AS published FROM $reports
      WHERE ${reportPredicate} AND date=($requested[0].date ?? $today) AND <datetime>updatedAt <= <datetime>$now ORDER BY published DESC,reportId LIMIT 1);
    RETURN {request:$requested,latest:$latest,dated:$dated,
      activity:(SELECT VALUE taskId FROM $events WHERE ${eventPredicate} AND <datetime>at >= <datetime>$start AND <datetime>at <= <datetime>$now LIMIT 1),
      newActivity:(SELECT VALUE taskId FROM $events WHERE ${eventPredicate} AND <datetime>at <= <datetime>$now
        AND $latest[0]!=NONE AND <datetime>at > <datetime>$latest[0].updatedAt AND action IN ['accept','block'] LIMIT 1)
    };
    COMMIT;`,{...authVars(a),reports:journalRange,requests:requestRange,events:eventRange,today,start:window.windowStart,now:window.windowEnd});
  const result=findResult<{request:Reminder[];latest:LatestReport[];dated:LatestReport[];activity:string[];newActivity:string[]}>(results,'activity');
  const refreshed=await authority(db,actor,id,true);
  if(refreshed.tenantId!==a.tenantId||refreshed.scope!==a.scope||!ownedProjects(refreshed,a.projects))return denied();
  const view=(date:string,reason:HintReason):DailyReportHint=>({
    coordinatorId:a.coordinatorId,scope:a.scope,due:reason!=='up_to_date',date,timezone:REPORT_KEY_ZONE,currentVersion:result.dated[0]?.version??0,reason,
    windowStart:window.windowStart,windowEnd:window.windowEnd,windowHours:24});
  const mark=result.request[0],latest=result.latest[0];
  if(mark)return {...view(mark.date,'owner_requested'),requestedAt:mark.requestedAt,...(typeof mark.note==='string'?{note:dualDisplayText(mark.note)}:{})};
  if(result.activity.length&&(!latest||Date.parse(latest.updatedAt)<Date.parse(window.windowStart)))return view(today,'rolling_24h_unpublished');
  if(result.newActivity.length)return view(today,'new_activity_since_last_publish');
  return view(today,'up_to_date');
}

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
  exact(input,['action','date','timezone','project','asOf','windowMode']);
  const now=new Date(),asOf=input.asOf===undefined?now.toISOString():isoTime(input.asOf,'asOf');
  if(instantNanos(asOf)>BigInt(now.getTime()+FUTURE_MS)*1000000n)return fail('asOf');
  const mode=input.windowMode??'rolling_24h',
    projects=taskProject(a,optKey(input.project,'project'));
  if(mode!=='rolling_24h'&&mode!=='calendar_day')return fail('windowMode');
  const timezone=input.timezone===undefined&&mode==='rolling_24h'?'UTC':timezoneFormatter(input.timezone).resolvedOptions().timeZone;
  const date=input.date===undefined?dateKey(new Date(asOf),mode==='calendar_day'?timezone:'UTC'):day(input.date);
  const rolling=rollingWindow(asOf);
  const window=mode==='calendar_day'?(()=>{const calendar=windowOf(date,timezone);return {...calendar,windowStart:calendar.start,windowEnd:calendar.end,
    windowHours:(Date.parse(calendar.end)-Date.parse(calendar.start))/3600000,generatedAt:asOf};})():
    {timezone,start:rolling.windowStart,end:rolling.windowEnd,...rolling};
  const endPredicate=mode==='calendar_day'?' < ':' <= ';
  // DB group/count only. One bounded list of tasks with dated events plus a bounded
  // list of current unfinished carryovers; metadata states are CURRENT, not reconstructed.
  const queuedEntered=`(stateEnteredAt ?? (SELECT VALUE <datetime>at FROM $events WHERE ${eventPredicate} AND taskId=$parent.taskId AND action IN $queuedActions ORDER BY version DESC LIMIT 1)[0])`;
  const sql=`BEGIN;
    RETURN {
      actions:(SELECT action,count() AS n FROM $events WHERE ${eventPredicate} AND <datetime>at >= <datetime>$start AND <datetime>at${endPredicate}<datetime>$end AND action IN $actions GROUP BY action),
      touched:(SELECT taskId,count() AS n FROM $events WHERE ${eventPredicate} AND <datetime>at >= <datetime>$start AND <datetime>at${endPredicate}<datetime>$end GROUP BY taskId ORDER BY taskId LIMIT 51),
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
    ${selected.map((_,i)=>`SELECT count() AS n FROM $history${i} WHERE ${eventPredicate} AND action='block' AND <datetime>at >= <datetime>$start AND <datetime>at${endPredicate}<datetime>$end GROUP ALL;`).join('\n')}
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
  return {coordinatorId:a.coordinatorId,scope:a.scope,date,...window,windowMode:mode,asOf,stats,stateCounts,staleQueuedUnknown:Number(res.staleUnknown[0]?.n??0),tasks,truncated:res.touched.length>50||res.active.length>50||ordered.size>50,
    semantics:{actionCounts:(mode==='rolling_24h'?'报告生成时间前 24 小时内真实事件统计':'显式本地自然日时间窗内真实事件')+'，按动作计数（report 对应 awaiting_reply、accept 对应 done）',
      currentStates:'任务摘要及状态为查询时真实快照（含当前未结案承接任务），不是历史日末快照',
      staleQueued:'当前 queued 且真实最近进入状态时间（旧任务回查进入队列事件）超过两小时；无法确定进入时间的单列 staleQueuedUnknown',blockCount:'该时间窗内阻塞事件数'}};
}

interface Daily {
  kind:'dual_daily_report';coordinatorId?:string;reportId:string;date:string;coordinatorSub:string;tenantId:string;scope:McpScenarioScope;
  project?:string;projects:string[];version:number;title:string;reportMarkdown:string;taskIds:string[];stats:Stats;
  statsSource?:'coordinator';createdAt:string;updatedAt:string;generatedAt?:string;windowStart?:string;windowEnd?:string;windowHours?:number;
}
const headOwned=(a:Authority,row:Daily)=>row.coordinatorSub===a.sub&&row.tenantId===a.tenantId&&row.scope===a.scope&&row.coordinatorId===storedSeat(a.coordinatorId)&&
  Array.isArray(row.projects)&&ownedProjects(a,row.projects);
const writeGate=`
  LET $g=SELECT * FROM ONLY $grant;
  LET $sf=SELECT * FROM ONLY $subFence;
  LET $who=((SELECT VALUE principals FROM ONLY $registration) ?? []).filter(|$p| $p.sub=$sub AND $p.enabled=true AND
    $p.cloudAgent.identity='coordinator' AND $p.cloudAgent.tenantId=$tenant AND $scope IN ($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope]));
  IF array::len($who)!=1 OR $g.enabled!=true OR $g.subject!=$sub OR array::len(array::intersect($wanted,$g.projects ?? []))!=array::len($wanted)
     OR ($tokenExp!=NONE AND $tokenExp<=time::unix(time::now())) OR (SELECT * FROM ONLY $sidFence)!=NONE OR ($sf!=NONE AND ($sf.subject!=$sub OR $sf.state!='confirmed')) {THROW 'daily forbidden'};
  LET $seat=SELECT * FROM ONLY $seatRef;
  IF $seatId=NONE OR $seat=NONE OR $seat.kind!='dual_seat' OR $seat.state!='active' OR $seat.coordinatorId!=$seatId
     OR $seat.coordinatorSub!=$sub OR $seat.tenantId!=$tenant OR $seat.scope!=$scope OR array::len($seat.projects ?? [])=0
     OR array::sort($seat.projects)!=array::sort($seatProjects)
     OR array::len(array::intersect($seat.projects,$g.projects ?? []))!=array::len($seat.projects) {THROW 'daily forbidden'};
  // Conflict with concurrent close/rebind; neither a normal report nor a reminder changes the seat's lifecycle revision.
  UPDATE ONLY $seatRef SET fence=(fence ?? 0)+1;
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
async function publish(db:Surreal,a:Authority,input:Input,rolloverAttempt=0):Promise<Input>{
  exact(input,['action','date','title','reportMarkdown','project','taskIds','stats','requestKey','expectedVersion','windowStart','windowEnd']);
  const supplied=input.windowStart!==undefined||input.windowEnd!==undefined;
  const end=supplied?isoTime(input.windowEnd,'windowEnd'):undefined;
  const start=supplied?isoTime(input.windowStart,'windowStart'):undefined;
  if(supplied&&instantNanos(end!)-instantNanos(start!)!==BigInt(DAY_MS)*1000000n)return fail('window');
  // Estimate the UTC key locally; the atomic database transaction verifies it against
  // its actual timestamp. A midnight rollover aborts before any persistent mutation.
  const date=input.date===undefined?dateKey(new Date(end??Date.now())):day(input.date),project=optKey(input.project,'project'),wanted=taskProject(a,project),rk=requiredKey(input.requestKey,'requestKey');
  const title=prose(input.title,'title',200),reportMarkdown=prose(input.reportMarkdown,'reportMarkdown',60000),stats=inputStats(input.stats);
  if(input.taskIds!==undefined&&(!Array.isArray(input.taskIds)||input.taskIds.length>100))return fail('taskIds');
  const taskIds=[...new Set((input.taskIds as unknown[]|undefined??[]).map(x=>requiredKey(x,'taskIds')))].sort();
  const expected=input.expectedVersion??0;if(typeof expected!=='number'||!Number.isSafeInteger(expected)||expected<0||expected>=9999999999)return fail('expectedVersion');
  const id=sha256Hex(JSON.stringify([date,a.tenantId,a.sub,a.coordinatorId,a.scope,project??null]));
  const signature=sha256Hex(JSON.stringify([input.date===undefined?null:id,expected,title,reportMarkdown,taskIds,stats,project??null,start??null,end??null]));
  const receipt=new RecordId('company_meta','dual:daily:req:'+sha256Hex(JSON.stringify([a.tenantId,a.sub,a.coordinatorId,a.scope,rk])));
  const priorReceipt=await db.select<{digest:string;result:{reportId:string};projects:string[]}>(receipt);
  if(priorReceipt&&priorReceipt.digest!==signature)return conflict();
  const current=headRef(priorReceipt?.result.reportId??id),version=expected+1;
  const row={kind:'dual_daily_report',reportId:id,date,coordinatorSub:a.sub,coordinatorId:a.coordinatorId,tenantId:a.tenantId,scope:a.scope,project,projects:wanted,
    version,title,reportMarkdown,taskIds,stats,...(Object.keys(stats).length?{statsSource:'coordinator'}:{})};
  const ack={reportId:id,date,project,version,coordinatorId:a.coordinatorId,scope:a.scope};
  const sql=`BEGIN;
    ${writeGate}
    LET $old=SELECT * FROM ONLY $current;
    IF $old!=NONE AND ($old.kind!='dual_daily_report' OR $old.coordinatorSub!=$sub OR $old.tenantId!=$tenant OR $old.scope!=$scope OR $old.coordinatorId!=$seatId
      OR array::len(array::intersect($old.projects,$projects))!=array::len($old.projects)) {THROW 'daily forbidden'};
    LET $t=SELECT taskId FROM $taskRefs WHERE ${taskPredicate} AND project IN $wanted;
    IF array::len($t)!=array::len($taskIds) {THROW 'daily forbidden'};
    LET $prior=SELECT * FROM ONLY $receipt;
    LET $stamp=time::now();
    LET $at=<string>$stamp;
    LET $window_end=$windowEnd ?? $at;
    LET $window_start=$windowStart ?? <string>($stamp-24h);
    LET $meta={generatedAt:$window_end,windowStart:$window_start,windowEnd:$window_end,windowHours:24};
    LET $result=object::extend(object::extend($ack,{updatedAt:$at}),$meta);
    IF $prior!=NONE {
      IF $prior.digest!=$signature OR $old=NONE {THROW 'daily conflict'};
      IF array::len(array::intersect($prior.projects,$projects))!=array::len($prior.projects) {THROW 'daily forbidden'};
    } ELSE {
      IF $windowEnd!=NONE AND <datetime>$windowEnd > $stamp+5m {THROW 'daily invalid window'};
      IF $deriveDate AND $date!=string::slice($at,0,10) {THROW 'daily date rollover'};
      IF ($old.version ?? 0)!=$expected {THROW 'daily conflict'};
      LET $next=object::extend(object::extend($row,{createdAt:$old.createdAt ?? $at,updatedAt:$at}),$meta);
      IF $old=NONE { CREATE ONLY $current CONTENT $next; } ELSE { UPDATE ONLY $current CONTENT $next; };
      CREATE ONLY $journal CONTENT object::extend($next,{kind:'dual_daily_revision'});
      CREATE ONLY $receipt CONTENT {kind:'dual_daily_receipt',digest:$signature,result:$result,projects:$wanted};
      LET $pending=SELECT * FROM $requests WHERE ${reminderPredicate} AND state='pending'
        AND array::len(array::intersect(projects,$g.projects))=array::len(projects) AND <datetime>requestedAt < $stamp;
      FOR $pending_row IN $pending {
        UPDATE ONLY $pending_row.id SET state='fulfilled', fulfilledAt=$at, reportId=$ack.reportId, fulfilledVersion=$ack.version;
        LET $fulfilled=type::record('audit','dual-daily-fulfilled:'+$pending_row.markerId+':'+$pending_row.requestId);
        CREATE ONLY $fulfilled CONTENT {kind:'dual_daily_request_event',action:'fulfilled',requestId:$pending_row.requestId,
          markerId:$pending_row.markerId,date:$pending_row.date,coordinatorSub:$sub,coordinatorId:$seatId,tenantId:$tenant,scope:$scope,
          reportId:$ack.reportId,version:$ack.version,at:$at};
      };
    };
    RETURN {dailyReceipt:$prior.result ?? $result};
    COMMIT;`;
  const vars={...authVars(a),wanted,current,receipt,journal:revRef(id,version),row,expected,signature,taskIds,taskRefs:taskIds.map(taskRef),ack,
    date,requests:requestRange,windowStart:start,windowEnd:end,deriveDate:input.date===undefined&&!supplied};
  for(let attempt=0;attempt<2;attempt++){
    try{return findResult<{dailyReceipt:typeof ack & {updatedAt:string}}>(await db.query<unknown[]>(sql,vars),'dailyReceipt').dailyReceipt;}
    catch(e){
      const m=e instanceof Error?e.message:'';
      if(m.includes('daily forbidden'))return denied();
      if(m.includes('daily invalid window'))return fail('window');
      if(m.includes('daily date rollover'))return rolloverAttempt<2?publish(db,a,input,rolloverAttempt+1):conflict();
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
const listProjection='reportId,date,coordinatorSub,coordinatorId,tenantId,scope,project,projects,version,title,stats,statsSource,createdAt,updatedAt,generatedAt,windowStart,windowEnd,windowHours,array::len(taskIds) AS taskCount';
type Name={sub:string;label?:string;identityKey?:string};
async function namesOf(db:Surreal,rows:readonly {coordinatorSub:string}[],tenant:string){
  const [p]=await db.query<[Name[]]>(`RETURN ((SELECT VALUE principals FROM ONLY $ref) ?? []).filter(|$p| $p.sub IN $subjects AND $p.cloudAgent.tenantId=$tenant)
      .map(|$p| {sub:$p.sub,label:$p.label,identityKey:$p.cloudAgent.identityKey});`,
      {ref:MCP_PRINCIPALS_RECORD,tenant,subjects:[...new Set(rows.map(x=>x.coordinatorSub))]});
  return new Map((p??[]).map(x=>[x.sub,x]));
}
function rowView(row:ListRow,person?:Name){
  return {reportId:row.reportId,date:row.date,coordinatorSub:row.coordinatorSub,coordinatorId:row.coordinatorId??'default',scope:row.scope,coordinatorLabel:safe(person?.label),coordinatorIdentityKey:safe(person?.identityKey),
    project:row.project,version:row.version,title:safe(row.title),stats:inputStats(row.stats),statsSource:row.statsSource,
    updatedAt:row.updatedAt,generatedAt:row.generatedAt,windowStart:row.windowStart,windowEnd:row.windowEnd,windowHours:row.windowHours,taskCount:row.taskCount};
}
async function list(db:Surreal,input:Input,tenant:string,a?:Authority){
  exact(input,['action','date','dateFrom','dateTo','project','coordinatorSub','coordinatorId','keyword','after','limit']);
  const limit=pageSize(input.limit),dateFrom=input.date!==undefined?day(input.date):input.dateFrom!==undefined?day(input.dateFrom):undefined,
    dateTo=input.date!==undefined?day(input.date):input.dateTo!==undefined?day(input.dateTo):undefined,
    project=optKey(input.project,'project'),coordinator=optionalText(input.coordinatorSub,'coordinatorSub',128),
    ownerSeat=input.coordinatorId===undefined?undefined:seatKey(input.coordinatorId),
    keyword=optionalText(input.keyword,'keyword',200)?.toLowerCase();
  if(a&&coordinator!==undefined)return denied();
  if(dateFrom&&dateTo&&dateFrom>dateTo)return fail('date range');
  if(project&&a&&!a.projects.includes(project))return denied();
  const sig=sha256Hex(JSON.stringify([a?.sub??'',tenant,a?.scope??'',a?.coordinatorId??ownerSeat??'',dateFrom??'',dateTo??'',project??'',coordinator??'',keyword??''])).slice(0,16);
  let cursorDate:string|undefined,cursorId:string|undefined;
  if(input.after!==undefined){const x=decode(input.after);if(x.length!==3||!reportKey.test(x[1]!)||x[2]!==sig)return fail('after');cursorDate=day(x[0]);cursorId=x[1];}
  const where=[a?reportPredicate:"kind='dual_daily_report' AND tenantId=$tenant"];
  if(dateFrom)where.push('date >= $dateFrom');
  if(dateTo)where.push('date <= $dateTo');
  if(project)where.push('project=$project');
  if(coordinator)where.push('(coordinatorSub=$coordinator OR coordinatorSub IN $coordinators)');
  if(ownerSeat&&!a)where.push('coordinatorId=$ownerSeat');
  if(keyword)where.push('string::contains(string::lowercase(title),$keyword)');
  if(cursorDate)where.push('(date<$cursorDate OR (date=$cursorDate AND reportId>$cursorId))');
  const results=await db.query<unknown[]>(`
    ${coordinator?`LET $coordinators=((SELECT VALUE principals FROM ONLY $people) ?? []).filter(|$p| $p.cloudAgent.identity='coordinator' AND $p.cloudAgent.tenantId=$tenant AND
      ($p.label=$coordinator OR $p.cloudAgent.identityKey=$coordinator)).map(|$p| $p.sub);`:''}
    SELECT ${listProjection} FROM $rows WHERE ${where.join(' AND ')} ORDER BY date DESC,reportId LIMIT $limit;
  `,{...(a?authVars(a):{}),tenant,rows:journalRange,people:MCP_PRINCIPALS_RECORD,dateFrom,dateTo,project,coordinator,ownerSeat:ownerSeat&&storedSeat(ownerSeat),keyword,cursorDate,cursorId,limit:limit+1});
  const rows=results[results.length-1] as ListRow[];
  if(!Array.isArray(rows))return unavailable();
  const page=rows.slice(0,limit),names=await namesOf(db,page,tenant);
  return {reports:page.map(r=>rowView(r,names.get(r.coordinatorSub))),
    ...(rows.length>limit&&page.length?{nextCursor:encode([page[page.length-1]!.date,page[page.length-1]!.reportId,sig].join('|'))}:{})};
}
async function get(db:Surreal,input:Input,tenant:string,a?:Authority){
  exact(input,['action','reportId','version','after','limit']);
  const id=input.reportId;if(typeof id!=='string'||!reportKey.test(id))return fail('reportId');
  const version=input.version,limit=pageSize(input.limit);
  if(version!==undefined&&(typeof version!=='number'||!Number.isSafeInteger(version)||version<1||version>9999999999))return fail('version');
  const head=await db.select<Daily>(headRef(id));if(!head||head.kind!=='dual_daily_report'||head.tenantId!==tenant||(a&&!headOwned(a,head)))return denied();
  const chosen=version===undefined||version===head.version?head:await db.select<Daily>(revRef(id,version));
  if(!chosen||chosen.reportId!==id||chosen.tenantId!==tenant||chosen.coordinatorSub!==head.coordinatorSub||chosen.coordinatorId!==head.coordinatorId||chosen.scope!==head.scope||(a&&!headOwned(a,chosen)))return denied();
  let last:number|undefined;
  const sig=sha256Hex(JSON.stringify([id,tenant,a?.sub??'',a?.coordinatorId??'',a?.scope??''])).slice(0,16);
  if(input.after!==undefined){const x=decode(input.after);last=Number(x[0]);if(x.length!==2||!Number.isSafeInteger(last)||last<1||x[1]!==sig)return fail('after');}
  const [revisions,tasks]=await db.query<[{version:number;title:string;updatedAt:string}[],{taskId:string;title:string;project:string;state:string;version:number}[]]>(`
    SELECT version,title,updatedAt,generatedAt,windowStart,windowEnd,windowHours FROM $history WHERE kind='dual_daily_revision' AND reportId=$rid
      AND ${authPredicate} ${a?' AND array::len(array::intersect(projects,$projects))=array::len(projects)':''}
      ${last?"AND version<$last":''} ORDER BY version DESC LIMIT $limit;
    SELECT taskId,title,project,state,version FROM $taskRefs WHERE kind='dual_task' AND ${authPredicate}
      AND project IN $allowedProjects;
  `,{...(a?authVars(a):{}),history:range('audit','dual-daily:'+id),rid:id,last,limit:limit+1,taskRefs:chosen.taskIds.map(taskRef),
    sub:chosen.coordinatorSub,tenant:chosen.tenantId,scope:chosen.scope,seatId:chosen.coordinatorId,allowedProjects:a?a.projects:chosen.projects});
  const names=await namesOf(db,[chosen],tenant),history=revisions.slice(0,limit);
  const allowed=new Set(tasks.map(t=>t.taskId));
  return {report:{...rowView({...chosen,taskCount:chosen.taskIds.length},names.get(chosen.coordinatorSub)),reportMarkdown:safe(chosen.reportMarkdown),
      createdAt:chosen.createdAt,taskIds:a?chosen.taskIds.filter(taskId=>allowed.has(taskId)):chosen.taskIds,tasks:tasks.map(t=>({...t,title:safe(t.title)}))},
    revisions:history.map(r=>({...r,title:safe(r.title)})),...(revisions.length>limit&&history.length?{nextCursor:encode([history[history.length-1]!.version,sig].join('|'))}:{})};
}
export async function dailyReport(db:Surreal,actor:DualActor,input:Input){
  if(actor.identity!=='coordinator')return denied();
  const {coordinatorId,...args}=input,id=seatKey(coordinatorId);
  const a=await authority(db,actor,id);
  if(id==='default'&&args.action==='publish')return denied(); // archival view only; never mint a new historical row or receipt
  const result=await (args.action==='collect'?collect(db,a,args):args.action==='publish'?publish(db,a,args):args.action==='list'?list(db,args,a.tenantId,a):args.action==='get'?get(db,args,a.tenantId,a):fail('action'));
  const current=await authority(db,actor,id);
  if(current.tenantId!==a.tenantId||current.scope!==a.scope||!ownedProjects(current,a.projects))return denied();
  return result;
}
/** Authentication/owner guard is at the existing owner /api/cmd and CLI dispatch. */
function ownerTenant(tenant:unknown):string{
  if(typeof tenant!=='string'||!tenant.trim()||tenant.length>256)throw new CompanyError('not_configured','未配置当前公司租户；不能跨租户查看或催报');
  return tenant;
}
export async function ownerDailyReport(db:Surreal,input:Input,trustedTenantId?:string){
  const tenant=ownerTenant(trustedTenantId);
  if(input.action==='requests')return ownerRequests(db,input,tenant);
  if(input.action==='get')return get(db,input,tenant);
  if(input.action===undefined||input.action==='list'){
    const [reports,requests]=await Promise.all([list(db,input,tenant),ownerRequests(db,{action:'requests',limit:50},tenant)]);
    // Report and reminder pagination are distinct. The owner may page reminders via action=requests.
    const {nextCursor:requestsCursor,...pending}=requests;
    return {...reports,...pending,...(requestsCursor?{requestsCursor}:{})};
  }
  return fail('action');
}

type CoordinatorTarget=SeatKey&{projects:string[];label?:string;identityKey?:string};
/** An owner requests a report from an active seat, never from a hypothetical subject/scope pair.
 * A subject-wide/all request fans out atomically to eligible seats; no marker is fabricated
 * for the read-only historical default. Cap fan-out rather than silently dropping seats. */
async function coordinatorTargets(db:Surreal,tenant:string,sub?:string,strict=false,targetId?:string){
  const principals=(await mcpPrincipalsOf(db)).filter(p=>p.enabled&&p.cloudAgent?.identity==='coordinator'&&p.cloudAgent.tenantId===tenant&&(!sub||p.sub===sub));
  const ps=new Map(principals.map(p=>[p.sub,p]));
  const [seats]=await db.query<[SeatRow[]]>(`SELECT kind,tenantId,coordinatorSub,coordinatorId,scope,projects,state FROM $rows
    WHERE kind='dual_seat' AND state='active' AND tenantId=$tenant AND coordinatorSub IN $subjects ${targetId?'AND coordinatorId=$targetId':''}
    ORDER BY coordinatorSub ASC,coordinatorId ASC LIMIT 101;`,{
    rows:range('company_meta','dual:seat'),tenant,subjects:[...ps.keys()],targetId});
  const truncated=seats.length>100;
  if(truncated&&strict)return fail('活跃席位超过全体请求上限 100，请指定协调者及席位');
  const candidates=seats.slice(0,100),subs=[...new Set(candidates.map(r=>r.coordinatorSub))];
  const [grants,fences]=subs.length?await db.query<[Array<{subject:string;enabled:boolean;projects:string[]}>,Array<{subject:string;state:string}>]>(
    'SELECT subject,enabled,projects FROM $refs; SELECT subject,state FROM $fences;',{
      refs:subs.map(sub=>coordinationRecord('grant',sub)),fences:subs.map(sub=>fence('sub',sub))}):[[],[]];
  const bySub=new Map((grants??[]).map(g=>[g.subject,g])),byFence=new Map((fences??[]).map(f=>[f.subject,f.state]));
  const targets:CoordinatorTarget[]=[];
  for(const seat of candidates){
    const p=ps.get(seat.coordinatorSub),grant=bySub.get(seat.coordinatorSub),agent=p?.cloudAgent;
    if(!p||!agent||!grant?.enabled||!validProjects(grant.projects)||!validProjects(seat.projects)
      ||!seat.projects.every(v=>grant.projects.includes(v))||!token.test(p.sub)||!agent.tenantId||agent.tenantId!==seat.tenantId
      ||(byFence.has(p.sub)&&byFence.get(p.sub)!=='confirmed')||seat.coordinatorId==='default')continue;
    try{
      const scopes=cloudAgentScopes(agent);
      if(!scopes.allowedScopes.includes(seat.scope))continue;
      targets.push({sub:p.sub,tenantId:agent.tenantId,scope:seat.scope,coordinatorId:seatKey(seat.coordinatorId),projects:[...seat.projects].sort(),label:p.label,identityKey:agent.identityKey});
    }catch{/* malformed or stale bindings do not authorize reminders */}
  }
  if(strict&&targets.length===0)return denied();
  return {targets,truncated};
}
/** Boss-only write through existing command guard & audit path; no MCP exposure. Each
 * controlled coordinator has an independent marker. A batch request is atomic, including
 * immutable request events and the receipt; no machine-generated report exists here. */
export async function requestDailyReport(db:Surreal,input:Input,actor:string,now=new Date(),trustedTenantId?:string){
  const tenant=ownerTenant(trustedTenantId);
  exact(input,['date','coordinatorSub','coordinatorId','note','requestKey']);
  const date=input.date===undefined?dateKey(now):day(input.date),sub=optKey(input.coordinatorSub,'coordinatorSub'),
    note=input.note===undefined?undefined:prose(input.note,'note',500),key=requiredKey(input.requestKey,'requestKey');
  const targetId=input.coordinatorId===undefined?undefined:seatKey(input.coordinatorId);
  if(targetId&&(!sub||targetId==='default'))return fail('请指定协调者的活跃非历史席位');
  const requestId=sha256Hex(JSON.stringify([tenant,actor,key]));
  const signature=sha256Hex(JSON.stringify([input.date===undefined?null:date,sub??null,note??null,...(targetId?[targetId]:[])]));
  const receipt=new RecordId('company_meta','dual:daily-request-receipt:'+requestId);
  const existing=await db.select<{digest:string;result:Input}>(receipt);
  if(existing){if(existing.digest!==signature)return conflict();return existing.result;}
  // A pre-seat, tenant-less receipt cannot authorize a new multi-seat fan-out or reveal its past targets.
  // Refuse an ambiguous historical requestKey rather than duplicating that old reminder.
  const oldReceipt=new RecordId('company_meta','dual:daily-request-receipt:'+sha256Hex(JSON.stringify([actor,key])));
  if(await db.select(oldReceipt))return conflict();
  const {targets}=await coordinatorTargets(db,tenant,sub,true,targetId);
  const rows=targets.map(t=>{
    const markerId=markerKey(date,t);
    return {marker:markerRef(date,t),grant:coordinationRecord('grant',t.sub),seat:dualSeatRecord(t.tenantId,t.sub,t.coordinatorId),subFence:fence('sub',t.sub),value:{
      kind:'dual_daily_request',markerId,requestId,date,coordinatorSub:t.sub,coordinatorId:t.coordinatorId,tenantId:t.tenantId,scope:t.scope,
      projects:t.projects, ...(note!==undefined?{note}:{}),state:'pending'}};
  });
  const sql=`BEGIN;
    LET $prior=SELECT * FROM ONLY $receipt;
    LET $stamp=<string>time::now();
    LET $result={requestId:$requestId,date:$date,requestedAt:$stamp,targetCount:array::len($targets)};
    IF $prior!=NONE {
      IF $prior.digest!=$signature {THROW 'daily conflict'};
    } ELSE {
      LET $directory=(SELECT VALUE principals FROM ONLY $registration) ?? [];
      FOR $target IN $targets {
        LET $grantId=$target.grant;
        LET $g=SELECT * FROM ONLY $grantId;
        LET $who=$directory.filter(|$p| $p.enabled=true AND $p.sub=$target.value.coordinatorSub AND $p.cloudAgent.identity='coordinator'
          AND $p.cloudAgent.tenantId=$target.value.tenantId AND $target.value.scope IN ($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope]));
        IF array::len($who)!=1 OR $g.enabled!=true OR $g.subject!=$target.value.coordinatorSub OR
          array::len(array::intersect($target.value.projects,$g.projects ?? []))!=array::len($target.value.projects)
          {THROW 'daily forbidden'};
        LET $sr=$target.seat;
        LET $sfid=$target.subFence;
        LET $sf=SELECT * FROM ONLY $sfid;
        LET $s=SELECT * FROM ONLY $sr;
        IF ($sf!=NONE AND ($sf.subject!=$target.value.coordinatorSub OR $sf.state!='confirmed')) OR $s=NONE OR $s.kind!='dual_seat'
           OR $s.state!='active' OR $s.coordinatorId!=$target.value.coordinatorId OR $s.tenantId!=$target.value.tenantId
           OR $s.coordinatorSub!=$target.value.coordinatorSub OR $s.scope!=$target.value.scope
           OR array::sort($s.projects)!=array::sort($target.value.projects) {THROW 'daily forbidden'};
        UPDATE ONLY $sr SET fence=(fence ?? 0)+1;
        // Serialize this reminder with publication/revocation using the same grant fence as publish.
        // A concurrent grant update cannot create an unauthorized target or erase a new reminder.
        UPDATE ONLY $grantId SET dualFence=(dualFence ?? 0)+1;
        LET $marker=$target.marker;
        UPSERT ONLY $marker CONTENT object::extend($target.value,{requestedAt:$stamp});
      };
      CREATE ONLY $event CONTENT {kind:'dual_daily_request_event',action:'requested',actor:$actor,tenantId:$tenant,requestId:$requestId,date:$date,
        targetCount:array::len($targets),targets:$targets.map(|$t|{coordinatorSub:$t.value.coordinatorSub,coordinatorId:$t.value.coordinatorId,scope:$t.value.scope}),at:$stamp};
      CREATE ONLY $receipt CONTENT {kind:'dual_daily_request_receipt',tenantId:$tenant,digest:$signature,result:$result};
    };
    RETURN {dailyReceipt:$prior.result ?? $result};
    COMMIT;`;
  const vars={receipt,requestId,date,signature,targets:rows,actor,tenant,registration:MCP_PRINCIPALS_RECORD,event:new RecordId('audit','dual-daily-request:'+requestId)};
  for(let attempt=0;attempt<2;attempt++){
    try{return findResult<{dailyReceipt:Input}>(await db.query<unknown[]>(sql,vars),'dailyReceipt').dailyReceipt;}
    catch(e){
      const m=e instanceof Error?e.message:'';
      if(m.includes('daily forbidden'))return denied();
      if(m.includes('daily conflict'))return conflict();
      if(/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict|already exists/i.test(m)){
        if(!attempt)continue;return conflict();
      }
      throw e;
    }
  }
  return conflict();
}
async function ownerRequests(db:Surreal,input:Input,tenant:string){
  exact(input,['action','limit','after']);
  const limit=pageSize(input.limit),tag=sha256Hex('pending-daily-requests:'+tenant).slice(0,16);
  let cursorDate:string|undefined,cursorMarker:string|undefined;
  if(input.after!==undefined){
    const x=decode(input.after);if(x.length!==3||!reportKey.test(x[1]!)||x[2]!==tag)return fail('after');
    cursorDate=day(x[0]);cursorMarker=x[1];
  }
  const result=await db.query<unknown[]>(`BEGIN;
    RETURN {
      pending:(SELECT markerId,requestId,date,requestedAt,state,coordinatorSub,coordinatorId,scope,note FROM $rows
        WHERE kind='dual_daily_request' AND tenantId=$tenant AND state='pending'
        ${cursorDate?'AND (date<$cursorDate OR (date=$cursorDate AND markerId>$cursorMarker))':''}
        ORDER BY date DESC,markerId ASC LIMIT $limit),
      count:(SELECT count() AS n FROM $rows WHERE kind='dual_daily_request' AND tenantId=$tenant AND state='pending' GROUP ALL)
    };
    COMMIT;`,{rows:requestRange,tenant,limit:limit+1,cursorDate,cursorMarker});
  const {pending,count}=findResult<{pending:Reminder[];count:Array<{n:number}>}>(result,'pending');
  const page=pending.slice(0,limit),names=await namesOf(db,page,tenant),{targets,truncated}=await coordinatorTargets(db,tenant);
  const last=page.at(-1);
  return {
    pendingRequests:page.map(row=>({requestId:row.requestId,markerId:row.markerId,date:row.date,requestedAt:row.requestedAt,state:'pending' as const,
      coordinatorSub:row.coordinatorSub,coordinatorId:row.coordinatorId??'default',scope:row.scope,coordinatorLabel:safe(names.get(row.coordinatorSub)?.label),coordinatorIdentityKey:safe(names.get(row.coordinatorSub)?.identityKey),
      ...(row.note?{note:safe(row.note)}:{})})),
    pendingCount:Number(count?.[0]?.n??0),
    coordinators:[...new Map(targets.map(t=>[t.sub,{sub:t.sub,label:safe(t.label),identityKey:safe(t.identityKey)}])).values()],
    activeSeats:targets.map(({sub,coordinatorId,scope})=>({coordinatorSub:sub,coordinatorId,scope})),
    ...(truncated?{coordinatorsTruncated:true}:{}),
    ...(pending.length>limit&&last?{nextCursor:encode([last.date,last.markerId,tag].join('|'))}:{})
  };
}
