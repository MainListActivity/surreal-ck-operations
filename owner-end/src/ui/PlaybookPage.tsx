import {useEffect,useRef,useState} from 'preact/hooks';
import {runCommand,type Outcome} from './api.ts';
import {PageHeader,Field,Loading} from './common.tsx';
import {clientTimeZone,timeText} from './local-time.ts';
import {draftError,layerText,limitFor,previewDraft,SCENES,type Layer,type PlaybookView,type Scope,type Target} from './playbook.ts';

const titles:Record<Layer,string>={global:'全局规范',scene:'按场景',project:'按项目'};
const scenes:Record<Scope,string>={'company.self_upgrade':'公司自升级','product.iterate':'产品迭代','product.ops':'产品运维'};
function failed(out:Exclude<Outcome<unknown>,{kind:'ok'}>):string {
  if(out.kind==='pending')return '请求仍在处理。请稍后读取最新版本核对。';
  if(out.code==='conflict'||out.status===409)return '版本冲突：其他窗口已修改规范。本次没有覆盖最新版。请读取最新版本，核对后再保存。';
  if(out.code==='forbidden'||out.status===403)return '没有老板权限，不能读取或修改规范。';
  if(out.code==='invalid'||out.status===400)return '未保存：请检查层、项目、字数及是否包含密钥、令牌、登录或签名链接。';
  return '未能确认结果。请检查连接后重试；相同写入会复用请求编号。';
}
/** Only the user-selected layer and server-registered identifiers enter the
 * hash. Draft text and request keys never enter a URL, storage or log. */
