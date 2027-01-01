import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { runCommand, outcomeText } from '../api.ts';
import { Dialog, EmptyState, ErrorState, Field, Loading, PageHeader, timeText } from '../common.tsx';
import { SessionHistoryPage } from '../SessionHistoryPage.tsx';
import { PlaybookPage } from '../PlaybookPage.tsx';
import { SeatTag } from '../SeatTag.tsx';
import { CoordinationReport } from '../CoordinationReport.tsx';
import { presentText } from '../coordination-report.ts';
import {
  actionNames, filterArgs, filtersOf, readState, shortSub, stateNames, STATES, timelineOf,
  type AuditEvent, type AuditList, type StatusFilter, type TaskFilters, type TaskList, type TaskRow, type TaskState,
} from '../coordination-tasks.ts';
import { hrefOf, type Route } from '../model.ts';

const PAGE = 'coordination-tasks' as const;
const LIST = 'mcp.coordination.list', AUDIT = 'mcp.coordination.audit', OPEN = 'mcp.coordination.open';
const refreshIcon = <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M20 10a8 8 0 1 0-1.7 7.1M20 4v6h-6"/></svg>;
function StateBadge({ state }: { state: TaskState }) {
  return <span class={`ct-badge ct-state-${state}`}><i aria-hidden="true"/>{stateNames[state] ?? '未知状态'}</span>;
}
function Person({ sub, label, identityKey }: { sub?: string; label?: string; identityKey?: string }) {
  const name = (label && label !== sub ? label : '') || (identityKey && identityKey !== sub ? identityKey : '');
  return sub ? <span class="ct-person">{name && <span>{presentText(name)}</span>}<code>{shortSub(sub)}</code></span> : <span class="hint">待分配</span>;
}
function Who({ t, coordinator }: { t: TaskRow; coordinator?: boolean }) {
  return coordinator
    ? <Person sub={t.coordinatorSub} label={t.coordinatorLabel} identityKey={t.coordinatorIdentityKey}/>
    : <Person sub={t.executorSub} label={t.executorLabel} identityKey={t.executorIdentityKey}/>;
}

/** Request identity + generation fence keep stale pages from reappearing after a filter change,
 * refresh or navigation. Only one bounded call is made per 'more' click. */
function usePages<T extends {nextCursor?: string}>(command: string, input: Record<string,unknown>) {
  const serialized = JSON.stringify(input);
  const request = useRef(0);
  const [state, setState] = useState<{key:string;pages:T[];busy:boolean;error:string}>({key:'',pages:[],busy:false,error:''});
  const busy = useRef(false);
  const fetchPage = useCallback(async (append: boolean, cursor?: string) => {
    if (append && (busy.current || !cursor)) return;
    const id = ++request.current;
    busy.current = true;
    setState(s => ({key:serialized,pages:append && s.key===serialized?s.pages:[],busy:true,error:''}));
    try {
      const out = await runCommand<T>(command, { ...JSON.parse(serialized), ...(append ? {after:cursor} : {}) });
      if (id!==request.current) return;
      if (out.kind !== 'ok') {
        setState(s => ({...s,busy:false,error:presentText(outcomeText(out,''))})); return;
      }
      setState(s => ({key:serialized,pages:append?[...s.pages,out.result]:[out.result],busy:false,error:''}));
    } catch {
      if(id===request.current) setState(s => ({...s,busy:false,error:'读取失败，请重试。'}));
    } finally { if(id===request.current) busy.current=false; }
  }, [command,serialized]);
  useEffect(() => { void fetchPage(false); return () => { request.current++; busy.current=false; }; }, [fetchPage]);
  const pages=state.key===serialized?state.pages:[];
  const cursor=pages.at(-1)?.nextCursor;
  return { pages, busy:state.busy || state.key!==serialized, error:state.key===serialized?state.error:'',
    more:()=>fetchPage(true,cursor), refresh:()=>fetchPage(false), hasMore:!!cursor };
}

