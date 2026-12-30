import { useCallback,useEffect,useRef,useState } from 'preact/hooks';
import { runCommand, outcomeText } from '../api.ts';
import { EmptyState,ErrorState,Field,Loading,PageHeader,timeText } from '../common.tsx';
import { CoordinationReport } from '../CoordinationReport.tsx';
import { presentText } from '../coordination-report.ts';
import {
  dailyDetailArgs,dailyFilterArgs,dailyFilterError,dailyFiltersOf,dailyListArgs,dailyStatEntries,
  orderedRevisions,parseDailyVersion,reportTasks,uniqueReportRows,
  type DailyDetail,type DailyFilters,type DailyList,type DailyRow,type DailyStats,
} from '../daily-reports.ts';
import { shortSub,stateNames,type TaskState } from '../coordination-tasks.ts';
import { hrefOf,type Route } from '../model.ts';

const PAGE='daily-reports' as const, CMD='mcp.daily_report.list';
const refreshIcon=<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M20 10a8 8 0 1 0-1.7 7.1M20 4v6h-6"/></svg>;
function DailyPerson({row}:{row:DailyRow}){
  const name=[row.coordinatorLabel,row.coordinatorIdentityKey].find(v=>v&&v!==row.coordinatorSub);
  return <span class="ct-person">{name&&<span>{presentText(name)}</span>}<code>{presentText(shortSub(row.coordinatorSub))}</code></span>;
}
function DailyStatPills({stats}:{stats?:DailyStats}){
  return <div class="dr-stats" aria-label="日报记录的任务事实统计">
    {dailyStatEntries(stats).map(s=><span key={s.key} class={`dr-stat dr-stat-${s.key}`}>{s.label} <b aria-label={s.count===undefined?'未记录':undefined}>{s.count??'—'}</b></span>)}
  </div>;
}

/** Pages are tied to the serialized filter/selection and generation. A stale
 * response or an overlapping cursor may not alter a newer route. */
function useDailyPages<T extends {nextCursor?:string}>(input:Record<string,unknown>,enabled=true){
  const key=JSON.stringify(input), serial=useRef(0), inFlight=useRef(false);
  const [state,setState]=useState<{key:string;pages:T[];busy:boolean;error:string}>({key:'',pages:[],busy:false,error:''});
  const read=useCallback(async(append:boolean,cursor?:string)=>{
    if(!enabled||(append&&(inFlight.current||!cursor)))return;
    const generation=++serial.current;inFlight.current=true;
    setState(s=>({key,pages:append&&s.key===key?s.pages:[],busy:true,error:''}));
    try{
      const result=await runCommand<T>(CMD,{...JSON.parse(key),...(append?{after:cursor}:{})});
      if(generation!==serial.current)return;
      if(result.kind!=='ok'){setState(s=>({...s,busy:false,error:presentText(outcomeText(result,''))}));return;}
      setState(s=>({key,pages:append?[...s.pages,result.result]:[result.result],busy:false,error:''}));
    }catch{
      if(generation===serial.current)setState(s=>({...s,busy:false,error:'读取日报失败，请重试。'}));
    }finally{if(generation===serial.current)inFlight.current=false;}
  },[key,enabled]);
  useEffect(()=>{void read(false);return()=>{serial.current++;inFlight.current=false;};},[read]);
  const pages=enabled&&state.key===key?state.pages:[],cursor=pages.at(-1)?.nextCursor;
  return {pages,busy:enabled&&(state.busy||state.key!==key),error:enabled&&state.key===key?state.error:'',
    more:()=>read(true,cursor),refresh:()=>read(false),hasMore:!!cursor};
}
const projectText=(project?:string)=>presentText(project||'综合日报');

