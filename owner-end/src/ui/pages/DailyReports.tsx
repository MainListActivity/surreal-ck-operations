import { useCallback,useEffect,useRef,useState } from 'preact/hooks';
import { runCommand, outcomeText } from '../api.ts';
import { EmptyState,ErrorState,Field,Loading,PageHeader,timeText } from '../common.tsx';
import { SeatTag } from '../SeatTag.tsx';
import { CoordinationReport } from '../CoordinationReport.tsx';
import { presentText } from '../coordination-report.ts';
import { useLiveRefresh } from '../realtime.ts';
import {
  dailyDetailArgs,dailyFilterArgs,dailyFilterError,dailyFiltersOf,dailyListArgs,dailyStatEntries,
  orderedRevisions,parseDailyVersion,reportTasks,uniqueReportRows,
  DAILY_REPORT_REQUEST_CMD,dailyRequestStatusLabels,dailyRequestArgs,dailyRequestListArgs,pendingRequestsOf,isDailyRequestReceipt,
  type DailyCoordinatorOption,type DailyRequestPage,type DailyRequestReceipt,type DailyReport,type DailyTask,
  type DailyDetail,type DailyFilters,type DailyList,type DailyRow,type DailyStats,type DailyStates,type DailyWindow,
} from '../daily-reports.ts';
import { shortSub,stateNames,actionNames,type TaskState } from '../coordination-tasks.ts';
import { hrefOf,type Route } from '../model.ts';
import { reportWindowText,clientTimeZone,reportLocalText } from '../local-time.ts';

const PAGE='daily-reports' as const, CMD='mcp.daily_report.list';
const refreshIcon=<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M20 10a8 8 0 1 0-1.7 7.1M20 4v6h-6"/></svg>;
function DailyPerson({row}:{row:DailyRow}){
  const name=[row.coordinatorLabel,row.coordinatorIdentityKey].find(v=>v&&v!==row.coordinatorSub);
  return <span class="ct-person">{name&&<span>{presentText(name)}</span>}<code>{presentText(shortSub(row.coordinatorSub))}</code></span>;
}
export function DailyWindowDisplay({row}:{row:DailyWindow}) {
  const window=reportWindowText(row.windowStart,row.windowEnd,row.windowHours);
  return <div class="hint dr-window"><div>生成 {row.generatedAt?timeText(row.generatedAt):"历史记录未提供"}（{clientTimeZone()}）</div><div>统计覆盖窗口：{window??"历史记录未提供完整窗口"}</div></div>;
}
function DailyStatPills({stats,company=false}:{stats?:DailyStats;company?:boolean}){
  return <div class="dr-stats" aria-label="日报记录的任务事实统计">
    {dailyStatEntries(stats,company).map(s=><span key={s.key} class={`dr-stat dr-stat-${s.key}`}>{s.label} <b aria-label={s.count===undefined?'未记录':undefined}>{s.count??'—'}</b></span>)}
  </div>;
}
function DailyStateSnapshot({counts}:{counts?:DailyStates}){
  if(!counts)return null;
  const labels = {open:'待派发',queued:'排队中',claimed:'执行中',blocked:'受阻',awaiting_reply:'待回复',done:'已结案（不含取消）',cancelled:'已取消'} as const;
  return <div class="hint dr-state-snapshot"><p>归档时任务状态（仅含本窗口内有业务活动的任务）</p>
    <div class="dr-stats">{(Object.entries(labels) as [keyof DailyStates,string][]).map(([key,label])=>{
      const n=counts[key];
      return <span key={key} class={'dr-stat dr-state-'+key}>{label} <b>{n===undefined?0:Number.isSafeInteger(n)&&n>=0?n:'—'}</b></span>;
    })}</div></div>;
}

/** Pages are tied to the serialized filter/selection and generation. A stale
 * response or an overlapping cursor may not alter a newer route. */
