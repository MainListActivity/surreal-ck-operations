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
type DailyStatKey=typeof dailyStatLabels[number][0];
export type DailyStats=Partial<Record<DailyStatKey,number>>;
export interface DailyRow {
  reportId:string;date:string;project?:string;coordinatorSub:string;coordinatorLabel?:string;coordinatorIdentityKey?:string;
  title:string;version:number;stats?:DailyStats;updatedAt:string;taskCount:number;
}
export interface DailyRevision {version:number;title:string;updatedAt:string}
export interface DailyTask {taskId:string;title?:string;project?:string;state?:string;version?:number}
export interface DailyReport extends DailyRow {reportMarkdown:string;taskIds:string[];tasks?:DailyTask[];createdAt?:string}
export interface DailyList {reports:DailyRow[];nextCursor?:string}
export interface DailyDetail {report:DailyReport;revisions:DailyRevision[];nextCursor?:string}
/** Optional statistics are an authored snapshot; absent/invalid numbers are not zero. */
export function dailyStatEntries(stats:DailyStats|undefined) {
  return dailyStatLabels.map(([key,label])=>{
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
export const DAILY_REPORT_REQUEST_PAGE_LIMIT=20;
export const DAILY_REPORT_REQUEST_NOTE_MAX=200;
export interface DailyCoordinatorOption {sub:string;label?:string;identityKey?:string}
export interface DailyPendingRequest {
  requestId:string;date:string;requestedAt:string;state:'pending'|'fulfilled';
  coordinatorSub:string;coordinatorLabel?:string;coordinatorIdentityKey?:string;note?:string;
}
export interface DailyRequestPage {
  pendingRequests:DailyPendingRequest[];pendingCount:number;coordinators:DailyCoordinatorOption[];nextCursor?:string;
}
export interface DailyRequestDraft {date:string;coordinatorSub:string;note:string}
export interface DailyRequestReceipt {requestId:string;date:string;requestedAt:string;targetCount:number}
/** Timezone is explicit; a US/UTC browser still requests today's Beijing report. */
export function beijingReportDate(now:Date=new Date()):string{
  const pieces=Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  return ['year','month','day'].map(k=>pieces.find(p=>p.type===k)?.value??'').join('-');
}
export function requestDraftError(draft:DailyRequestDraft):string{
  if(!validDailyDate(draft.date))return '请选择有效的日报日期。';
  if(draft.coordinatorSub.trim()&&!/^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}$/.test(draft.coordinatorSub.trim()))return '请输入合法的协调者标识。';
  if(Array.from(draft.note).length>DAILY_REPORT_REQUEST_NOTE_MAX)return '备注不得超过 200 字。';
  return '';
}
/** No publication/body/stats fields: only request that the selected coordinator(s) update. */
export function dailyRequestArgs(draft:DailyRequestDraft,requestKey:string):Record<string,string>{
  if(requestDraftError(draft))throw new Error('日报催报参数无效');
  const target=draft.coordinatorSub.trim(),note=draft.note.trim();
  return {date:draft.date,...(target?{coordinatorSub:target}:{}),...(note?{note}:{}),requestKey};
}
export function dailyRequestListArgs():Record<string,unknown>{return {action:'requests',limit:DAILY_REPORT_REQUEST_PAGE_LIMIT};}
/** The latest server projection supersedes the prior view; fulfilled entries
 * never count as pending. Overlapping pagination cannot duplicate markers. */
export function pendingRequestsOf(pages:readonly DailyRequestPage[]):DailyPendingRequest[]{
  const map=new Map<string,DailyPendingRequest>();
  for(const page of pages)for(const row of page.pendingRequests??[]){
    const key=JSON.stringify([row.requestId,row.coordinatorSub]);
    if(!map.has(key))map.set(key,row);
  }
  return [...map.values()].filter(row=>row.state==='pending');
}
