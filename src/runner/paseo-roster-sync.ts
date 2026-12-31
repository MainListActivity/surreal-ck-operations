/** Native host adapter. Owner registration supplies the *only* IDs we inspect.
 * No discovery via global agents, no timeline, no creation, activation, send or archive. */
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { dualDisplayText } from '../dual-display-text.ts';

export type RosterRegistration = { tenantId:string; sessionId:string; registrationRevision:number };
export type PaseoObservation = {
  status:'ready'|'busy'|'needs_attention'|'offline'; online:boolean;
  archived?:boolean; provider?:string; model?:string; reasoning?:string; title?:string; pendingCount?:number;
};
type Inspect = (id:string) => Promise<PaseoObservation>;
type Deps = {
  registrations:() => Promise<RosterRegistration[]>;
  inspect:Inspect;
  observe:(registration:RosterRegistration,observation:PaseoObservation) => Promise<void>;
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const offline=():PaseoObservation=>({status:'offline',online:false});
const inaccessible=():PaseoObservation=>({...offline(),archived:true});
const exec=promisify(execFile);
const text=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=80&&
  !/[A-Za-z0-9_=-]{32,}/.test(v)&&dualDisplayText(v)===v;
// Positive grammar only. Never copy URLs, paths, punctuation used by credentials, control characters,
// permission payloads, the workspace, last usage, or arbitrary fields newly introduced by the CLI.
const tag=(v:unknown)=>text(v)&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(v)?v:undefined;
const title=(v:unknown)=>text(v)&&/^[\p{L}\p{N}][\p{L}\p{N} ._()（）-]{0,79}$/u.test(v)?v:undefined;

export function rosterProjection(id:string,value:unknown,allowClosed=true):PaseoObservation {
  if(!uuid.test(id)||!value||typeof value!=='object'||Array.isArray(value))return inaccessible();
  const row=value as Record<string,unknown>;
  if(row.Id!==id||row.Archived!==false||row.ArchivedAt!=null)return inaccessible();
  // Some commands return old snapshots when the daemon is down. Do not turn unrecognized states
  // or an unreadable permission count into 'ready'; preserve the previous verified registration.
  if(!Array.isArray(row.PendingPermissions)||row.PendingPermissions.length>10_000)return offline();
  const pendingCount=row.PendingPermissions.length;
  if(row.Status!=='idle'&&!(allowClosed&&row.Status==='closed')&&row.Status!=='running'&&row.Status!=='starting')return offline();
  const provider=tag(row.Provider),model=tag(row.Model),reasoning=tag(row.Thinking),name=title(row.Name);
  return {status:pendingCount?'needs_attention':(row.Status==='idle'||row.Status==='closed')?'ready':'busy',online:true,archived:false,pendingCount,
    ...(provider?{provider}:{}),...(model?{model}:{}),...(reasoning?{reasoning}:{}),...(name?{title:name}:{})};
}

/** Read the bounded JSON result of the production CLI's per-ID metadata verb. No shell, raw
 * stdout/stderr logging, unbounded output, inherited broker secrets or fallback to global listing. */
export function paseoRosterInspector(
  bin=process.env.SCK_PASEO_BIN??'/Applications/Paseo.app/Contents/Resources/bin/paseo',timeoutMs=3000,allowClosed=true,
):Inspect {
  return async id=>{
    if(!uuid.test(id)||!isAbsolute(bin))return offline();
    try{
      // A host-selected absolute executable. Only ordinary local discovery/runtime variables are
      // forwarded; never inject native-runner's database, identity, provider or other credentials.
      const env=Object.fromEntries(['PATH','HOME','USER','LOGNAME','TMPDIR','PASEO_HOME'].flatMap(k=>
        process.env[k]===undefined?[]:[[k,process.env[k]!]]));
      const {stdout}=await exec(bin,['inspect',id,'--json'],{shell:false,cwd:'/',env,encoding:'utf8',
        maxBuffer:128*1024,timeout:timeoutMs,killSignal:'SIGKILL',windowsHide:true});
      return rosterProjection(id,JSON.parse(stdout),allowClosed);
    }catch(error){
      // Explicit not-found/archived must disappear; transient transport gaps only mark the
      // previously confirmed entry offline. Errors may contain private metadata: never relay them.
      const e=error as {code?:unknown;stderr?:unknown}|null;
      if(e?.code===1&&typeof e.stderr==='string'){
        try{if(JSON.parse(e.stderr)?.error?.code==='AGENT_NOT_FOUND')return inaccessible();}catch{/* no usable verdict */}
      }
      return offline();
    }
  };
}
const registrationKey=(r:RosterRegistration)=>JSON.stringify([r.tenantId,r.sessionId]);
const valid=(r:RosterRegistration)=>typeof r?.tenantId==='string'&&!!r.tenantId&&typeof r?.sessionId==='string'&&
  r.sessionId.startsWith('paseo:')&&uuid.test(r.sessionId.slice(6))&&Number.isSafeInteger(r.registrationRevision)&&r.registrationRevision>=1;
const BATCH=16,PARALLEL=2;

/** Bounded round-robin. Just before a queued read, reload positive registration; the store then
 * fences every write by runner + opt-in + registration revision. No observation creates a row. */
export async function syncRosterPass(deps:Deps,after='',stopped=()=>false):Promise<string>{
  const initial=await deps.registrations();
  const ordered=[...new Map(initial.filter(valid).map(r=>[registrationKey(r),r])).entries()]
    .sort(([a],[b])=>a<b?-1:a>b?1:0);
  const selected=[...ordered.filter(([k])=>k>after),...ordered.filter(([k])=>k<=after)].slice(0,BATCH);
  let cursor=after;
  for(let i=0;i<selected.length&&!stopped();i+=PARALLEL){
    const window=selected.slice(i,i+PARALLEL);
    const granted=new Map((await deps.registrations()).filter(valid).map(r=>[registrationKey(r),r.registrationRevision]));
    if(stopped())break;
    // Join both workers even on failure: no orphaned observation may outlive this pass or DB shutdown.
    const results=await Promise.allSettled(window.map(async ([k,r])=>{
      if(granted.get(k)!==r.registrationRevision||stopped())return;
      const obs=await deps.inspect(r.sessionId.slice(6));
      if(!stopped())await deps.observe(r,obs);
    }));
    if(results.some(r=>r.status==='rejected'))throw new Error('metadata observation unavailable');
    cursor=window[window.length-1]![0];
  }
  return cursor;
}

/** Single flight; no process-wide overlapping timers, and never hold up native dispatch/drain.
 * Passes execute eagerly and then every 30s; stop before closing the DB during natural update. */
export function startPaseoRosterSync(deps:Deps,delayMs=30_000):()=>Promise<void>{
  let stopped=false,cursor='',warned=false;
  let timer:ReturnType<typeof setTimeout>|undefined,current:Promise<void>;
  const tick=()=>{
    current=syncRosterPass(deps,cursor,()=>stopped).then(next=>{cursor=next;warned=false;}).catch(()=>{
      if(!stopped&&!warned){console.warn('[roster] 已登记会话元数据暂不可用，稍后重试');warned=true;}
    }).finally(()=>{if(!stopped){timer=setTimeout(tick,delayMs);timer.unref?.();}});
  };
  tick();
  return async()=>{stopped=true;if(timer)clearTimeout(timer);await current;};
}