function TaskForm({ task, candidates = [], cancel, onSaved }: {
  task?:TaskRow; candidates?:TaskRow[]; cancel?():void; onSaved(taskId:string):void;
}) {
  const [project,setProject]=useState(task?.project ?? '');
  const [coordinatorSub,setCoordinatorSub]=useState(task?.coordinatorSub ?? '');
  const [title,setTitle]=useState('');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false), [error,setError]=useState('');
  const latch=useRef(false), pending=useRef<{body:string;key:string}|undefined>(undefined);
  const canSubmit=!!(project.trim() && coordinatorSub.trim() && message.trim() && (task || title.trim()));
  const submit=async (e:Event)=>{
    e.preventDefault();
    if (latch.current || !canSubmit) return;
    latch.current=true;setBusy(true);setError('');
    try {
      // Never onboard a new identity here or request a login URL: only address an existing coordinator.
      const body={project:project.trim(),coordinatorSub:coordinatorSub.trim(),message:message.trim(),
        ...(task?{taskId:task.taskId,scope:task.scope}:{title:title.trim()})};
      const serialized=JSON.stringify(body);
      if(pending.current?.body!==serialized)pending.current={body:serialized,key:crypto.randomUUID()};
      const out=await runCommand<{taskId:string}>(OPEN,{...body,requestKey:pending.current.key});
      if (out.kind!=='ok') {setError(presentText(outcomeText(out,'')));return;}
      if (!out.result?.taskId) {setError('未收到任务编号，请刷新核对后再重试。');return;}
      setMessage('');pending.current=undefined;onSaved(out.result.taskId);
    } catch { setError('未能确认写入结果。保留原文重试时会复用本次请求编号。'); }
    finally { latch.current=false;setBusy(false); }
  };
  const projects=[...new Set(candidates.map(t=>t.project))];
  const coords=[...new Map(candidates.map(t=>[t.coordinatorSub,t])).values()];
  return <form class="ct-form" onSubmit={submit}>
    {!task && <>
      <Field label="任务标题" required><input required data-autofocus value={title} maxLength={200} placeholder="用一句话说明要做什么" onInput={e=>setTitle(e.currentTarget.value)}/></Field>
      <div class="ct-form-pair">
        <Field label="项目" required><input required list="ct-projects" value={project} placeholder="项目 ID" maxLength={128} onInput={e=>setProject(e.currentTarget.value)}/><datalist id="ct-projects">{projects.map(p=><option key={p} value={p}/>)}</datalist></Field>
        <Field label="协调者" required><input required list="ct-coords" value={coordinatorSub} placeholder="现有协调者的完整 sub" maxLength={128} onInput={e=>setCoordinatorSub(e.currentTarget.value)}/><datalist id="ct-coords">{coords.map(t=><option key={t.coordinatorSub} value={t.coordinatorSub}>{t.coordinatorLabel || t.coordinatorIdentityKey || shortSub(t.coordinatorSub)}</option>)}</datalist></Field>
      </div>
    </>}
    <Field label={task?'留言正文':'初始指令'} required hint={task?'留言会写入时间线，不会代替协调者验收或改变任务状态。':undefined}>
      <textarea required rows={task?3:4} maxLength={20000} value={message} onInput={e=>setMessage(e.currentTarget.value)} placeholder={task?'补充目标、优先级或验收要求…':'写明执行目标与验收条件…'}/>
    </Field>
    {error && <p class="notice err" role="alert">{error}</p>}
    <div class="button-row">{cancel && <button type="button" onClick={cancel} disabled={busy}>取消</button>}
      <button type="submit" class="primary" disabled={!canSubmit || busy}>{busy?'正在提交…':task?'发送留言':'创建任务'}</button></div>
  </form>;
}

