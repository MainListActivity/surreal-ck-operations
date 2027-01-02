/**
 * Read-only compatibility for historical coordinator/seat archives. New writes
 * always go through the independently authorized tenant journal, never a seat.
 */
import {BoundExcluded,BoundIncluded,RecordId,RecordIdRange,type Surreal} from 'surrealdb';
import {z} from 'zod';
import {CompanyError} from './core-errors.ts';
import type {DualActor} from './dual-queue.ts';
import {dualDisplayText} from './dual-display-text.ts';
import {dualCoordinatorId as seatKey,resolveDualSeat} from './dual-seats.ts';
import {MCP_PRINCIPALS_RECORD} from './mcp-principals.ts';
import type {McpScenarioScope} from './mcp-scopes.ts';
import {sha256Hex} from './sha256.ts';
import {DAILY_MAX_TASKS,DAILY_STATS,tenantDailyReport} from './tenant-daily-report.ts';
import {dailyReporterBinding} from './daily-reporter.ts';

type Input = Record<string,unknown>;
type Stats=Record<string,number>;
const token = /^[A-Za-z0-9_.:-]{1,128}$/;
const reportKey = /^[a-f0-9]{64}$/;
const range=(table:string,prefix:string)=>new RecordIdRange(table,new BoundIncluded(prefix+':'),new BoundExcluded(prefix+';'));
const journalRange=range('company_meta','dual:daily');
type SeatKey={sub:string;tenantId:string;scope:McpScenarioScope;coordinatorId:string};
const storedSeat=(s:string)=>s==='default'?undefined:s;
const taskRef=(id:string)=>new RecordId('company_meta','dual:task:'+id);
const headRef=(id:string)=>new RecordId('company_meta','dual:daily:'+id);
const revRef=(id:string,v:number)=>new RecordId('audit','dual-daily:'+id+':'+String(v).padStart(10,'0'));
const fail=(field:string):never=>{throw new CompanyError('invalid',field+' 无效');};
const denied=():never=>{throw new CompanyError('forbidden','不在本次主笔能力或历史席位的只读授权范围');};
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
const statsInput=z.object(Object.fromEntries(DAILY_STATS.map(key=>[key,z.number().int().nonnegative()]))).strict();
export const dailyReportInput=z.object({
  action:z.enum(['collect','publish','list','get']),
  coordinatorId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/).optional().describe('普通协调者读取历史席位时指定；独立主笔无需席位'),
  idempotencyKey:z.string().max(128).optional().describe('由 daily_report.due 或老板手动更新签发的窗口编号；与发布请求幂等键不同'),
  date:z.string().optional(),windowStart:z.string().optional(),windowEnd:z.string().optional(),project:z.string().max(128).optional(),
  title:z.string().max(200).optional(),reportMarkdown:z.string().max(60000).optional(),taskIds:z.array(z.string().max(128)).max(DAILY_MAX_TASKS).optional(),
  stats:statsInput.optional(),requestKey:z.string().max(128).optional(),expectedVersion:z.number().int().nonnegative().optional(),
  dateFrom:z.string().optional(),dateTo:z.string().optional(),keyword:z.string().max(200).optional(),reportId:z.string().optional(),
  version:z.number().int().positive().optional(),after:z.string().max(320).optional(),limit:z.number().int().min(1).max(50).optional(),
}).strict();
interface Authority extends SeatKey {sid:string;projects:string[];tokenExp?:number}
async function authority(db:Surreal,actor:DualActor,id:string,allowEmpty=false):Promise<Authority>{
  if(actor.identity!=='coordinator'||(actor.coordinatorId!==undefined&&actor.coordinatorId!==id))return denied();
  const seat=await resolveDualSeat(db,actor,{coordinatorId:id});
  if(!seat.projects.length&&!allowEmpty)return denied();
  return {sub:actor.sub,sid:actor.sessionId,scope:seat.scope,tenantId:seat.tenantId,projects:seat.projects,coordinatorId:id,tokenExp:actor.tokenExp};
}
const authVars=(a:Authority)=>({sub:a.sub,tenant:a.tenantId,scope:a.scope,projects:a.projects,seatId:storedSeat(a.coordinatorId)});
const authPredicate="coordinatorSub=$sub AND tenantId=$tenant AND scope=$scope AND coordinatorId=$seatId";
const reportPredicate="kind='dual_daily_report' AND reportKind=NONE AND "+authPredicate+" AND array::len(array::intersect(projects,$projects))=array::len(projects)";
const ownedProjects=(a:Authority,wanted:string[])=>wanted.every(x=>a.projects.includes(x));
const safe=(v:unknown)=>typeof v==='string'?dualDisplayText(v):undefined;
type ArchivedTask={taskId:string;project:string;title:string;state:string;resolution?:string;version:number;latestAction:string;latestAt:string};
type ProjectSummary={project:string;stats:Stats;stateCounts:Stats;taskIds:string[]};
interface Daily {
  kind:'dual_daily_report'|'dual_daily_revision';reportKind?:'tenant';reporterSub?:string;stateCounts?:Stats;byProject?:ProjectSummary[];tasks?:ArchivedTask[];coordinatorId?:string;reportId:string;date:string;coordinatorSub:string;tenantId:string;scope:McpScenarioScope;
  project?:string;projects:string[];version:number;title:string;reportMarkdown:string;taskIds:string[];stats:Stats;
  statsSource?:'coordinator'|'database';createdAt:string;updatedAt:string;generatedAt?:string;windowStart?:string;windowEnd?:string;windowHours?:number;
}
const headOwned=(a:Authority,row:Daily)=>row.reportKind===undefined&&row.coordinatorSub===a.sub&&row.tenantId===a.tenantId&&row.scope===a.scope&&row.coordinatorId===storedSeat(a.coordinatorId)&&
  Array.isArray(row.projects)&&ownedProjects(a,row.projects);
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
const listProjection='reportKind,reporterSub,reportId,date,coordinatorSub,coordinatorId,tenantId,scope,project,projects,version,title,stats,statsSource,createdAt,updatedAt,generatedAt,windowStart,windowEnd,windowHours,array::len(taskIds) AS taskCount';
type Name={sub:string;label?:string;identityKey?:string};
async function namesOf(db:Surreal,rows:readonly {coordinatorSub:string}[],tenant:string){
  const [p]=await db.query<[Name[]]>(`RETURN ((SELECT VALUE principals FROM ONLY $ref) ?? []).filter(|$p| $p.sub IN $subjects AND $p.cloudAgent.tenantId=$tenant)
      .map(|$p| {sub:$p.sub,label:$p.label,identityKey:$p.cloudAgent.identityKey});`,
      {ref:MCP_PRINCIPALS_RECORD,tenant,subjects:[...new Set(rows.map(x=>x.coordinatorSub).filter(v=>typeof v==='string'))]});
  return new Map((p??[]).map(x=>[x.sub,x]));
}
const displayStats=(v:unknown)=>Object.fromEntries([...DAILY_STATS,'lease_expired','stale_queued'].flatMap(k=>{
  const n=v&&typeof v==='object'?(v as Input)[k]:undefined;return typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?[[k,n]]:[];
}));
function rowView(row:ListRow,person?:Name){
  const author=row.reportKind==='tenant'?{reportKind:row.reportKind,projects:row.projects}:
      {reportKind:'legacy',coordinatorSub:row.coordinatorSub,coordinatorId:row.coordinatorId??'default',scope:row.scope,
       coordinatorLabel:safe(person?.label),coordinatorIdentityKey:safe(person?.identityKey),project:row.project};
  return {reportId:row.reportId,date:row.date,...author,version:row.version,title:safe(row.title),stats:displayStats(row.stats),statsSource:row.statsSource,
    updatedAt:row.updatedAt,generatedAt:row.generatedAt,windowStart:row.windowStart,windowEnd:row.windowEnd,windowHours:row.windowHours,taskCount:row.taskCount};
}
async function list(db:Surreal,input:Input,tenant:string,a?:Authority,tenantReportOnly=false){
  exact(input,['action','date','dateFrom','dateTo','project','coordinatorSub','coordinatorId','keyword','after','limit']);
  const limit=pageSize(input.limit),dateFrom=input.date!==undefined?day(input.date):input.dateFrom!==undefined?day(input.dateFrom):undefined,
    dateTo=input.date!==undefined?day(input.date):input.dateTo!==undefined?day(input.dateTo):undefined,
    project=optKey(input.project,'project'),coordinator=optionalText(input.coordinatorSub,'coordinatorSub',128),
    ownerSeat=input.coordinatorId===undefined?undefined:seatKey(input.coordinatorId),
    keyword=optionalText(input.keyword,'keyword',200)?.toLowerCase();
  if(a&&coordinator!==undefined)return denied();
  if(dateFrom&&dateTo&&dateFrom>dateTo)return fail('date range');
  if(project&&a&&!a.projects.includes(project))return denied();
  const sig=sha256Hex(JSON.stringify([a?.sub??(tenantReportOnly?'reporter':''),tenant,a?.scope??'',a?.coordinatorId??ownerSeat??'',dateFrom??'',dateTo??'',project??'',coordinator??'',keyword??''])).slice(0,16);
  let cursorDate:string|undefined,cursorId:string|undefined;
  if(input.after!==undefined){const x=decode(input.after);if(x.length!==3||!reportKey.test(x[1]!)||x[2]!==sig)return fail('after');cursorDate=day(x[0]);cursorId=x[1];}
  const where=[a?reportPredicate:"kind='dual_daily_report' AND tenantId=$tenant"];
  if(tenantReportOnly)where.push("reportKind='tenant'");
  if(dateFrom)where.push('date >= $dateFrom');
  if(dateTo)where.push('date <= $dateTo');
  if(project)where.push("(project=$project OR (reportKind='tenant' AND $project IN projects))");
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
async function get(db:Surreal,input:Input,tenant:string,a?:Authority,tenantReportOnly=false){
  exact(input,['action','reportId','version','after','limit']);
  const id=input.reportId;if(typeof id!=='string'||!reportKey.test(id))return fail('reportId');
  const version=input.version,limit=pageSize(input.limit);
  if(version!==undefined&&(typeof version!=='number'||!Number.isSafeInteger(version)||version<1||version>9999999999))return fail('version');
  const head=await db.select<Daily>(headRef(id));if(!head||head.kind!=='dual_daily_report'||head.reportId!==id||head.tenantId!==tenant||(tenantReportOnly&&head.reportKind!=='tenant')||(a&&!headOwned(a,head)))return denied();
  const chosen=version===undefined||version===head.version?head:await db.select<Daily>(revRef(id,version));
  if(!chosen||chosen.reportId!==id||chosen.tenantId!==tenant||chosen.reportKind!==head.reportKind||chosen.date!==head.date||
    (version!==undefined&&chosen.version!==version)||chosen.kind!==(chosen===head?'dual_daily_report':'dual_daily_revision')||
    (chosen.reportKind!=='tenant'&&(chosen.coordinatorSub!==head.coordinatorSub||chosen.coordinatorId!==head.coordinatorId||chosen.scope!==head.scope))||(a&&!headOwned(a,chosen)))return denied();
  let last:number|undefined;
  const sig=sha256Hex(JSON.stringify([id,tenant,a?.sub??'',a?.coordinatorId??'',a?.scope??''])).slice(0,16);
  if(input.after!==undefined){const x=decode(input.after);last=Number(x[0]);if(x.length!==2||!Number.isSafeInteger(last)||last<1||x[1]!==sig)return fail('after');}
  const [revisions,tasks]=await db.query<[{version:number;title:string;updatedAt:string}[],{taskId:string;title:string;project:string;state:string;version:number}[]]>(`
    SELECT version,title,updatedAt,generatedAt,windowStart,windowEnd,windowHours FROM $history WHERE kind='dual_daily_revision' AND reportId=$rid
      AND ${chosen.reportKind==='tenant'?"reportKind='tenant' AND tenantId=$tenant":authPredicate} ${a?' AND array::len(array::intersect(projects,$projects))=array::len(projects)':''}
      ${last?"AND version<$last":''} ORDER BY version DESC LIMIT $limit;
    SELECT taskId,title,project,state,version FROM $taskRefs WHERE kind='dual_task' AND ${authPredicate}
      AND project IN $allowedProjects;
  `,{...(a?authVars(a):{}),history:range('audit','dual-daily:'+id),rid:id,last,limit:limit+1,taskRefs:chosen.reportKind==='tenant'?[]:chosen.taskIds.map(taskRef),
    sub:chosen.coordinatorSub,tenant:chosen.tenantId,scope:chosen.scope,seatId:chosen.coordinatorId,allowedProjects:a?a.projects:chosen.projects});
  const names=await namesOf(db,[chosen],tenant),history=revisions.slice(0,limit);
  const allowed=new Set(tasks.map(t=>t.taskId));
  return {report:{...rowView({...chosen,taskCount:chosen.taskIds.length},names.get(chosen.coordinatorSub)),reportMarkdown:safe(chosen.reportMarkdown),
      createdAt:chosen.createdAt,taskIds:a?chosen.taskIds.filter(taskId=>allowed.has(taskId)):chosen.taskIds,...(chosen.reportKind==='tenant'?{byProject:chosen.byProject,stateCounts:chosen.stateCounts,tasks:(chosen.tasks??[]).map(t=>({taskId:t.taskId,title:safe(t.title),project:t.project,state:t.state,resolution:t.resolution,version:t.version,latestAction:t.latestAction,latestAt:t.latestAt}))}:
        {tasks:tasks.map(t=>({...t,title:safe(t.title)}))})},
    revisions:history.map(r=>({...r,title:safe(r.title)})),...(revisions.length>limit&&history.length?{nextCursor:encode([history[history.length-1]!.version,sig].join('|'))}:{})};
}
export async function dailyReport(db:Surreal,actor:DualActor,input:Input){
  const {coordinatorId,...args}=input;
  if(actor.identity==='executor'){
    if(coordinatorId!==undefined)return denied();
    if(args.action==='collect'||args.action==='publish')return tenantDailyReport(db,actor,args);
    const binding=await dailyReporterBinding(db,actor);if(!binding||!actor.tenantId)return denied();
    const result=await (args.action==='list'?list(db,args,actor.tenantId,undefined,true):args.action==='get'?get(db,args,actor.tenantId,undefined,true):fail('action'));
    if((await dailyReporterBinding(db,actor))?.revision!==binding.revision)return denied();
    return result;
  }
  const id=seatKey(coordinatorId),a=await authority(db,actor,id);
  const result=await (args.action==='list'?list(db,args,a.tenantId,a):args.action==='get'?get(db,args,a.tenantId,a):denied());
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
  if(input.action==='get')return get(db,input,tenant);
  if(input.action===undefined||input.action==='list')return list(db,input,tenant);
  return fail('action');
}