function useDailyPages<T extends {nextCursor?:string}>(input:Record<string,unknown>,enabled=true,retainOnRefresh=false){
  const key=JSON.stringify(input), serial=useRef(0), inFlight=useRef(false);
  const [state,setState]=useState<{key:string;pages:T[];busy:boolean;error:string}>({key:'',pages:[],busy:false,error:''});
  const read=useCallback(async(append:boolean,cursor?:string)=>{
    if(!enabled||(append&&(inFlight.current||!cursor)))return;
    const generation=++serial.current;inFlight.current=true;
    setState(s=>({key,pages:(append||retainOnRefresh)&&s.key===key?s.pages:[],busy:true,error:''}));
    try{
      const result=await runCommand<T>(CMD,{...JSON.parse(key),...(append?{after:cursor}:{})});
      if(generation!==serial.current)return;
      if(result.kind!=='ok'){setState(s=>({...s,busy:false,error:presentText(outcomeText(result,''))}));return;}
      setState(s=>({key,pages:append?[...s.pages,result.result]:[result.result],busy:false,error:''}));
    }catch{
      if(generation===serial.current)setState(s=>({...s,busy:false,error:'读取日报失败，请重试。'}));
    }finally{if(generation===serial.current)inFlight.current=false;}
  },[key,enabled,retainOnRefresh]);
  useEffect(()=>{void read(false);return()=>{serial.current++;inFlight.current=false;};},[read]);
  const pages=enabled&&state.key===key?state.pages:[],cursor=pages.at(-1)?.nextCursor;
  return {pages,busy:enabled&&(state.busy||state.key!==key),error:enabled&&state.key===key?state.error:'',
    more:()=>read(true,cursor),refresh:()=>read(false),hasMore:!!cursor};
}
const reportLabel=(row:DailyRow)=>row.reportKind==='tenant'?'全公司总日报':'历史席位（只读） · '+presentText(row.project||'综合日报');

function coordinatorText(option:DailyCoordinatorOption):string{
  const name=[option.label,option.identityKey].find(v=>v&&v!==option.sub);
  return (name?presentText(name)+' · ':'')+presentText(shortSub(option.sub));
}
/** Retain the same idempotency key across unknown outcomes, but do not imply
 * a publication receipt simply because the server accepted a refresh request. */
function ManualDailyRefresh({onResult}:{onResult:(s:string)=>void}){
  const [busy,setBusy]=useState(false), inFlight=useRef(false), pendingKey=useRef<string|undefined>(undefined);
  async function send(){
    if(inFlight.current)return;
    inFlight.current=true; setBusy(true);
    try {
      const result=await runCommand<DailyRequestReceipt>(DAILY_REPORT_REQUEST_CMD,dailyRequestArgs(pendingKey.current??=crypto.randomUUID()));
      if(result.kind!=='ok'){onResult(presentText(outcomeText(result,'请求未确认，可重试。')));return;}
      if(!isDailyRequestReceipt(result.result)){onResult('未收到有效的日报回执；重试会使用同一次请求编号。');return;}
      const r=result.result; pendingKey.current=undefined;
      onResult(r.date+' · '+dailyRequestStatusLabels[r.status]);
    }catch{onResult('请求结果未知，重试会使用同一次请求编号。');}
    finally{inFlight.current=false;setBusy(false);}
  }
  return <button type="button" class="primary" disabled={busy} onClick={()=>void send()}>{busy?'正在请求…':'立即更新今日日报'}</button>;
}
export function DailyRequestStatus({data}:{data:ReturnType<typeof useDailyPages<DailyRequestPage>>}){
  const rows=pendingRequestsOf(data.pages),total=data.pages[0]?.pendingCount;
  const current=(data.pages[0]?.items??[]).filter(isDailyRequestReceipt);
  return <section class="panel dr-pending" aria-label="日报催报状态">
    <div class="ct-list-head"><h2>日报更新状态</h2>
      <button type="button" class="ghost tiny" disabled={data.busy} onClick={()=>void data.refresh()}>刷新状态</button></div>
    {data.error&&<ErrorState message={data.error} onRetry={()=>void data.refresh()}/>}
    {data.busy&&!data.pages.length&&<Loading label="正在读取催报状态…" rows={1}/>}
    {!data.busy&&!data.error&&!rows.length&&!current.length&&(total===0||data.pages[0]?.items?.length===0)&&<p class="hint" role="status">当前没有待响应的催报请求。</p>}
    {current.length>0&&<ul class="dr-pending-list">{current.map((r,i)=><li key={r.idempotencyKey??r.date+':'+i}>
      <strong>{r.date}</strong> · {dailyRequestStatusLabels[r.status]}
      <div class="hint">{reportWindowText(r.windowStart,r.windowEnd,24)}</div></li>)}</ul>}
    {rows.length>0&&<>
      <p class="hint" role="status">历史协调席催报记录 {rows.length} / {total??rows.length} 条，不是本次主笔通知。{data.busy?'（刷新中）':''}</p>
      <ul class="dr-pending-list">{rows.map(r=><li key={JSON.stringify([r.requestId,r.coordinatorSub,r.coordinatorId??'default'])}>
        <div><span class="dr-pending-tag">待响应</span><strong>{presentText(r.date)}</strong>
          <span>{coordinatorText({sub:r.coordinatorSub,label:r.coordinatorLabel,identityKey:r.coordinatorIdentityKey})}</span>
          <span>协调席位 <SeatTag row={r}/></span><time>{reportLocalText(r.requestedAt)}</time></div>
        {r.note&&<p>{presentText(r.note)}</p>}
      </li>)}</ul>
    </>}
    {data.hasMore&&<div class="ct-more"><button type="button" disabled={data.busy} onClick={()=>void data.more()}>加载更多催报</button></div>}
  </section>;
}

