/** Node-only, explicitly registered, administrator-owned diagnostics. The
 * local runner is NOT a general file sandbox. File operations are enabled
 * only when the entire ancestor chain is root-owned and not writable by the
 * runner or any non-root account, plus canonical path and fd identity checks.
 * A normal same-uid serviceHome is deliberately not sufficient evidence. */
import { constants } from 'node:fs';
import { lstat, open, realpath, opendir, readlink } from 'node:fs/promises';
import { dirname, resolve, basename } from 'node:path';
import { CompanyError } from '../core-errors.ts';
import { safeRegisteredPath, validateControlledPlan, type ControlledPathRegistration, type ControlledPlan, type ControlledCommandPolicy } from './controlled-command.ts';

type Need='safe_log_source'|'safe_file_root'|'isolated_repository';
const unavailable=(need:Need):never=>{throw new CompanyError('not_configured','缺少不可被执行端改写的可信目录链或安全源证明',false,{need:[need]});};
const maxBytes=64*1024;
const maxEntries=500;
const same=(a:{dev:number;ino:number},b:{dev:number;ino:number})=>a.dev===b.dev&&a.ino===b.ino;
function validRoot(entry:ControlledPathRegistration,need:Need):ControlledPathRegistration{
  if(!entry||!safeRegisteredPath(entry.root)||!safeRegisteredPath(entry.path)||resolve(entry.root)!==entry.root||
    resolve(entry.path)!==entry.path||!(entry.path===entry.root||entry.path.startsWith(entry.root+'/')))return unavailable(need);
  return entry;
}
async function ancestors(path:string,need:Need){
  // Check every component, not only final realpath. No writable parents,
  // symlinks, writable sticky dirs, or same-user mutable roots are accepted.
  // Under the explicit non-root runner model an untrusted caller cannot
  // replace a checked ancestor between these operations.
  const chain=['/'];let current='';
  for(const piece of path.split('/').slice(1)){current+='/'+piece;chain.push(current);}
  for(const dir of chain){
    const info=await lstat(dir);
    if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==0||(info.mode&0o022)!==0||await realpath(dir)!==dir)return unavailable(need);
  }
}
async function fileAnchor(path:string,kind:'file'|'directory'|'either',need:Need){
  if(!safeRegisteredPath(path)||resolve(path)!==path||typeof process.getuid!=='function'||process.getuid()===0||
    !Number.isInteger(constants.O_NOFOLLOW)||constants.O_NOFOLLOW===0||!Number.isInteger(constants.O_DIRECTORY)||constants.O_DIRECTORY===0)return unavailable(need);
  await ancestors(dirname(path),need);
  const before=await lstat(path);
  if(before.isSymbolicLink()||before.uid!==0||(before.mode&0o022)!==0||
    !(kind==='file'?before.isFile():kind==='directory'?before.isDirectory():before.isFile()||before.isDirectory())||
    (before.isFile()&&before.nlink!==1)||await realpath(path)!==path)return unavailable(need);
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|(before.isDirectory()?constants.O_DIRECTORY:0));
  try{
    const fd=await handle.stat();
    if(!same(before,fd)||fd.uid!==0||(fd.mode&0o022)!==0||
      (before.isFile()&&(!fd.isFile()||fd.nlink!==1))||(before.isDirectory()&&!fd.isDirectory()))return unavailable(need);
    const stable=async()=>{
      await ancestors(dirname(path),need);
      const after=await lstat(path),latest=await handle.stat();
      if(after.isSymbolicLink()||!same(before,after)||!same(before,latest)||after.uid!==0||latest.uid!==0||
        (after.mode&0o022)!==0||(latest.mode&0o022)!==0||(before.isFile()&&(after.nlink!==1||latest.nlink!==1))||
        await realpath(path)!==path)return unavailable(need);
    };
    return {handle,before,stable};
  }catch(e){await handle.close().catch(()=>undefined);throw e;}
}
// The only accepted schema for real diagnostic message lines: known
// event names and primitive non-sensitive fields. Unknown fields/events,
// free form error/body/request/customer/account text are NEVER emitted, even
// if a source owner mistakenly put them in an approved file.
const eventNames=new Set(['runner_started','runner_stopped','heartbeat','service_started','service_stopped','service_ready','service_failed','health','deploy','release','connection_error','connection_ready','request_count','error_count','retry','timeout','drain','job_started','job_finished','resource_pressure']);
const statusNames=new Set(['ok','healthy','ready','running','active','inactive','failed','blocked','pending','timeout','unknown']);
const codeNames=new Set(['timeout','connection_refused','unavailable','not_ready','permission_denied','retry','ok']);
const hiddenLine='[未识别安全日志行，已隐藏]';
export function projectSafeDiagnosticLine(value:unknown):string{
  if(typeof value!=='string'||!value.trim()||value.length>4096||/[\x00-\x1f\x7f]/.test(value))return hiddenLine;
  // A few fixed plaintext forms retain useful actual status lines, no
  // arbitrary suffix or string interpolation.
  if(/^(?:runner|service|backend) (?:started|stopped|ready|healthy|failed)$/.test(value))return value;
  if(/^version=\d{1,6}\.\d{1,6}\.\d{1,6} sha=[a-f0-9]{40}$/.test(value))return value;
  try{
    const row=JSON.parse(value) as Record<string,unknown>;
    if(!row||typeof row!=='object'||Array.isArray(row)||typeof row.event!=='string'||!eventNames.has(row.event))return hiddenLine;
    const safe:Record<string,unknown>={event:row.event};
    for(const [key,v] of Object.entries(row)){
      if(key==='event')continue;
      if((key==='status'||key==='state')&&typeof v==='string'&&statusNames.has(v))safe[key]=v;
      else if(key==='code'&&typeof v==='string'&&codeNames.has(v))safe[key]=v;
      else if(key==='level'&&typeof v==='string'&&['debug','info','warn','error'].includes(v))safe[key]=v;
      else if(key==='version'&&typeof v==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v))safe[key]=v;
      else if(key==='sha'&&typeof v==='string'&&/^[a-f0-9]{40}$/.test(v))safe[key]=v;
      else if((key==='at'||key==='time')&&typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v)&&Number.isFinite(Date.parse(v)))safe[key]=v;
      else if(['count','durationMs','exitCode','requests','errors','attempt','retryCount','memoryMb','availableMb'].includes(key)&&
              typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER)safe[key]=v;
      else if(['ok','ready','drain'].includes(key)&&typeof v==='boolean')safe[key]=v;
      else return hiddenLine;
    }
    return JSON.stringify(safe);
  }catch{return hiddenLine;}
}
export function projectSafeJournalMessages(raw:string):{stdout:string;valid:boolean}{
  const allowed=new Set(['MESSAGE','PRIORITY','__CURSOR','__REALTIME_TIMESTAMP','__MONOTONIC_TIMESTAMP','_BOOT_ID','__SEQNUM','__SEQNUM_ID']);
  const out:string[]=[];
  for(const line of raw.trim().split(/\r?\n/)){
    if(!line.trim())continue;
    try{
      const row=JSON.parse(line) as Record<string,unknown>;
      if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!allowed.has(k)))return {stdout:'',valid:false};
      const pri=/^[0-7]$/.test(String(row.PRIORITY??''))?'priority='+String(row.PRIORITY)+' ':'';
      out.push(pri+projectSafeDiagnosticLine(row.MESSAGE));
    }catch{return {stdout:'',valid:false};}
  }
  return {stdout:out.join('\n'),valid:true};
}
/** Bounded real fd read of an explicitly approved immutable-administrator
 * path. The exact path isn't sent in a returned projection. */
