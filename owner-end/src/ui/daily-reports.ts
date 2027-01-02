/** Read-only daily report page query/ordering helpers. All counts come from the
 * server projection, never extrapolated from a partial page. */
export interface DailyFilters {
  dateFrom: string; dateTo: string; coordinatorSub: string; project: string; keyword: string;
}
export function dailyFiltersOf(params: Record<string,string>): DailyFilters {
  return {dateFrom:params.dateFrom??'',dateTo:params.dateTo??'',coordinatorSub:params.coordinatorSub??'',project:params.project??'',keyword:params.keyword??''};
}
export function dailyFilterArgs(filters: DailyFilters): Record<string,string> {
  const args:Record<string,string>={};
  for(const key of ['dateFrom','dateTo','coordinatorSub','project','keyword'] as const){
    const value=filters[key];if(value.trim())args[key]=value.trim();
  }
  return args;
}
export function validDailyDate(value:string):boolean{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const parsed=new Date(value+'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
}
export function dailyFilterError(filters:DailyFilters):string{
  if((filters.dateFrom&&!validDailyDate(filters.dateFrom))||(filters.dateTo&&!validDailyDate(filters.dateTo)))return '请选择有效的起止日期。';
  if(filters.dateFrom&&filters.dateTo&&filters.dateFrom>filters.dateTo)return '开始日期不能晚于结束日期。';
  return '';
}
export function uniqueReportRows<T extends{reportId:string}>(pages:readonly{reports:readonly T[]}[]):T[]{
  const map=new Map<string,T>();
  for(const page of pages)for(const row of page.reports)if(!map.has(row.reportId))map.set(row.reportId,row);
  return [...map.values()];
}
export function orderedRevisions<T extends{version:number}>(pages:readonly{revisions:readonly T[]}[]):T[]{
  const map=new Map<number,T>();
  for(const page of pages)for(const row of page.revisions)if(!map.has(row.version))map.set(row.version,row);
  return [...map.values()].sort((a,b)=>a.version-b.version);
}

export const dailyStatLabels = [
  ['created','新建'],['dispatched','派发'],['claimed','认领'],['blocked','受阻'],
  ['awaiting_reply','待回复'],['done','结案'],['reworked','返工'],['lease_expired','租约到期'],['stale_queued','排队滞留'],
] as const;
const companyStatLabels = [
  ['created','新建'],['dispatched','派发'],['claimed','认领'],['blocked','阻塞'],['supplement','补充'],
  ['awaiting_reply','交卷待回复'],['reworked','退回重做'],['next','下一指令'],['done','验收通过'],['owner_cancel','老板取消'],
] as const;
type DailyStatKey=typeof dailyStatLabels[number][0]|typeof companyStatLabels[number][0];
export type DailyStats=Partial<Record<DailyStatKey,number>>;
export interface DailyWindow { generatedAt?:string;windowStart?:string;windowEnd?:string;windowHours?:number }
export interface DailyRow extends DailyWindow {
  reportId:string;reportKind?:'tenant'|'legacy';date:string;projects?:string[];project?:string;coordinatorId?:string;clientKind?:string;coordinatorSub?:string;coordinatorLabel?:string;coordinatorIdentityKey?:string;
  title:string;version:number;stats?:DailyStats;updatedAt:string;taskCount:number;
}
export interface DailyRevision extends DailyWindow {version:number;title:string;updatedAt:string}
export type DailyStates=Partial<Record<'open'|'queued'|'claimed'|'blocked'|'awaiting_reply'|'done'|'cancelled',number>>;
export interface DailyTask {taskId:string;title?:string;project?:string;state?:string;resolution?:string;version?:number;latestAt?:string;latestAction?:string}
export interface DailyProject {project:string;stats:DailyStats;stateCounts?:DailyStates;taskIds:string[]}
export interface DailyReport extends DailyRow {reportMarkdown:string;taskIds:string[];tasks?:DailyTask[];stateCounts?:DailyStates;byProject?:DailyProject[];createdAt?:string}
export interface DailyList {reports:DailyRow[];nextCursor?:string}
export interface DailyDetail {report:DailyReport;revisions:DailyRevision[];nextCursor?:string}
/** Optional statistics are an authored snapshot; absent/invalid numbers are not zero. */
export function dailyStatEntries(stats:DailyStats|undefined,companyReport=false) {
  return (companyReport?companyStatLabels:dailyStatLabels).map(([key,label])=>{
    const count=stats?.[key];
    return {key,label,count:typeof count==='number'&&Number.isSafeInteger(count)&&count>=0?count:undefined};
  });
}
export const DAILY_PAGE_LIMIT=20;
export function parseDailyVersion(raw?:string):number|undefined{
  if(!raw||!/^[1-9]\d*$/.test(raw))return undefined;
  const n=Number(raw);return Number.isSafeInteger(n)?n:undefined;
}
export function dailyListArgs(filters:DailyFilters):Record<string,unknown>{
  return {action:'list',...dailyFilterArgs(filters),limit:DAILY_PAGE_LIMIT};
}
export function dailyDetailArgs(reportId:string,version?:number):Record<string,unknown>{
  return {action:'get',reportId,...(version===undefined?{}:{version}),limit:DAILY_PAGE_LIMIT};
}
/** Task membership is the stored taskIds, not any extra row returned by a projection. */
export function reportTasks(report:DailyReport):DailyTask[]{
  const known=new Map((report.tasks??[]).map(row=>[row.taskId,row]));
  return [...new Set(report.taskIds??[])].map(taskId=>known.get(taskId)??{taskId});
}

export const DAILY_REPORT_REQUEST_CMD='mcp.daily_report.request';
export interface DailyCoordinatorOption {sub:string;label?:string;identityKey?:string}
export interface DailyPendingRequest {
  requestId:string;date:string;requestedAt:string;state:'pending'|'fulfilled';
  coordinatorSub:string;coordinatorId?:string;coordinatorLabel?:string;coordinatorIdentityKey?:string;note?:string;
}
export interface DailyRequestPage {
  items?:DailyRequestReceipt[];pendingRequests?:DailyPendingRequest[];pendingCount?:number;nextCursor?:string;
}
export interface DailyRequestReceipt {
  status:'no_reporter'|'quiet'|'pending'|'delivered'|'archived'; date:string;windowStart:string;windowEnd:string;idempotencyKey?:string;
}
export function dailyRequestArgs(requestKey:string):{requestKey:string}{return {requestKey};}
export const dailyRequestStatusLabels = {
  no_reporter:'尚未配置日报主笔，未发送通知。', quiet:'过去 24 小时没有协调业务活动，不写空报，也不通知主笔。',
  pending:'主笔通知待送达，尚未确认送达或发布。', delivered:'已有接收端确认收到通知，尚不代表日报已发布。',
  archived:'日报已归档，可在日报列表查看。',
} as const;
export function isDailyRequestReceipt(r:unknown):r is DailyRequestReceipt {
  if(!r||typeof r!=='object')return false;
  const data=r as Partial<DailyRequestReceipt>;
  return typeof data.status==='string'&&Object.hasOwn(dailyRequestStatusLabels,data.status)&&typeof data.date==='string'&&
    validDailyDate(data.date)&&typeof data.windowStart==='string'&&typeof data.windowEnd==='string'&&
    Date.parse(data.windowEnd)-Date.parse(data.windowStart)===86400000;
}
export function dailyRequestListArgs():Record<string,unknown>{return {action:'requests'};}
/** The latest server projection supersedes the prior view; fulfilled entries
 * never count as pending. Overlapping pagination cannot duplicate markers. */
export function pendingRequestsOf(pages:readonly DailyRequestPage[]):DailyPendingRequest[]{
  const map=new Map<string,DailyPendingRequest>();
  for(const page of pages)for(const row of page.pendingRequests??[]){
    const key=JSON.stringify([row.requestId,row.coordinatorSub,row.coordinatorId??'default']);
    if(!map.has(key))map.set(key,row);
  }
  return [...map.values()].filter(row=>row.state==='pending');
}