function DailyIndex({params}:{params:Record<string,string>}){
  const applied=dailyFiltersOf(params),filterKey=JSON.stringify(applied);
  const [draft,setDraft]=useState<DailyFilters>(applied),[validation,setValidation]=useState('');
  useEffect(()=>{setDraft(JSON.parse(filterKey));setValidation('');},[filterKey]);
  const appliedError=dailyFilterError(applied);
  const list=useDailyPages<DailyList>(dailyListArgs(applied),!appliedError);
  const reports=uniqueReportRows(list.pages);
  const [requestNotice,setRequestNotice]=useState('');
  const pendingRequests=useDailyPages<DailyRequestPage>(dailyRequestListArgs(),true,true);
  // Existing company_meta LIVE channel detects owner requests/publish fulfilment.
  // Refresh only the small request projection, never reset already-paged daily reports.
  useLiveRefresh(['company_meta'],()=>pendingRequests.refresh(),!pendingRequests.busy&&((pendingRequests.pages[0]?.pendingCount??0)>0||
    !!pendingRequests.pages[0]?.items?.some(row=>row.status==='pending')));

  const label=(key:keyof DailyFilters,text:string,placeholder:string)=><Field label={text}>
    {key==='dateFrom'||key==='dateTo'? <input type="date" value={draft[key]} onInput={e=>setDraft({...draft,[key]:e.currentTarget.value})}/>:
      <input type="text" maxLength={128} value={draft[key]} placeholder={placeholder} onInput={e=>setDraft({...draft,[key]:e.currentTarget.value})}/>}
  </Field>;
  const submit=(e:Event)=>{
    e.preventDefault();const error=dailyFilterError(draft);setValidation(error);
    if(!error){const hash=hrefOf(PAGE,undefined,dailyFilterArgs(draft));if(location.hash===hash)void list.refresh();else location.hash=hash;}
  };
  return <div class="page dr-page ct-page">
    <PageHeader crumbs={[{label:'老板端',href:hrefOf('today')},{label:'双身份协作'}]} title="日报"
      description={`全公司每个归档日一篇日报，只统计真实协调活动；旧协调席日报保留只读。归档日期按固定 PST（UTC−8），以下时间均以浏览器时区 ${clientTimeZone()} 显示。`}
      actions={<>
        <button type="button" onClick={()=>{void list.refresh();void pendingRequests.refresh();}} disabled={list.busy||!!appliedError}>{refreshIcon} 刷新列表</button>
        <ManualDailyRefresh onResult={msg=>{setRequestNotice(msg);void pendingRequests.refresh();}}/>
      </>}/>
    {requestNotice&&<p class="notice" role="status">{requestNotice}<button type="button" class="ghost tiny" onClick={()=>setRequestNotice('')}>关闭</button></p>}
    <DailyRequestStatus data={pendingRequests}/>
    <section class="panel dr-filters" aria-label="筛选日报">
      <form class="dr-filter-form" onSubmit={submit}>
        {label('dateFrom','开始日期','')}{label('dateTo','结束日期','')}
        {label('coordinatorSub','历史协调者','旧协调席日报可按名称或 sub 查找')}{label('project','项目','项目 ID 或名称')}
        {label('keyword','关键字','搜索日报标题')}
        <div class="button-row"><button type="submit">筛选</button>
          <button type="button" class="ghost" onClick={()=>{setDraft(dailyFiltersOf({}));setValidation('');if(location.hash===hrefOf(PAGE))void list.refresh();else location.hash=hrefOf(PAGE);}}>重置</button></div>
      </form>
      {(validation||appliedError)&&<p role="alert" class="notice err">{validation||appliedError}</p>}
    </section>
    <section class="panel ct-list dr-index" aria-label="日报列表">
      <div class="ct-list-head"><div><h2>已发布日报</h2><small class="hint">统计以发布版本为准，— 表示未记录。</small></div><span class="hint">{reports.length? `已载入 ${reports.length} 篇`:'按条件查看'}</span></div>
      {list.error&&<ErrorState message={list.error} onRetry={()=>void(reports.length&&list.hasMore?list.more():list.refresh())}/>}
      {list.busy&&!reports.length&&<Loading label="正在读取日报…" rows={3}/>}
      {!list.busy&&!reports.length&&!list.error&&!appliedError&&<EmptyState title="没有符合条件的日报">可调整筛选条件。没有实际协调活动的日期不生成日报。</EmptyState>}
      {!!reports.length&&<ul class="dr-report-list">{reports.map(r=><li class="dr-card" key={r.reportId}>
        <div class="dr-card-meta"><time dateTime={r.date} title={r.reportKind==='tenant'?'固定 PST 归档日期，不随浏览器换日':'历史归档日期'}>{presentText(r.date)}</time><span class="ct-project-tag">{reportLabel(r)}</span><span class="ct-version">v{r.version}</span></div>
        <h3><a href={hrefOf(PAGE,r.reportId,dailyFilterArgs(applied))}>{reportLocalText(presentText(r.title))}</a></h3>
        {r.reportKind!=='tenant'&&<><p class="dr-identity">历史协调者 <DailyPerson row={r}/></p><div class="ct-seat-line">协调席位 <SeatTag row={r}/></div></>}
        <DailyStatPills stats={r.stats} company={r.reportKind==='tenant'}/>
        <DailyWindowDisplay row={r}/>
        <div class="dr-card-foot"><span class="hint">更新 {reportLocalText(r.updatedAt)}</span>
          <span class="hint">关联任务 {r.taskCount}</span><a aria-label={`查看日报：${reportLocalText(presentText(r.title))}`} href={hrefOf(PAGE,r.reportId,dailyFilterArgs(applied))}>查看详情 →</a></div>
      </li>)}</ul>}
      {list.hasMore&&<div class="ct-more"><button type="button" disabled={list.busy} onClick={()=>void list.more()}>{list.busy?'正在读取…':'加载更多日报'}</button></div>}
    </section>
  </div>;
}