async function protectedRead(path:string,need:Need,tail=false,max=maxBytes){
  const opened=await fileAnchor(path,'file',need);
  try{
    const size=opened.before.size,offset=tail?Math.max(0,size-max):0;
    if(!tail&&size>max)return unavailable(need);
    const bytes=Buffer.alloc(Math.min(max,Math.max(0,size-offset)));
    const result=await opened.handle.read(bytes,0,bytes.length,offset);
    await opened.stable();
    const after=await opened.handle.stat();
    // Rotation/modification during the read is a new observation; do not
    // release a potentially mixed result. Retry with a later approved job.
    if(after.size!==opened.before.size||after.mtimeMs!==opened.before.mtimeMs)return unavailable(need);
    let data=bytes.subarray(0,result.bytesRead).toString('utf8');
    if(offset){const nl=data.indexOf('\n');data=nl===-1?'':data.slice(nl+1);}
    return {data,truncated:offset>0};
  }finally{await opened.handle.close();}
}
function safeName(v:string):string|undefined{
  // Known nonsensitive release/container filenames only; arbitrary names may
  // themselves contain customer identifiers. Counts reflect all sampled
  // entries, unknown names are not exposed.
  return /^(?:[a-f0-9]{7,40}|v?\d{1,6}\.\d{1,6}\.\d{1,6}|runtime|release\.json|manifest\.json|current|plugin-releases|logs|server\.js)$/.test(v)?v:undefined;
}
type Projection={stdout:string;truncated:boolean};
export async function executeControlledFileProjection(plan:ControlledPlan,policy:ControlledCommandPolicy):Promise<Projection>{
  if(!['log-tail','dir-list','dir-stat','dir-link','repo-head','repo-status','repo-log'].includes(plan.kind))return unavailable('safe_file_root');
  const p=validateControlledPlan(plan,policy) as Extract<ControlledPlan,{kind:'log-tail'|'dir-list'|'dir-stat'|'dir-link'|'repo-head'|'repo-status'|'repo-log'}>;
  const repo=p.kind==='repo-head'||p.kind==='repo-status'||p.kind==='repo-log';
  const need:Need=repo?'isolated_repository':p.kind==='log-tail'?'safe_log_source':'safe_file_root';
  // No Git executable is launched in an arbitrary repository, regardless
  // of purported configuration. status/log remain explicitly unavailable
  // until real OS isolation for Git helpers/config/hooks is established.
  if(p.kind==='repo-status'||p.kind==='repo-log')return unavailable('isolated_repository');
  const map=repo?policy.repositories:p.kind==='log-tail'?policy.logFiles:policy.directories;
  try{
    if(!map||!Object.hasOwn(map,p.sourceId))return unavailable(need);
    const entry=validRoot(map[p.sourceId]!,need);
    await ancestors(entry.root,need);
    if(p.kind==='log-tail'){
      if(!entry.root.endsWith('/logs')||!entry.path.startsWith(entry.root+'/')||!(/\.(?:log|jsonl)$/.test(entry.path)))return unavailable(need);
      const read=await protectedRead(entry.path,need,true);
      const rows=read.data.replace(/\n$/,'').split(/\r?\n/).filter(Boolean).slice(-p.lines);
      return {stdout:rows.map(projectSafeDiagnosticLine).join('\n'),truncated:read.truncated};
    }
    if(p.kind==='repo-head'){
      // Read only the fixed HEAD and its one safe loose ref. Never invoke Git
      // or open .git/config, hooks, gitfile, packed-refs, alternates, helpers.
      const dir=entry.path;
      await ancestors(dir,need);
      const head=(await protectedRead(dir+'/.git/HEAD',need,false,128)).data.trim();
      let sha=head;
      if(/^ref: refs\/heads\/[A-Za-z0-9][A-Za-z0-9_.\/-]{0,120}$/.test(head)){
        const ref=dir+'/.git/'+head.slice(5);
        if(!safeRegisteredPath(ref)||resolve(ref)!==ref)return unavailable(need);
        sha=(await protectedRead(ref,need,false,128)).data.trim();
      }
      if(!/^[a-f0-9]{40}$/.test(sha))return unavailable(need);
      return {stdout:'sha='+sha,truncated:false};
    }
    if(p.kind==='dir-link'){
      await ancestors(dirname(entry.path),need);
      const before=await lstat(entry.path);
      if(!before.isSymbolicLink()||before.uid!==0)return unavailable(need);
      const raw=await readlink(entry.path),target=resolve(dirname(entry.path),raw);
      if(!safeRegisteredPath(target)||!(target===entry.root||target.startsWith(entry.root+'/'))||await realpath(target)!==target)return unavailable(need);
      await ancestors(target,need);
      const after=await lstat(entry.path),again=await readlink(entry.path);
      if(!same(before,after)||!after.isSymbolicLink()||after.uid!==0||again!==raw)return unavailable(need);
      const name=safeName(basename(target));
      return {stdout:'targetWithinRegisteredRoot=true'+(name?'\ntarget='+name:''),truncated:false};
    }
    const opened=await fileAnchor(entry.path,p.kind==='dir-list'?'directory':'either',need);
    try{
      if(p.kind==='dir-stat'){
        await opened.stable();
        return {stdout:['kind='+(opened.before.isDirectory()?'directory':'file'),'sizeBytes='+opened.before.size,
          'mode='+(opened.before.mode&0o777).toString(8),'modifiedAt='+opened.before.mtime.toISOString()].join('\n'),truncated:false};
      }
      const iterator=await opendir(entry.path);
      const rows:string[]=[];let directories=0,files=0,other=0,seen=0,truncated=false;
      try{for(;;){
        const ent=await iterator.read();if(!ent)break;
        if(seen>=maxEntries){truncated=true;break;}seen++;
        if(ent.isDirectory())directories++;else if(ent.isFile())files++;else other++;
        const name=safeName(ent.name);
        if(name&&(ent.isDirectory()||ent.isFile()))rows.push((ent.isDirectory()?'directory':'file')+' '+name);
      }}finally{await iterator.close();}
      await opened.stable();
      return {stdout:['sampled='+seen,'directories='+directories,'files='+files,'other='+other,...rows].join('\n'),truncated};
    }finally{await opened.handle.close();}
  }catch(error){if(error instanceof CompanyError)throw error;return unavailable(need);}
}
