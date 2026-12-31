import { useCallback,useEffect,useRef,useState } from 'preact/hooks';
import { runCommand, outcomeText } from '../api.ts';
import { Dialog,EmptyState,ErrorState,Field,Loading,PageHeader,timeText } from '../common.tsx';
import { SeatTag } from '../SeatTag.tsx';
import { CoordinationReport } from '../CoordinationReport.tsx';
import { presentText } from '../coordination-report.ts';
import { useLiveRefresh } from '../realtime.ts';
import {
  dailyDetailArgs,dailyFilterArgs,dailyFilterError,dailyFiltersOf,dailyListArgs,dailyStatEntries,
  orderedRevisions,parseDailyVersion,reportTasks,uniqueReportRows,
  DAILY_REPORT_REQUEST_CMD,DAILY_REPORT_REQUEST_NOTE_MAX,localReportDate,dailyRequestArgs,dailyRequestListArgs,pendingRequestsOf,requestDraftError,
  type DailyCoordinatorOption,type DailyRequestDraft,type DailyRequestPage,type DailyRequestReceipt,
  type DailyDetail,type DailyFilters,type DailyList,type DailyRow,type DailyStats,type DailyWindow,
} from '../daily-reports.ts';
import { shortSub,stateNames,type TaskState } from '../coordination-tasks.ts';
import { hrefOf,type Route } from '../model.ts';
import { reportWindowText,clientTimeZone } from '../local-time.ts';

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
function DailyStatPills({stats}:{stats?:DailyStats}){
  return <div class="dr-stats" aria-label="日报记录的任务事实统计">
    {dailyStatEntries(stats).map(s=><span key={s.key} class={`dr-stat dr-stat-${s.key}`}>{s.label} <b aria-label={s.count===undefined?'未记录':undefined}>{s.count??'—'}</b></span>)}
  </div>;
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
const projectText=(project?:string)=>presentText(project||'综合日报');

function coordinatorText(option:DailyCoordinatorOption):string{
  const name=[option.label,option.identityKey].find(v=>v&&v!==option.sub);
  return (name?presentText(name)+' · ':'')+presentText(shortSub(option.sub));
}
function DailyRequestDialog({coordinators,close,submitted}:{coordinators:DailyCoordinatorOption[];close():void;submitted(receipt:DailyRequestReceipt):void}){
  const [draft,setDraft]=useState<DailyRequestDraft>(()=>({date:localReportDate(),coordinatorSub:'',note:''}));
  const [target,setTarget]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const latch=useRef(false),pending=useRef<{serialized:string;key:string}|undefined>(undefined);
  const safeClose=()=>{if(!latch.current)close();};
  const submit=async(e:Event)=>{
    e.preventDefault();if(latch.current)return;
    const validation=requestDraftError(draft)||(target==='manual'&&!draft.coordinatorSub.trim()?'请输入要催报的协调者标识。':'');
    if(validation){setError(validation);return;}
    const body=dailyRequestArgs(draft,'');
    const serialized=JSON.stringify(body);
    if(pending.current?.serialized!==serialized)pending.current={serialized,key:crypto.randomUUID()};
    latch.current=true;setBusy(true);setError('');
    try{
      const result=await runCommand<DailyRequestReceipt>(DAILY_REPORT_REQUEST_CMD,dailyRequestArgs(draft,pending.current.key));
      if(result.kind!=='ok'){setError(presentText(outcomeText(result,'')));return;}
      if(typeof result.result?.requestId!=='string'||!Number.isSafeInteger(result.result.targetCount)){
        setError('未收到明确的催报回执，请保留原内容重试或刷新待响应状态。'); return;
      }
      submitted(result.result);
    }catch{setError('未能确认催报是否写入。保留本次内容重试会复用请求编号。');}
    finally{latch.current=false;setBusy(false);}
  };
  return <Dialog title="请求更新日报" onClose={safeClose}>
    <form class="ct-form dr-request-form" onSubmit={submit}>
      <p class="hint">仅通知协调者撰写或修订对应日期的日报，不会自动生成日报，也不会修改已发布正文。</p>
      <Field label="日报日期（客户端本地）" required><input type="date" required data-autofocus value={draft.date} disabled={busy} onInput={e=>setDraft({...draft,date:e.currentTarget.value})}/></Field>
      <Field label="协调者"><select value={target} disabled={busy} onChange={e=>{
        const selected=e.currentTarget.value;setTarget(selected);setDraft({...draft,coordinatorSub:selected.startsWith('sub:')?selected.slice(4):''});
      }}><option value="">全部协调者（当前已启用）</option>
        {coordinators.map(c=><option key={c.sub} value={'sub:'+c.sub}>{coordinatorText(c)}</option>)}<option value="manual">其他协调者（输入完整标识）</option>
      </select></Field>
      {target==='manual'&&<Field label="协调者标识" required><input required maxLength={128} value={draft.coordinatorSub} disabled={busy}
        onInput={e=>setDraft({...draft,coordinatorSub:e.currentTarget.value})} placeholder="现有协调者的完整 sub"/></Field>}
      <Field label="备注（选填）" count={Array.from(draft.note).length} max={DAILY_REPORT_REQUEST_NOTE_MAX}><textarea rows={3} value={draft.note} maxLength={DAILY_REPORT_REQUEST_NOTE_MAX} disabled={busy}
        onInput={e=>setDraft({...draft,note:e.currentTarget.value})} placeholder="补充需要在日报中回应的事项…"/></Field>
      {error&&<p role="alert" class="notice err">{error}</p>}
      <div class="button-row"><button type="button" disabled={busy} onClick={safeClose}>取消</button>
        <button type="submit" class="primary" disabled={busy}>{busy?'正在提交…':'发送催报'}</button></div>
    </form>
  </Dialog>;
}
export function DailyRequestStatus({data}:{data:ReturnType<typeof useDailyPages<DailyRequestPage>>}){
  const rows=pendingRequestsOf(data.pages),total=data.pages[0]?.pendingCount;
  return <section class="panel dr-pending" aria-label="日报催报状态">
    <div class="ct-list-head"><h2>待协调者响应 {typeof total==='number'?<span class="dr-pending-count">{total}</span>:null}</h2>
      <button type="button" class="ghost tiny" disabled={data.busy} onClick={()=>void data.refresh()}>刷新状态</button></div>
    {data.error&&<ErrorState message={data.error} onRetry={()=>void data.refresh()}/>}
    {data.busy&&!data.pages.length&&<Loading label="正在读取催报状态…" rows={1}/>}
    {!data.busy&&!data.error&&total===0&&<p class="hint" role="status">当前没有待响应的催报请求。</p>}
    {rows.length>0&&<>
      <p class="hint" role="status">已展示 {rows.length} / {total??rows.length} 条；对应协调者发布新版日报后，此列表自动更新。{data.busy?'（刷新中）':''}</p>
      <ul class="dr-pending-list">{rows.map(r=><li key={JSON.stringify([r.requestId,r.coordinatorSub,r.coordinatorId??'default'])}>
        <div><span class="dr-pending-tag">待响应</span><strong>{presentText(r.date)}</strong>
          <span>{coordinatorText({sub:r.coordinatorSub,label:r.coordinatorLabel,identityKey:r.coordinatorIdentityKey})}</span>
          <span>协调席位 <SeatTag row={r}/></span><time>{timeText(r.requestedAt)}</time></div>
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
  const [requestOpen,setRequestOpen]=useState(false),[requestNotice,setRequestNotice]=useState('');
  const pendingRequests=useDailyPages<DailyRequestPage>(dailyRequestListArgs(),true,true);
  const coordinators=pendingRequests.pages[0]?.coordinators??[];
  // Existing company_meta LIVE channel detects owner requests/publish fulfilment.
  // Refresh only the small request projection, never reset already-paged daily reports.
  useLiveRefresh(['company_meta'],()=>pendingRequests.refresh(),!requestOpen&&!pendingRequests.busy&&
    (pendingRequests.pages[0]?.pendingCount??0)>0);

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
      description="查看协调者发布的滚动 24 小时任务事实、工作进展和修订记录。仅展示协调者已发布的日报；历史版本以记录为准。"
      actions={<>
        <button type="button" onClick={()=>{void list.refresh();void pendingRequests.refresh();}} disabled={list.busy||!!appliedError}>{refreshIcon} 刷新列表</button>
        <button type="button" class="primary" onClick={()=>setRequestOpen(true)}>请求更新日报</button>
      </>}/>
    {requestNotice&&<p class="notice ok" role="status">{requestNotice}<button type="button" class="ghost tiny" onClick={()=>setRequestNotice('')}>关闭</button></p>}
    <DailyRequestStatus data={pendingRequests}/>
    {requestOpen&&<DailyRequestDialog coordinators={coordinators} close={()=>setRequestOpen(false)} submitted={receipt=>{
      setRequestOpen(false);setRequestNotice(`已请求 ${receipt.targetCount} 位协调者更新 ${presentText(receipt.date)} 的日报。`);
      void pendingRequests.refresh();
    }}/>}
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
        <div class="dr-card-meta"><time dateTime={r.date} title="报告日期键（非生成时间）">{presentText(r.date)}</time><span class="ct-project-tag">{projectText(r.project)}</span><span class="ct-version">v{r.version}</span></div>
        <h3><a href={hrefOf(PAGE,r.reportId,dailyFilterArgs(applied))}>{presentText(r.title)}</a></h3>
        <p class="dr-identity">协调者 <DailyPerson row={r}/></p><div class="ct-seat-line">协调席位 <SeatTag row={r}/></div>
        <DailyStatPills stats={r.stats}/>
        <DailyWindowDisplay row={r}/>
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
        <div class="dr-card-meta"><time dateTime={report.date} title="报告日期键（非生成时间）">{presentText(report.date)}</time><span class="ct-project-tag">{projectText(report.project)}</span>
          <span class="ct-version">v{report.version}</span><span class="dr-version-label">{latest?'最新版本':'历史版本'}</span></div>
        <dl><div><dt>协调者</dt><dd><DailyPerson row={report}/></dd></div><div><dt>协调席位</dt><dd><SeatTag row={report}/></dd></div><div><dt>更新时间</dt><dd>{timeText(report.updatedAt)}</dd></div>
          <div><dt>报告编号</dt><dd><code>{presentText(report.reportId)}</code></dd></div></dl>
        <DailyStatPills stats={report.stats}/>
        <DailyWindowDisplay row={report}/>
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
          {r.version===report.version&&<small class="dr-version-label">正在查看</small>}<time>{timeText(r.updatedAt)}</time></a><DailyWindowDisplay row={r}/></li>)}</ul>
        {data.hasMore&&<div class="ct-more"><button type="button" disabled={data.busy} onClick={()=>void data.more()}>{data.busy?'正在读取…':'加载更多修订'}</button></div>}
      </section>
    </>}
  </div>;
}
export function DailyReportsPage({route}:{route:Route}){
  return route.id?<DailyDetailView key={`${route.id}:${route.params.version??''}`} id={route.id} params={route.params}/>:<DailyIndex params={route.params}/>;
}