function TaskIndex({ params }: { params:Record<string,string> }) {
  const active=readState(params.state);
  const applied=filtersOf(params), filterKey=JSON.stringify(applied);
  const [draft,setDraft]=useState<TaskFilters>(applied);
  useEffect(()=>setDraft(JSON.parse(filterKey)),[filterKey]);
  const [creating,setCreating]=useState(false);
  const selected=filterArgs(applied,active);
  const list=usePages<TaskList>(LIST,{...selected,limit:20});
  const rows=[...new Map(list.pages.flatMap(p=>p.tasks).map(t=>[t.taskId,t])).values()];
  const counts=list.pages[0]?.counts;
  const navigate=(f:TaskFilters,s:StatusFilter)=>{location.hash=hrefOf(PAGE,undefined,filterArgs(f,s));};
  const field=(key:keyof TaskFilters,label:string,placeholder:string)=><Field label={label}>
    <input value={draft[key]} maxLength={128} placeholder={placeholder} onInput={e=>setDraft({...draft,[key]:e.currentTarget.value})}/></Field>;
  return <div class="page ct-page">
    <PageHeader crumbs={[{label:'老板端',href:hrefOf('today')},{label:'双身份协作'}]} title="协调任务" description="从派发到验收，查看协调者与执行者的指令、报告和回复。" actions={<>
      <a class="button" href={hrefOf(PAGE,undefined,{view:'session-history'})}>执行会话指令历史</a>
      <a class="button" href={hrefOf(PAGE,undefined,{...selected,view:'playbook'})}>协调规范</a>
      <button type="button" onClick={()=>void list.refresh()} disabled={list.busy}>{refreshIcon} 刷新列表</button>
      <button type="button" class="primary" onClick={()=>setCreating(true)}><span aria-hidden="true">＋</span> 新建协调任务</button></>}/>
    <section class="panel ct-filters" aria-label="筛选协调任务">
      <div class="ct-filter-tabs" role="group" aria-label="任务状态">
        {(['all',...STATES] as StatusFilter[]).map(s=><button key={s} type="button" class={`ct-pill ct-state-${s}`} aria-pressed={s===active} onClick={()=>navigate(applied,s)}>
          {s==='blocked' && <i aria-hidden="true"/>}{stateNames[s]} <b>{counts?counts[s]:'…'}</b>
        </button>)}
      </div>
      <form class="ct-filter-form" onSubmit={e=>{e.preventDefault();navigate(draft,active);}}>
        {field('project','项目','项目 ID')}{field('coordinatorSub','协调者','名称、账号标识或 sub')}
        {field('coordinatorId','协调席位','完整会话 ID 或 default')}{field('executorSub','执行者','名称、账号标识或 sub')}{field('keyword','关键字 / 任务 ID','搜索标题或任务编号')}
        <div class="button-row"><button type="submit">筛选</button><button type="button" class="ghost" onClick={()=>{setDraft(filtersOf({}));navigate(filtersOf({}),'all');}}>重置</button></div>
      </form>
    </section>
    <section class="panel ct-list" aria-label="双身份任务列表">
      <div class="ct-list-head"><h2>{active==='all'?'全部任务':stateNames[active]}</h2><small class="hint">{counts?`已显示 ${rows.length} / ${counts[active]} 项`:'读取中'}</small></div>
      {list.error && <ErrorState message={list.error} onRetry={()=>void (rows.length&&list.hasMore?list.more():list.refresh())}/>}
      {list.busy && !rows.length && <Loading label="正在读取协调任务…" rows={3}/>}
      {!list.busy && !list.error && !rows.length && <EmptyState title="没有符合条件的协调任务">可以更改筛选条件，或新建协调任务。</EmptyState>}
      {!!rows.length && <ul class="ct-task-list">{rows.map(t=><li key={t.taskId} class="ct-task-card">
        <div class="ct-card-head"><span class="ct-project-tag" title={presentText(t.project)}>{presentText(t.projectLabel || t.project)}</span><span class="ct-version">v{t.version}</span>
          <StateBadge state={t.state}/></div>
        <h3><a href={hrefOf(PAGE,t.taskId,selected)}>{presentText(t.title)}</a></h3>
        <div class="ct-card-people"><span>协调者 <Who t={t} coordinator/></span><span>执行者 <Who t={t}/></span></div>
        <div class="ct-seat-line">协调席位 <SeatTag row={t}/></div>
        <p class="ct-latest">{t.latestAction ? <><span>{actionNames[t.latestAction.action] ?? t.latestAction.action}</span>{t.latestAction.message && ' · ' + presentText(t.latestAction.message)}</> : '暂无动作摘要'}</p>
        <div class="ct-card-foot"><time>{t.updatedAt?timeText(t.updatedAt):'更新时间未知'}</time>{t.hasReport && <span class="ct-report-flag">含报告</span>}
          <a href={hrefOf(PAGE,t.taskId,selected)} aria-label={`查看详情：${presentText(t.title)}`}>查看详情 <span aria-hidden="true">→</span></a></div>
      </li>)}</ul>}
      {list.hasMore && <div class="ct-more"><button type="button" disabled={list.busy} onClick={()=>void list.more()}>{list.busy?'正在读取…':'加载更多任务'}</button></div>}
    </section>
    {creating && <Dialog title="新建协调任务" onClose={()=>setCreating(false)}><TaskForm candidates={rows} cancel={()=>setCreating(false)}
      onSaved={id=>{setCreating(false);location.hash=hrefOf(PAGE,id,selected);}}/></Dialog>}
  </div>;
}

function TrailEvent({e,t}:{e:AuditEvent;t:TaskRow}) {
  const isCoord=e.actor===t.coordinatorSub;
  const owner=e.action==='owner_open'||e.action==='owner_message';
  const exec=!isCoord&&!owner&&(e.action==='claim'||e.action==='block'||e.action==='report');
  return <li class={`ct-event${e.action==='report'?' ct-event-report':''}`}>
    <div class="ct-node" aria-hidden="true"/>
    <article><header><span class="ct-version">v{e.version}</span><strong>{actionNames[e.action] ?? e.action}</strong>
      <span class="ct-event-actor">{owner?'老板':isCoord?'协调者':exec?'执行者':'系统'} · {isCoord?<Who t={t} coordinator/>:exec&&t.executorSub===e.actor?<Who t={t}/>:shortSub(e.actor)}</span>
      <time>{e.at?timeText(e.at):'时间未知'}</time></header>
      {e.title && <div class="ct-event-title">{presentText(e.title)}</div>}
      {e.action==='report'? <CoordinationReport markdown={e.reportMarkdown??e.message??''} assets={e.assets}/>:
        e.message && <p class="ct-body">{presentText(e.message)}</p>}
    </article>
  </li>;
}