function DailyIndex({params}:{params:Record<string,string>}){
  const applied=dailyFiltersOf(params),filterKey=JSON.stringify(applied);
  const [draft,setDraft]=useState<DailyFilters>(applied),[validation,setValidation]=useState('');
  useEffect(()=>{setDraft(JSON.parse(filterKey));setValidation('');},[filterKey]);
  const appliedError=dailyFilterError(applied);
  const list=useDailyPages<DailyList>(dailyListArgs(applied),!appliedError);
  const reports=uniqueReportRows(list.pages);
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
      description="查看协调者按日期发布的任务事实、工作进展和修订记录。仅展示协调者已发布的日报。"
      actions={<button type="button" onClick={()=>void list.refresh()} disabled={list.busy||!!appliedError}>{refreshIcon} 刷新列表</button>}/>
    <section class="panel dr-filters" aria-label="筛选日报">
      <form class="dr-filter-form" onSubmit={submit}>
        {label('dateFrom','开始日期','')}{label('dateTo','结束日期','')}
        {label('coordinatorSub','协调者','名称、账号标识或 sub')}{label('project','项目','项目 ID 或名称')}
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
      {!list.busy&&!reports.length&&!list.error&&!appliedError&&<EmptyState title="没有符合条件的日报">可调整筛选条件。日报由对应协调者发布，老板端不会自动生成。</EmptyState>}
      {!!reports.length&&<ul class="dr-report-list">{reports.map(r=><li class="dr-card" key={r.reportId}>
        <div class="dr-card-meta"><time dateTime={r.date}>{presentText(r.date)}</time><span class="ct-project-tag">{projectText(r.project)}</span><span class="ct-version">v{r.version}</span></div>
        <h3><a href={hrefOf(PAGE,r.reportId,dailyFilterArgs(applied))}>{presentText(r.title)}</a></h3>
        <p class="dr-identity">协调者 <DailyPerson row={r}/></p>
        <DailyStatPills stats={r.stats}/>
        <div class="dr-card-foot"><span class="hint">更新 {timeText(r.updatedAt)}</span>
          <span class="hint">关联任务 {r.taskCount}</span><a aria-label={`查看日报：${presentText(r.title)}`} href={hrefOf(PAGE,r.reportId,dailyFilterArgs(applied))}>查看详情 →</a></div>
      </li>)}</ul>}
      {list.hasMore&&<div class="ct-more"><button type="button" disabled={list.busy} onClick={()=>void list.more()}>{list.busy?'正在读取…':'加载更多日报'}</button></div>}
    </section>
  </div>;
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
    <PageHeader crumbs={[{label:'日报',href:back},{label:'日报详情'}]} title={report?presentText(report.title):'日报详情'}
      actions={<><a class="button" href={back}>返回列表</a><button type="button" disabled={data.busy||malformed} onClick={()=>void data.refresh()}>{refreshIcon} 刷新详情</button></>}/>
    {malformed&&<ErrorState message="日报版本参数无效，请返回最新版本。" onRetry={()=>{location.hash=selectVersion();}}/>}
    {data.error&&<ErrorState message={data.error} onRetry={()=>void(report&&data.hasMore?data.more():data.refresh())}/>}
    {data.busy&&!report&&<Loading label="正在读取日报详情…"/>}
    {!malformed&&!report&&!data.busy&&!data.error&&<EmptyState title="未找到该日报">请核对报告编号或返回列表。</EmptyState>}
    {report&&<>
      <section class="panel dr-summary" aria-label="日报摘要">
        <div class="dr-card-meta"><time dateTime={report.date}>{presentText(report.date)}</time><span class="ct-project-tag">{projectText(report.project)}</span>
          <span class="ct-version">v{report.version}</span><span class="dr-version-label">{latest?'最新版本':'历史版本'}</span></div>
        <dl><div><dt>协调者</dt><dd><DailyPerson row={report}/></dd></div><div><dt>更新时间</dt><dd>{timeText(report.updatedAt)}</dd></div>
          <div><dt>报告编号</dt><dd><code>{presentText(report.reportId)}</code></dd></div></dl>
        <DailyStatPills stats={report.stats}/>
      </section>
      <section class="panel dr-body" aria-label="日报正文"><div class="ct-list-head"><h2>日报正文</h2><span class="hint">v{report.version}</span></div>
        <CoordinationReport markdown={report.reportMarkdown}/></section>
      <section class="panel dr-associated" aria-label="关联协调任务">
        <div class="ct-list-head"><h2>关联协调任务</h2><span class="hint">{report.taskCount} 项</span></div>
        {reportTasks(report).length?<ul class="dr-task-links">{reportTasks(report).map(t=><li key={t.taskId}><div><a href={hrefOf('coordination-tasks',t.taskId)}>{presentText(t.title||t.taskId)}</a>
          <small class="hint">{presentText(t.taskId)}</small></div><span>{t.state?stateNames[t.state as TaskState]??'未知状态':''}</span>
          <span class="ct-version">{typeof t.version==='number'?`v${t.version}`:''}</span></li>)}</ul>:<EmptyState title="无关联任务"/>}
      </section>
      <section class="panel dr-revisions" aria-label="日报修订记录">
        <div class="ct-list-head"><h2>修订记录</h2><a href={selectVersion()}>查看最新版本</a></div>
        {!revisions.length&&<p class="hint">暂无其他修订记录。</p>}
        <ul class="dr-revision-list">{revisions.map(r=><li key={r.version}><a href={selectVersion(r.version)} aria-current={r.version===report.version?'page':undefined}>
          <span class="dr-revision-badge">v{r.version}</span><span>{presentText(r.title)}</span>
          {r.version===report.version&&<small class="dr-version-label">正在查看</small>}<time>{timeText(r.updatedAt)}</time></a></li>)}</ul>
        {data.hasMore&&<div class="ct-more"><button type="button" disabled={data.busy} onClick={()=>void data.more()}>{data.busy?'正在读取…':'加载更多修订'}</button></div>}
      </section>
    </>}
  </div>;
}
export function DailyReportsPage({route}:{route:Route}){
  return route.id?<DailyDetailView key={`${route.id}:${route.params.version??''}`} id={route.id} params={route.params}/>:<DailyIndex params={route.params}/>;
}