function DailyTaskList({tasks}:{tasks:DailyTask[]}) {
  if(!tasks.length)return <p class="hint">该范围无关联任务。</p>;
  return <ul class="dr-task-links">{tasks.map(t=>{
    const action=t.latestAction&&Object.hasOwn(actionNames,t.latestAction)?actionNames[t.latestAction]:undefined;
    return <li key={t.taskId}><div><a href={hrefOf('coordination-tasks',t.taskId)}>{reportLocalText(presentText(t.title||t.taskId))}</a>
      <small class="hint">{presentText(t.taskId)}</small></div><span>{t.resolution==='cancelled'?'已取消':t.state&&Object.hasOwn(stateNames,t.state)?stateNames[t.state as TaskState]:''}</span>
      {action&&<span>{action}</span>}{t.latestAt&&<time dateTime={t.latestAt}>{reportLocalText(t.latestAt)}</time>}
      {typeof t.version==='number'&&<span class="ct-version">v{t.version}</span>}</li>;
  })}</ul>;
}
function DailyContent({report}:{report:DailyReport}){
  const [selected,setSelected]=useState('');
  const company=report.reportKind==='tenant', groups=report.byProject??[], group=groups.find(g=>g.project===selected);
  const all=reportTasks(report);
  const taskGroup=(ids:readonly string[])=>{const member=new Set(ids);return all.filter(t=>member.has(t.taskId));};
  return <>
    <section class="panel dr-scope" aria-label="日报统计与项目范围">
      <div class="ct-list-head"><h2>统计与关联任务</h2>{company&&groups.length>0&&<Field label="统计范围">
        <select aria-label="统计范围" value={group?.project??''} onChange={e=>setSelected(e.currentTarget.value)}>
          <option value="">全公司</option>{groups.map(g=><option key={g.project} value={g.project}>{presentText(g.project)}</option>)}
        </select></Field>}</div>
      {company&&<p class="hint">按窗口内的动作计数。交卷待回复不等于验收通过，老板取消也不计入验收。</p>}
      <h3>{group?'项目：'+presentText(group.project):company?'全公司汇总':'历史版本统计'}</h3>
      <DailyStatPills stats={group?group.stats:report.stats} company={company}/>
      {company&&<DailyStateSnapshot counts={group?group.stateCounts:report.stateCounts}/>}
      {company&&groups.length>0?(group?[group]:groups).map(g=><section key={g.project} class="dr-project-group" aria-label={'项目 '+g.project}>
        <h3>{group?'关联协调任务':presentText(g.project)}</h3>{!group&&<DailyStatPills stats={g.stats} company/>}
        <DailyTaskList tasks={taskGroup(g.taskIds)}/>
      </section>):<><h3>关联协调任务 · {report.taskCount} 项</h3><DailyTaskList tasks={all}/></>}
    </section>
    <section class="panel dr-body" aria-label="日报正文"><div class="ct-list-head"><h2>日报正文{group?' · '+presentText(group.project):''}</h2>
      <span class="hint">{clientTimeZone()} · v{report.version}</span></div>
      <CoordinationReport markdown={report.reportMarkdown} localizeInstants projectSection={group?.project}/>
    </section>
  </>;
}