function TaskDetail({id,params}:{id:string;params:Record<string,string>}) {
  const list=usePages<TaskList>(LIST,{taskId:id,limit:1});
  const audit=usePages<AuditList>(AUDIT,{taskId:id,limit:30});
  const t=list.pages[0]?.tasks.find(x=>x.taskId===id);
  const events=timelineOf(audit.pages);
  const [notice,setNotice]=useState('');
  const back=hrefOf(PAGE,undefined,filterArgs(filtersOf(params),readState(params.state)));
  const refresh=()=>{void list.refresh();void audit.refresh();};
  const copy=async()=>{try{await navigator.clipboard.writeText(id);setNotice('任务 ID 已复制。');}catch{setNotice('无法使用剪贴板，请选择任务 ID 后复制。');}};
  return <div class="page ct-page">
    <PageHeader crumbs={[{label:'协调任务',href:back},{label:'任务详情'}]} title={t?presentText(t.title):'协调任务详情'} actions={<>
      <a class="button" href={back}>返回列表</a><button type="button" disabled={list.busy||audit.busy} onClick={refresh}>{refreshIcon} 刷新详情</button></>}/>
    {notice && <p class="notice info" role="status">{notice}</p>}
    {list.error && <ErrorState message={list.error} onRetry={refresh}/>}
    {!t && list.busy && <Loading label="正在读取任务…" rows={2}/>}
    {!t && !list.busy && !list.error && <EmptyState title="未找到该协调任务">请核对任务 ID，或返回列表。</EmptyState>}
    {t && <>
      <section class="panel ct-summary" aria-label="任务摘要">
        <div class="ct-summary-top"><StateBadge state={t.state}/><span class="ct-version">v{t.version}</span>
          <span class="ct-project-tag" title={presentText(t.project)}>{presentText(t.projectLabel || t.project)}</span>{t.hasReport && <span class="ct-report-flag">含报告</span>}</div>
        <dl><div><dt>协调者</dt><dd><Who t={t} coordinator/></dd></div><div><dt>执行者</dt><dd><Who t={t}/></dd></div>
        <div><dt>协调席位</dt><dd><SeatTag row={t}/></dd></div><div><dt>最后更新</dt><dd>{t.updatedAt?timeText(t.updatedAt):'时间未知'}</dd></div></dl>
        <div class="ct-task-id"><span>任务 ID</span><code>{t.taskId}</code><button type="button" class="ghost tiny" onClick={()=>void copy()}>复制任务 ID</button></div>
      </section>
      <section class="panel ct-timeline" aria-label="状态时间线">
        <header class="ct-list-head"><div><h2>状态时间线</h2><span class="hint">按版本从早到晚，保留指令、报告与回复原文。</span></div>
          <span class="ct-version">{events.length} 条已载入</span></header>
        {audit.error && <ErrorState message={audit.error} onRetry={()=>void (events.length&&audit.hasMore?audit.more():audit.refresh())}/>}
        {audit.busy && !events.length && <Loading/>}
        {!audit.busy && !audit.error && !events.length && <EmptyState title="尚无审计记录"/>}
        <ol class="ct-trail">{events.map(e=><TrailEvent key={e.eventKey} e={e} t={t}/>)}</ol>
        {audit.hasMore && <div class="ct-more"><button type="button" disabled={audit.busy} onClick={()=>void audit.more()}>加载更多事件</button></div>}
      </section>
      <section class="panel ct-message" aria-label="给协调者留言"><header class="ct-list-head"><h2>给协调者留言</h2></header>
        {t.state==='done'?<p class="hint">任务已结案，时间线只读。需要继续工作时请新建协调任务。</p>:
        <TaskForm task={t} onSaved={()=>{setNotice('留言已写入任务时间线。');refresh();}}/>}</section>
    </>}
  </div>;
}

export function CoordinationTasksPage({ route }: {route:Route}) {
  if (!route.id && route.params.view==='session-history') return <SessionHistoryPage key={route.params.sessionId??''} sessionId={route.params.sessionId}/>;
  if (!route.id && route.params.view==='playbook') return <PlaybookPage initial={route.params} back={hrefOf(PAGE,undefined,filterArgs(filtersOf(route.params),readState(route.params.state)))}/>;
  return route.id ? <TaskDetail key={route.id} id={route.id} params={route.params}/> : <TaskIndex params={route.params}/>;
}
