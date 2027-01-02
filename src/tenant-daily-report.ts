/** Tenant-wide daily journal. The report contains server-derived facts, never a task transition. */
import {BoundExcluded,BoundIncluded,RecordId,RecordIdRange,type Surreal} from 'surrealdb';
import type {DualActor} from './dual-queue.ts';
import {CompanyError} from './core-errors.ts';
import {dailyReporterBinding,dailyReporterWriteGuard} from './daily-reporter.ts';
import {dailyJournalRef,dailyReportWindow,readTenantDueWindow} from './daily-report-clock.ts';
import {dailySafeProse,dualDisplayText} from './dual-display-text.ts';
import {sha256Hex} from './sha256.ts';
import {isoDateTimeOf} from './iso-time.ts';

type Args=Record<string,unknown>;
const eventActions={owner_open:'created',coordinator_open:'created',dispatch:'dispatched',claim:'claimed',block:'blocked',report:'awaiting_reply',
  rework:'reworked',next:'next',supplement:'supplement',accept:'done',owner_cancel:'owner_cancel'} as const;
export const DAILY_ACTIVITY_ACTIONS=Object.keys(eventActions);
export const DAILY_STATS=Array.from(new Set(Object.values(eventActions)));
type DailyStats=Record<typeof DAILY_STATS[number],number>;
export const DAILY_MAX_TASKS=1000;
const MAX_GROUPS=DAILY_MAX_TASKS*DAILY_ACTIVITY_ACTIONS.length;
const range=(table:string,prefix:string)=>new RecordIdRange(table,new BoundIncluded(prefix+':'),new BoundExcluded(prefix+';'));
const audit=range('audit','dual');
const denied=():never=>{throw new CompanyError('forbidden','日报主笔能力未授权或已变更');};
const invalid=(msg:string):never=>{throw new CompanyError('invalid',msg);};
const conflict=():never=>{throw new CompanyError('conflict','日报、事实或本次请求已变化，请重新采集');};
const unknown=():never=>{throw new CompanyError('unavailable','无法完整核实本次日报事实');};
const k=(v:unknown,field:string)=>typeof v==='string'&&/^[\w.:-]{1,128}$/.test(v)?v:invalid(field+' 无效');
const exact=(a:Args,allowed:string[])=>{if(Object.keys(a).some(k=>!allowed.includes(k)))invalid('不支持此日报参数');};
const head=(id:string)=>new RecordId('company_meta','dual:daily:'+id);
const revision=(id:string,v:number)=>new RecordId('audit','dual-daily:'+id+':'+String(v).padStart(10,'0'));
const idOf=(tenant:string,date:string)=>sha256Hex(JSON.stringify(['tenant-daily-v1',tenant,date]));
const pred="kind='dual_event' AND tenantId=$reportTenant AND action IN $dailyActions AND <datetime>at >= <datetime>$windowStart AND <datetime>at < <datetime>$windowEnd";
const activityArgs=(tenant:string,start:string,end:string)=>({reportTenant:tenant,dailyEvents:audit,dailyActions:DAILY_ACTIVITY_ACTIONS,windowStart:start,windowEnd:end});
export async function tenantHasDailyActivity(db:Surreal,tenantId:string,windowStart:string,windowEnd:string):Promise<boolean>{
  if(!tenantId||!isoDateTimeOf(windowStart)||!isoDateTimeOf(windowEnd)||Date.parse(windowStart)>=Date.parse(windowEnd))return invalid('日报窗口无效');
  const [row]=await db.query<[string[]]>(`SELECT VALUE taskId FROM $dailyEvents WHERE ${pred} LIMIT 1;`,activityArgs(tenantId,windowStart,windowEnd));
  if(!Array.isArray(row))return unknown();return row.length===1;
}
interface CountRow {project:string;action:keyof typeof eventActions;n:number}
interface Mark {project:string;taskId:string;latestVersion:number}
interface Row {project:string;taskId:string;title:string;version:number;state:string;resolution?:string}
interface Latest {project:string;taskId:string;version:number;action:keyof typeof eventActions;at:string}
interface Snapshot {groups:CountRow[];marks:Mark[];records:Row[];latest:Latest[]}
interface Stamp {date:string;windowStart:string;windowEnd:string;mode:'scheduled'|'manual';expiresAt:string}
const groupSql=`LET $fact_groups=SELECT project,action,count() AS n FROM $dailyEvents WHERE ${pred} GROUP BY project,action ORDER BY project,action LIMIT ${MAX_GROUPS+1};
  LET $fact_marks=SELECT project,taskId,math::max(version) AS latestVersion FROM $dailyEvents WHERE ${pred} GROUP BY project,taskId ORDER BY taskId,project LIMIT ${DAILY_MAX_TASKS+1};
  IF array::len($fact_groups)>${MAX_GROUPS} OR array::len($fact_marks)>${DAILY_MAX_TASKS} { THROW 'daily capacity'; };`;
