import {useEffect,useRef,useState} from 'preact/hooks';
import {outcomeText,runCommand} from './api.ts';
import {EmptyState,ErrorState,Field,Loading,PageHeader,timeText} from './common.tsx';
import {hrefOf} from './model.ts';
import {actionNames} from './coordination-tasks.ts';

type Summary={eventKey:string;at:string;taskId:string;taskTitle?:string;project:string;coordinatorId:string;coordinatorSub:string;
  action:string;messagePreview:string;messageLength:number};
type List={events:Summary[];nextCursor:string|null};
const command='mcp.session_roster.history',page='coordination-tasks' as const;
const sessionPattern=/^(?:cloud:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|paseo:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
function Journal({sessionId}:{sessionId:string}) {
  const [rows,setRows]=useState<Summary[]>([]),[cursor,setCursor]=useState<string|null>(null),[loading,setLoading]=useState(true);
  const [failure,setFailure]=useState(''),[detail,setDetail]=useState<{key:string;message?:string;error?:string}|null>(null);
  const gen=useRef(0),detailGen=useRef(0),busy=useRef(false);
  async function load(after?:string){
    if(busy.current)return;
    const n=++gen.current;busy.current=true;setLoading(true);setFailure('');
    try{
      const out=await runCommand<List>(command,{sessionId,limit:15,...(after?{cursor:after}:{})});
      if(n!==gen.current)return;
      if(out.kind!=='ok'){setFailure(outcomeText(out,'读取失败'));return;}
      setRows(prev=>after?[...prev,...out.result.events]:out.result.events);setCursor(out.result.nextCursor);
    }catch{if(n===gen.current)setFailure('暂时无法读取指令，请重试。');}
    finally{if(n===gen.current){busy.current=false;setLoading(false);}}
  }
  useEffect(()=>{void load();return()=>{gen.current++;detailGen.current++;busy.current=false;};},[sessionId]);
  async function open(key:string){
    const n=++detailGen.current;
    if(detail?.key===key){setDetail(null);return;}
    setDetail({key});
    try{
      const out=await runCommand<{event:{eventKey:string;message:string}}>(command,{sessionId,eventKey:key});
      if(n!==detailGen.current)return;
      if(out.kind!=='ok'){setDetail({key,error:outcomeText(out,'全文读取失败')});return;}
      if(out.result.event?.eventKey!==key||typeof out.result.event.message!=='string')throw Error('invalid projection');
      setDetail({key,message:out.result.event.message});
    }catch{if(n===detailGen.current)setDetail({key,error:'无法确认此条指令的全文。'});}
  }
  return <section class="panel ct-timeline" aria-label="公司已发指令">
    <header class="ct-list-head"><h2>已发指令</h2><span class="hint">新到旧 · 已载入 {rows.length} 条</span></header>
    {loading&&!rows.length&&<Loading/>}
    {failure&&<ErrorState message={failure} onRetry={()=>void load(cursor??undefined)}/>}
    {!loading&&!failure&&!rows.length&&<EmptyState title="该会话没有可见的公司已发指令"/>}
    <ol class="ct-history-list">{rows.map(r=><li key={r.eventKey} class="ct-history-row">
      <header><strong>{actionNames[r.action]??r.action}</strong> · <time dateTime={r.at}>{timeText(r.at)}</time></header>
      <p><a href={hrefOf(page,r.taskId)}>{r.taskTitle||r.taskId}</a> · {r.project}</p>
      <div>协调者：{r.coordinatorSub} · 席位：{r.coordinatorId}</div>
      <p>{r.messagePreview}</p>
      <button type="button" class="ghost" aria-expanded={detail?.key===r.eventKey} onClick={()=>void open(r.eventKey)}>{detail?.key===r.eventKey?'收起全文':'查看全文'}（{r.messageLength} 字）</button>
      {detail?.key===r.eventKey&&(detail.error?<p role="alert">{detail.error}</p>:detail.message===undefined?<Loading/>:
        <div class="ct-history-text" aria-label="指令全文"><pre>{detail.message}</pre></div>)}
    </li>)}</ol>
    {cursor&&<div class="ct-more"><button type="button" disabled={loading} onClick={()=>void load(cursor)}>加载更多指令</button></div>}
  </section>;
}
export function SessionHistoryPage({sessionId}:{sessionId?:string}){
  const [draft,setDraft]=useState(sessionId??''),[known,setKnown]=useState<string[]>([]),[err,setErr]=useState('');
  useEffect(()=>{let live=true;
    if(!sessionId)void runCommand<{sessions:{sessionId:string}[]}>('mcp.session_roster.list',{}).then(out=>{
      if(live&&out.kind==='ok')setKnown(out.result.sessions.map(s=>s.sessionId).filter(id=>sessionPattern.test(id)));
    }).catch(()=>{});
    return()=>{live=false;};
  },[sessionId]);
  return <div class="page ct-page ct-history-page">
    <PageHeader title="执行会话指令历史" crumbs={[{label:'协调任务',href:hrefOf(page)},{label:'会话审计'}]}
      description="跨协调席位查看公司系统发给指定执行会话的指令。不包含私人聊天、报告或内部提示词。"/>
    <form class="panel ct-filters" onSubmit={e=>{e.preventDefault();const id=draft.trim();
      if(!sessionPattern.test(id)){setErr('请输入完整的 cloud: 或 paseo: 执行会话 ID。');return;}
      setErr('');location.hash=hrefOf(page,undefined,{view:'session-history',sessionId:id});}}>
      <Field label="执行会话 ID"><input value={draft} maxLength={135} list="ct-history-slots" placeholder="cloud:… 或 paseo:…" onInput={e=>setDraft(e.currentTarget.value)}/>
        <datalist id="ct-history-slots">{known.map(id=><option key={id} value={id}/>)}</datalist></Field>
      <button type="submit" class="button">查询历史</button>{err&&<p role="alert">{err}</p>}
    </form>
    {sessionId&&(sessionPattern.test(sessionId)?<Journal key={sessionId} sessionId={sessionId}/>:<p role="alert">执行会话 ID 格式不正确。</p>)}
  </div>;
}