export function PlaybookPage({back,initial}:{back:string;initial:Record<string,string>}) {
  const [identity,setIdentity]=useState<'coordinator'|'executor'>(initial.identity==='executor'?'executor':'coordinator');
  const [scope,setScope]=useState<Scope>(SCENES.includes(initial.scope as Scope)?initial.scope as Scope:SCENES[0]);
  const [layer,setLayer]=useState<Layer>((initial.layer==='scene'&&identity==='coordinator')||initial.layer==='project'?initial.layer:'global');
  const [projectKey,setProjectKey]=useState(initial.projectKey??'');
  const [previewIds,setPreviewIds]=useState<string[]>([]);
  const [doc,setDoc]=useState<PlaybookView|null>(null),[draft,setDraft]=useState<string|undefined>();
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
  const [restore,setRestore]=useState(false),[conflict,setConflict]=useState(false);
  const [hashState,setHashState]=useState<{text:string;hash:string}|null>(null);
  const pending=useRef<{body:string;requestKey:string}|undefined>(undefined), alive=useRef(true), latch=useRef(false);
  const ids=doc?.projectIds??[];
  const project=ids.includes(projectKey)?projectKey:ids[0]??'';
  const target:Target=layer==='global'?{layer}:{layer,key:layer==='scene'?scope:project};
  const selectedProjects=[...new Set([...previewIds.filter(id=>ids.includes(id)),...(layer==='project'&&project?[project]:[])])].sort();
  const current=doc&&(identity==='executor'&&doc.current.executor?{...doc.current.executor,scenes:{}}:doc.current);
  const defaults=doc&&(identity==='executor'&&doc.defaults.executor?{...doc.defaults.executor,scenes:{}}:doc.defaults);
  const saved=current?layerText(current,target):'', value=draft??saved, dirty=draft!==undefined&&draft!==saved;
  const original=defaults?layerText(defaults,target):'';
  const previewText=doc&&current&&defaults?previewDraft(current,scope,selectedProjects,dirty?{target,value}:undefined,identity==='coordinator'&&doc.coordinatorRules?{rules:doc.coordinatorRules,builtinGlobal:defaults.global}:undefined):'';
  const draftProblem=dirty?draftError(layer,value):'';
  useEffect(()=>{
    if(!doc)return;
    let current=true;
    // If hash calculation is unavailable, don't substitute a hash of another
    // scene. The server's hash is only for the exact markdown it returned.
    if(globalThis.crypto?.subtle) void crypto.subtle.digest('SHA-256',new TextEncoder().encode(previewText))
      .then(b=>{if(current)setHashState({text:previewText,hash:[...new Uint8Array(b).slice(0,8)].map(v=>v.toString(16).padStart(2,'0')).join('')});}).catch(()=>{});
    return ()=>{current=false;};
  },[doc,previewText]);
  const hash=doc?.preview.playbookMarkdown===previewText?doc.preview.playbookHash:hashState?.text===previewText?hashState.hash:'…';
  const read=async(keep=false)=>{
    if(latch.current)return;
    latch.current=true;setBusy(true);setError('');setRestore(false);
    try{
      const out=await runCommand<PlaybookView>('mcp.playbook.get',{...(identity==='executor'?{identity}:{}),scope,projects:selectedProjects});
      if(!alive.current)return;
      if(out.kind!=='ok'){setError(failed(out));return;}
      setDoc(out.result);if(!keep)setDraft(undefined);
      setConflict(false);pending.current=undefined;
      setNotice(keep?'已载入最新版本，草稿已保留。请核对当前生效内容，再决定是否保存。':'');
    } catch {if(alive.current)setError('读取失败，请重试。');}
    finally{latch.current=false;if(alive.current)setBusy(false);}
  };
  useEffect(()=>{alive.current=true;void read();return()=>{alive.current=false;};},[]);
  useEffect(()=>{
    if(!doc)return;
    const [path,query='']=location.hash.split('?');
    const qs=new URLSearchParams(query);
    qs.set('view','playbook');
    if(identity==='executor')qs.set('identity',identity);else qs.delete('identity');
    if(layer==='global')qs.delete('layer');else qs.set('layer',layer);
    if(scope===SCENES[0])qs.delete('scope');else qs.set('scope',scope);
    if(layer==='project'&&project)qs.set('projectKey',project);else qs.delete('projectKey');
    const hash=path+'?'+qs.toString();
    if(hash!==location.hash)history.replaceState(history.state,'',hash);
  },[doc,scope,layer,project,identity]);
  useEffect(()=>{
    if(!dirty)return;
    const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue='';};
    window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
  },[dirty]);
  const save=async(reset:boolean)=>{
    if(!doc||latch.current||conflict||(!reset&&(!dirty||draftProblem))||(layer==='project'&&!project))return;
    const body={...target,...(identity==='executor'?{identity}:{}),value:reset?null:value,expectedVersion:doc.version,scope,projects:selectedProjects};
    const serialized=JSON.stringify(body);
    if(pending.current?.body!==serialized)pending.current={body:serialized,requestKey:crypto.randomUUID()};
    const requestKey=pending.current.requestKey;
    latch.current=true;setBusy(true);setError('');setNotice('');setRestore(false);
    try{
      const out=await runCommand<PlaybookView>('mcp.playbook.set',{...body,requestKey});
      if(!alive.current)return;
      if(out.kind!=='ok'){setError(failed(out));if(out.kind==='error'&&(out.code==='conflict'||out.status===409))setConflict(true);return;}
      if(!out.result||!Number.isSafeInteger(out.result.version)||out.result.version<=doc.version){
        setError('未收到明确版本回执，请读取最新版本核对。');return;
      }
      setDoc(out.result);setDraft(undefined);pending.current=undefined;setNotice(reset?'已恢复此层内置默认。':'已保存。下次读取席位或领单时生效。');
    } catch {if(alive.current)setError('未能确认保存结果。保留相同内容重试会复用请求编号。');}
    finally {latch.current=false;if(alive.current)setBusy(false);}
  };
  function changeTarget(next:()=>void){if(!busy&&!dirty){next();setDraft(undefined);setError('');setNotice('');setRestore(false);}}
  return <div class="page ct-page pb-page">
    <PageHeader crumbs={[{label:'协调任务',href:back},{label:'工作规范'}]} title="协调规范"
      description="把所有席位都遵守的工作方式写在全局；场景和项目只补充差异。规范不改变授权。"
      actions={<a class="button" href={back} onClick={e=>{if(dirty&&!window.confirm('放弃尚未保存的草稿并返回？'))e.preventDefault();}}>返回协调任务</a>}/>
    {!doc&&busy&&<Loading label="正在读取规范…" rows={3}/>}
    {error&&<div class="notice err" role="alert">{error} <button type="button" disabled={busy} onClick={()=>void read(dirty)}>读取最新版本{dirty?'并保留草稿':''}</button></div>}
    {notice&&<p class="notice ok" role="status">{notice}</p>}
    {doc&&<>
      <div class="pb-meta" aria-label="规范版本"><strong>版本 v{doc.version}</strong><span>{dirty?'草稿 hash':'预览 hash'} <code>{hash}</code></span>
        <span>最近更新 <time dateTime={doc.updatedAt??undefined}>{doc.updatedAt?timeText(doc.updatedAt):'尚未自定义'}</time>（{clientTimeZone()}）</span></div>
      <div class="pb-layout">
        <section class="panel pb-panel" aria-label="规范编辑器">
          <h2>编辑规范</h2>
          {doc.current.executor&&<div class="ct-filter-tabs" role="group" aria-label="编辑身份">{(['coordinator','executor'] as const).map(i=>
            <button type="button" key={i} class="ct-pill" aria-pressed={identity===i} disabled={busy||dirty} onClick={()=>changeTarget(()=>{setIdentity(i);if(i==='executor'&&layer==='scene')setLayer('global');})}>{i==='executor'?'执行者':'协调者'}</button>)}</div>}
          <div class="ct-filter-tabs" role="group" aria-label="编辑层">{(Object.keys(titles) as Layer[]).filter(l=>identity!=='executor'||l!=='scene').map(l=>
            <button type="button" key={l} class="ct-pill" aria-pressed={l===layer} disabled={busy||(dirty&&l!==layer)} onClick={()=>changeTarget(()=>setLayer(l))}>{titles[l]}</button>)}</div>
          {layer==='project'&&<Field label="编辑项目"><select value={project} disabled={busy||dirty||!ids.length} onChange={e=>changeTarget(()=>setProjectKey(e.currentTarget.value))}>
            {!ids.length&&<option value="">无已登记项目</option>}{ids.map(p=><option key={p} value={p}>{p}</option>)}</select></Field>}
          {layer==='scene'&&<div class="hint">编辑场景：{scope}。在右侧预览中选择其他场景。</div>}
          <Field label={layer==='global'?'全局正文':'叠加正文'} count={Array.from(value).length} max={limitFor(layer)} error={draftProblem}
            hint={dirty?'当前有未保存修改。保存或放弃后可切换编辑层。':'仅保存这一层，不影响其他层。请勿写入凭据或签名链接。'}>
            <textarea aria-label="规范正文" value={value} rows={9} disabled={busy||(layer==='project'&&!project)} maxLength={limitFor(layer)*2}
              onInput={e=>{setDraft(e.currentTarget.value);setRestore(false);setNotice('');if(!conflict)setError('');}}/>
          </Field>
          {dirty&&<details class="pb-baseline"><summary>对照当前生效内容</summary><pre>{saved||'此层没有叠加内容'}</pre></details>}
          <div class="button-row"><button type="button" class="primary" disabled={busy||conflict||!dirty||!!draftProblem} onClick={()=>void save(false)}>保存本层</button>
            <button type="button" disabled={busy||conflict||(layer==='project'&&!project)} onClick={()=>setRestore(true)}>恢复此层默认</button>
            {dirty&&<button type="button" class="ghost" disabled={busy} onClick={()=>{setDraft(undefined);setRestore(false);}}>放弃草稿</button>}</div>
          {restore&&<div class="pb-confirm" role="group" aria-label="确认恢复"><strong>仅恢复当前层，其他层保持不变。</strong><pre>{original||'此层默认无叠加内容'}</pre>
            <div class="button-row"><button type="button" onClick={()=>setRestore(false)}>取消</button><button type="button" class="primary" onClick={()=>void save(true)}>确认恢复默认</button></div></div>}
          <p class="hint">保存时核对版本 v{doc.version}，不会覆盖其他窗口的新修改。</p>
        </section>
        <section class="panel pb-panel pb-preview" aria-label="席位规范预览"><h2>{identity==='executor'?'执行者领单收到的规范':'席位收到的规范'}</h2>
          <Field label="预览场景"><select value={scope} disabled={identity==='executor'||busy||(dirty&&layer==='scene')} onChange={e=>{setScope(e.currentTarget.value as Scope);if(layer==='scene'){setDraft(undefined);setNotice('');setRestore(false);}}}>
            {SCENES.map(s=><option key={s} value={s}>{scenes[s]} · {s}</option>)}</select></Field>
          <details class="pb-projects"><summary>叠加项目（{selectedProjects.length}）</summary><div>{ids.length?ids.map(id=>
            <label key={id}><input type="checkbox" value={id} checked={selectedProjects.includes(id)} disabled={busy||(layer==='project'&&id===project)}
              onChange={e=>setPreviewIds(e.currentTarget.checked?[...previewIds,id]:previewIds.filter(p=>p!==id))}/>{id}</label>):'无已登记项目'}</div></details>
          <small class="hint">{dirty?'预览含未保存草稿':'当前生效预览'} · {identity==='executor'?'全局 → 项目':'全局 → 场景 → 项目'}</small>
          <pre class="pb-markdown" data-testid="playbook-preview">{previewText}</pre>
        </section>
      </div>
    </>}
  </div>;
}