const rowsSql=`LET $fact_records=SELECT taskId,title,project,state,resolution,version FROM $factTaskRefs WHERE kind='dual_task' AND tenantId=$reportTenant ORDER BY taskId,project;
  LET $fact_latest=SELECT taskId,project,action,version,<string><datetime>at AS at FROM $factAuditRefs WHERE ${pred} ORDER BY taskId,project;
`;
function item<T>(results:unknown[],key:string):T{
 const r=results.find(x=>typeof x==='object'&&x!==null&&!Array.isArray(x)&&Object.hasOwn(x,key)) as Record<string,T>|undefined;
 if(!r)return unknown();return r[key]!;
}
const capture=(e:unknown):never=>{
 if(e instanceof CompanyError)throw e;
 const m=e instanceof Error?e.message:'';
 if(m.includes('daily capacity'))throw new CompanyError('limit_reached','活动超出可完整归档的单窗容量；未生成截断的日报');
 if(m.includes('daily forbidden')||m.includes('reporter forbidden'))return denied();
 if(m.includes('daily conflict')||/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict|already exists/i.test(m))return conflict();
 if(m.includes('daily invalid')||m.includes('due expired'))return invalid('日报窗口未授权或已失效');
 throw e;
};
function refs(marks:Mark[]){
 return {factTaskRefs:marks.map(m=>new RecordId('company_meta','dual:task:'+m.taskId)),factAuditRefs:marks.map(m=>new RecordId('audit','dual:'+m.taskId+':'+String(m.latestVersion).padStart(10,'0')))};
}
async function readFacts(db:Surreal,tenant:string,w:Stamp){
 const params=activityArgs(tenant,w.windowStart,w.windowEnd);
 // Resolve versioned row IDs on the server; compare these marks inside the actual snapshot.
 const first=await db.query<unknown[]>(groupSql+' RETURN {marks:$fact_marks};',params);
 const marks=item<Mark[]>(first,'marks'), ids=refs(marks);
 const result=await db.query<unknown[]>(`BEGIN; ${groupSql} IF $fact_marks!=$seenMarks {THROW 'daily conflict'};
    ${rowsSql} RETURN {facts:{groups:$fact_groups,marks:$fact_marks,records:$fact_records,latest:$fact_latest}}; COMMIT;`,{...params,...ids,seenMarks:marks});
 return item<Snapshot>(result,'facts');
}
const zero=():DailyStats=>Object.fromEntries(DAILY_STATS.map(k=>[k,0])) as DailyStats;
function projected(s:Snapshot){
 const stats=zero(), groups=new Map<string,{project:string;stats:DailyStats;stateCounts:Record<string,number>;taskIds:string[]}>();
 const group=(project:string)=>{if(!groups.has(project))groups.set(project,{project,stats:zero(),stateCounts:{},taskIds:[]});return groups.get(project)!;};
 for(const row of s.groups){const key=eventActions[row.action];if(!key||!Number.isSafeInteger(row.n)||row.n<1)return unknown();stats[key]+=row.n;group(row.project).stats[key]+=row.n;}
 if(s.marks.length!==s.records.length||s.marks.length!==s.latest.length)return unknown();
 const ids=new Set<string>(),stateCounts:Record<string,number>={};
 const tasks=s.marks.map((m,i)=>{
    const t=s.records[i]!,l=s.latest[i]!;
    if(t.taskId!==m.taskId||l.taskId!==m.taskId||t.project!==m.project||l.project!==m.project||l.version!==m.latestVersion||ids.has(t.taskId))return unknown();
    ids.add(t.taskId);
    const p=group(m.project);p.taskIds.push(t.taskId);
    const state=t.state==='done'&&t.resolution==='cancelled'?'cancelled':t.state;
    if(!['open','queued','claimed','blocked','awaiting_reply','done','cancelled'].includes(state))return unknown();
    p.stateCounts[state]=(p.stateCounts[state]??0)+1;stateCounts[state]=(stateCounts[state]??0)+1;
    return {taskId:t.taskId,project:t.project,title:dualDisplayText(t.title??''),state:t.state,...(t.resolution?{resolution:t.resolution}:{}),version:t.version,
      latestAction:l.action,latestAt:isoDateTimeOf(l.at)};
 });
 return {stats,stateCounts,taskIds:[...ids].sort(),tasks,byProject:[...groups.values()].sort((a,b)=>a.project<b.project?-1:a.project>b.project?1:0)};
}
function sameStats(v:unknown,c:DailyStats){
 if(!v||typeof v!=='object'||Array.isArray(v))return false;
 return Object.keys(v).length===DAILY_STATS.length&&DAILY_STATS.every(k=>Object.hasOwn(v,k)&&(v as Args)[k]===c[k]);
}
function canonicalIds(raw:unknown):string[]{
 if(!Array.isArray(raw)||raw.length>DAILY_MAX_TASKS)return invalid('taskIds 无效');
 const items=raw.map(x=>k(x,'taskIds'));if(new Set(items).size!==items.length)return invalid('taskIds 重复');return items.sort();
}
async function boundWindow(db:Surreal,actor:DualActor,b:{revision:number;minuteOfDay:number},input:Args,mustExist:boolean):Promise<Stamp>{
 let w:Stamp;
 if(input.idempotencyKey===undefined){
   if(mustExist)return invalid('publish 需要来自日报通知的 idempotencyKey；不能自行指定归档窗口');
   const [clock]=await db.query<[string]>('RETURN <string>time::now();');
   w={...dailyReportWindow(new Date(clock),b.minuteOfDay,'manual'),mode:'manual'};
 }else{
   const due=await readTenantDueWindow(db,actor.tenantId!,k(input.idempotencyKey,'idempotencyKey'));
   if(!due||due.reporterSub!==actor.sub||due.bindingRevision!==b.revision)return denied();
   w={date:due.date,windowStart:due.windowStart,windowEnd:due.windowEnd,expiresAt:due.expiresAt,mode:due.mode};
 }
 for(const key of ['date','windowStart','windowEnd'] as const)if(input[key]!==undefined&&input[key]!==w[key])return invalid('不接受非本次通知的日期或时间窗');
 return w;
}
export async function tenantDailyReport(db:Surreal,actor:DualActor,input:Args):Promise<Args>{
 const b=await dailyReporterBinding(db,actor);if(!b||!actor.tenantId)return denied();
 const tenant=actor.tenantId;
 const publishing=input.action==='publish';
 if(!publishing&&input.action!=='collect')return invalid('日报动作无效');
 exact(input,['action','idempotencyKey','date','windowStart','windowEnd',...(publishing?['expectedVersion','requestKey','title','reportMarkdown','stats','taskIds']:[])]);
 const ensureLive=async()=>{if((await dailyReporterBinding(db,actor))?.revision!==b.revision)return denied();};
 const expected=input.expectedVersion,title=publishing?dailySafeProse(input.title,'title',200):undefined,reportMarkdown=publishing?dailySafeProse(input.reportMarkdown,'reportMarkdown',60000):undefined;
 const taskIds=publishing?canonicalIds(input.taskIds):undefined;
 if(publishing&&(typeof expected!=='number'||!Number.isSafeInteger(expected)||expected<0||expected>=9_999_999_999))return invalid('expectedVersion 无效');
 if(publishing&&(!input.stats||Object.keys(input.stats as object).length!==DAILY_STATS.length||!DAILY_STATS.every(key=>Number.isSafeInteger((input.stats as Args)[key])&&Number((input.stats as Args)[key])>=0)))return invalid('stats 必须为完整的数据库采集结果');
 const normalizedStats=publishing?Object.fromEntries(DAILY_STATS.map(k=>[k,(input.stats as Args)[k]])):undefined;
 const dueKey=publishing?k(input.idempotencyKey,'idempotencyKey'):undefined;
 // A committed receipt may be returned even after the due window expires, but can
 // never open a fresh archive write or survive revocation/reassignment of the reporter.
 const digest=publishing?sha256Hex(JSON.stringify([tenant,actor.sub,b.revision,dueKey,expected,title,reportMarkdown,normalizedStats,taskIds])):undefined;
 const receipt=publishing?new RecordId('company_meta','tenant:daily:receipt:'+sha256Hex(JSON.stringify([tenant,actor.sub,k(input.requestKey,'requestKey')]))):undefined;
 if(receipt){
   const prior=await db.select<{kind:string;digest:string;result:Args}>(receipt);
   if(prior){
    if(prior.kind!=='tenant_daily_receipt'||prior.digest!==digest)return conflict();
    for(const f of ['date','windowStart','windowEnd'])if(input[f]!==undefined&&input[f]!==prior.result[f])return invalid('与首次提交的窗口不符');
    await ensureLive();return prior.result;
   }
 }
 try{
   const w=await boundWindow(db,actor,b,input,publishing),id=idOf(tenant,w.date);
   const facts=await readFacts(db,tenant,w), output=projected(facts);
   const wh={date:w.date,windowStart:w.windowStart,windowEnd:w.windowEnd,windowHours:24,windowMode:w.mode,timezone:'UTC-08:00'};
   if(!publishing){
     const current=await db.select<{version:number;tenantId:string;reportKind:string}>(head(id));
     if(current&&(current.tenantId!==tenant||current.reportKind!=='tenant'))return conflict();
     await ensureLive();
     return {reportId:id,reportKind:'tenant',...wh,...output,version:current?.version??0,quiet:output.taskIds.length===0,semantics:{
       stats:'窗口内真实业务动作次数；done 只计 accept，owner_cancel 单列。',stateCounts:'仅上述窗口内有业务活动的任务；状态为当前快照，不是日末历史状态。',latestAt:'窗口内最近一次已纳入统计的真实业务动作时间。'}};
   }
   if(!output.taskIds.length)return invalid('静默日不生成空日报');
   if(!sameStats(input.stats,output.stats)||JSON.stringify(taskIds)!==JSON.stringify(output.taskIds))return conflict();
   const version=Number(expected)+1, gate=dailyReporterWriteGuard(actor,b.revision);
   const row={kind:'dual_daily_report',reportKind:'tenant',tenantId:tenant,reporterSub:actor.sub,reportId:id,version,...wh,title,reportMarkdown,
     statsSource:'database',...output,projects:output.byProject.map(p=>p.project)};
   const write=`BEGIN;
     ${gate.sql}
     LET $prior=SELECT * FROM ONLY $receipt;
     IF $prior!=NONE AND $prior.digest!=$digest {THROW 'daily conflict'};
     IF $prior=NONE {
        LET $due=(SELECT * FROM ONLY $dueJournal);
        LET $matched=($due.entries ?? []).filter(|$e| $e.name='daily_report.due' AND $e.key=$dueKey AND $e.data.idempotencyKey=$dueKey AND
          $e.recipient=$dailySubject AND $e.bindingRevision=$dailyExpectedBinding AND $e.data.date=$row.date AND $e.data.mode=$row.windowMode AND
          $e.data.windowStart=$windowStart AND $e.data.windowEnd=$windowEnd AND $e.expiresAt=$validUntil);
        IF $due.kind!='daily_event_log' OR $due.tenantId!=$reportTenant OR array::len($matched)!=1 OR time::now()>=<datetime>$validUntil {THROW 'due expired'};
        IF $matched[0].archivedAt!=NONE {THROW 'daily conflict'};
        ${groupSql} ${rowsSql}
        IF $fact_groups!=$observed.groups OR $fact_marks!=$observed.marks OR $fact_records!=$observed.records OR $fact_latest!=$observed.latest {THROW 'daily conflict'};
        LET $old=SELECT * FROM ONLY $current;
        IF ($old.version ?? 0)!=$expected OR ($old!=NONE AND ($old.kind!='dual_daily_report' OR $old.reportKind!='tenant' OR $old.tenantId!=$reportTenant OR $old.reportId!=$row.reportId)) {THROW 'daily conflict'};
        LET $at=<string>time::now();
        LET $new=object::extend($row,{createdAt:$old.createdAt ?? $at,updatedAt:$at,generatedAt:$at});
        IF $old=NONE { CREATE ONLY $current CONTENT $new; } ELSE { UPDATE ONLY $current CONTENT $new; };
        CREATE ONLY $rev CONTENT object::extend($new,{kind:'dual_daily_revision'});
        -- The notification was satisfied by this committed revision, not merely delivered.
        -- Reassignment and delivery acknowledgments use the same journal CAS.
        UPDATE ONLY $dueJournal SET entries=entries.map(|$e| IF $e.seq=$matched[0].seq AND $e.key=$dueKey AND
          $e.recipient=$dailySubject AND $e.bindingRevision=$dailyExpectedBinding {
            object::extend($e,{archivedAt:$at,archivedVersion:$row.version}) } ELSE {$e}),rev=<string>rand::uuid() RETURN NONE;
        CREATE ONLY $receipt CONTENT {kind:'tenant_daily_receipt',digest:$digest,result:{reportId:$row.reportId,version:$row.version,date:$row.date,updatedAt:$at,windowStart:$windowStart,windowEnd:$windowEnd}};
     };
     RETURN {ack:(SELECT VALUE result FROM ONLY $receipt)}; COMMIT;`;
   const args={...activityArgs(tenant,w.windowStart,w.windowEnd),...refs(facts.marks),...gate.vars,
     expected,dueKey,dueJournal:dailyJournalRef(tenant),validUntil:w.expiresAt,current:head(id),rev:revision(id,version),row,observed:facts,receipt,digest};
   for(let i=0;i<3;i++){
    try{return item<Args>(await db.query<unknown[]>(write,args),'ack');}
    catch(e){const msg=e instanceof Error?e.message:'';if(i<2&&/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict|already exists/i.test(msg))continue;throw e;}
   }
   return conflict();
 }catch(e){return capture(e);}
}