function DailyDetailView({id,params}:{id:string;params:Record<string,string>}){
  const version=parseDailyVersion(params.version),malformed=!!params.version&&version===undefined;
  const data=useDailyPages<DailyDetail>(dailyDetailArgs(id,version),!malformed);
  const report=data.pages[0]?.report;
  const revisions=orderedRevisions(data.pages).slice().reverse();
  const listFilters=dailyFilterArgs(dailyFiltersOf(params)),back=hrefOf(PAGE,undefined,listFilters);
  const selectVersion=(v?:number)=>hrefOf(PAGE,id,{...listFilters,version:v===undefined?undefined:String(v)});
  const latest=version===undefined;
  return <div class="page dr-page ct-page">
    <PageHeader crumbs={[{label:'日报',href:back},{label:'日报详情'}]} title={report?reportLocalText(presentText(report.title)):'日报详情'}
      actions={<><a class="button" href={back}>返回列表</a><button type="button" disabled={data.busy||malformed} onClick={()=>void data.refresh()}>{refreshIcon} 刷新详情</button></>}/>
    {malformed&&<ErrorState message="日报版本参数无效，请返回最新版本。" onRetry={()=>{location.hash=selectVersion();}}/>}
    {data.error&&<ErrorState message={data.error} onRetry={()=>void(report&&data.hasMore?data.more():data.refresh())}/>}
    {data.busy&&!report&&<Loading label="正在读取日报详情…"/>}
    {!malformed&&!report&&!data.busy&&!data.error&&<EmptyState title="未找到该日报">请核对报告编号或返回列表。</EmptyState>}
    {report&&<>
      <section class="panel dr-summary" aria-label="日报摘要">
        <div class="dr-card-meta"><time dateTime={report.date} title={report.reportKind==='tenant'?'固定 PST 归档日期，不随浏览器换日':'历史归档日期'}>{presentText(report.date)}</time><span class="ct-project-tag">{reportLabel(report)}</span>
          <span class="ct-version">v{report.version}</span><span class="dr-version-label">{latest?'最新版本':'历史版本'}</span></div>
        <dl>{report.reportKind!=='tenant'&&<><div><dt>历史协调者</dt><dd><DailyPerson row={report}/></dd></div>
          <div><dt>协调席位</dt><dd><SeatTag row={report}/></dd></div></>}
          <div><dt>更新时间</dt><dd>{reportLocalText(report.updatedAt)}</dd></div>
          <div><dt>浏览器时区</dt><dd>{clientTimeZone()}</dd></div>
          <div><dt>报告编号</dt><dd><code>{presentText(report.reportId)}</code></dd></div></dl>
        <DailyWindowDisplay row={report}/>
      </section>
      <DailyContent key={report.reportId+':'+report.version} report={report}/>
      <section class="panel dr-revisions" aria-label="日报修订记录">
        <div class="ct-list-head"><h2>修订记录</h2><a href={selectVersion()}>查看最新版本</a></div>
        {!revisions.length&&<p class="hint">暂无其他修订记录。</p>}
        <ul class="dr-revision-list">{revisions.map(r=><li key={r.version}><a href={selectVersion(r.version)} aria-current={r.version===report.version?'page':undefined}>
          <span class="dr-revision-badge">v{r.version}</span><span>{reportLocalText(presentText(r.title))}</span>
          {r.version===report.version&&<small class="dr-version-label">正在查看</small>}<time>{reportLocalText(r.updatedAt)}</time></a><DailyWindowDisplay row={r}/></li>)}</ul>
        {data.hasMore&&<div class="ct-more"><button type="button" disabled={data.busy} onClick={()=>void data.more()}>{data.busy?'正在读取…':'加载更多修订'}</button></div>}
      </section>
    </>}
  </div>;
}
export function DailyReportsPage({route}:{route:Route}){
  return route.id?<DailyDetailView key={`${route.id}:${route.params.version??''}`} id={route.id} params={route.params}/>:<DailyIndex params={route.params}/>;
}
