/** Node-only owner-registered diagnostics. Every path component is held
 * and opened relative to its checked parent's fd, with no-follow and
 * before/after identity/owner/permission verification. */
import { lstatSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { CompanyError } from '../core-errors.ts';
import { safeRegisteredPath, validateControlledPlan, type ControlledPathRegistration, type ControlledPlan, type ControlledCommandPolicy } from './controlled-command.ts';
import { fileUnavailable as unavailable, holdRegisteredPath, sameControlledInode, stableSymlinkOwner, type ControlledFileNeed as Need, type HeldPath } from './controlled-dirfd.ts';
import { diagnosticLogLines, redactDiagnosticLog } from './diagnostic-log-redaction.ts';
export { projectSafeDiagnosticLine,projectSafeJournalMessages } from './diagnostic-log-redaction.ts';

const maxBytes=64*1024;
const maxEntries=500;
function validRoot(entry:ControlledPathRegistration,need:Need):ControlledPathRegistration{
  if(!entry||!safeRegisteredPath(entry.root)||!safeRegisteredPath(entry.path)||resolve(entry.root)!==entry.root||
    resolve(entry.path)!==entry.path||!(entry.path===entry.root||entry.path.startsWith(entry.root+'/')))return unavailable(need);
  return entry;
}
/** Only registered descendants or fixed repository metadata paths. */
async function protectedRead(path:string,need:Need,tail=false,max=maxBytes,anchor?:HeldPath){
  const opened=await holdRegisteredPath(path,'file',need,anchor?[anchor]:[]);
  try{return opened.read(max,tail);}finally{opened.close();}
}
function safeName(v:string):string|undefined{
  // Known nonsensitive release/container filenames only.
  return /^(?:[a-f0-9]{7,40}|v?\d{1,6}\.\d{1,6}\.\d{1,6}|runtime|release\.json|manifest\.json|current|plugin-releases|logs|native-mac-native\.log|dispatcher\.log|server\.js)$/.test(v)?v:undefined;
}
type Projection={stdout:string;truncated:boolean};
const commitSha=/^[a-f0-9]{40}$/;
const looseRef=/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_.\/-]{0,120}$/;
async function repositoryHead(dir:string,gitRoot:HeldPath):Promise<string>{
  // No Git executable, config, gitfiles, alternates, hooks, helpers or worktree reads.
  const need:Need='isolated_repository';
  const head=(await protectedRead(dir+'/.git/HEAD',need,false,128,gitRoot)).bytes.toString('utf8').trim();
  let sha=head;
  if(head.startsWith('ref: ')){
    const ref=head.slice(5);
    if(!looseRef.test(ref)||!safeRegisteredPath(dir+'/.git/'+ref)||resolve(dir+'/.git/'+ref)!==dir+'/.git/'+ref)return unavailable(need);
    sha=(await protectedRead(dir+'/.git/'+ref,need,false,128,gitRoot)).bytes.toString('utf8').trim();
  }
  if(!commitSha.test(sha))return unavailable(need);
  return sha;
}
/** Conservative linear history only. Exact SHA-addressed loose commit
 * objects, bounded compressed and expanded sizes, verified object hash.
 * No packed objects, arbitrary tree/blob reads, Git process, alternates
 * or approximation of merge history order. */
async function repositoryLog(dir:string,head:string,lines:number,gitRoot:HeldPath):Promise<Projection>{
  const need:Need='isolated_repository',out:string[]=[],visited=new Set<string>();
  let sha=head;
  for(let i=0;i<lines;i++){
    if(!commitSha.test(sha)||visited.has(sha))return unavailable(need);
    visited.add(sha);
    const compressed=(await protectedRead(dir+'/.git/objects/'+sha.slice(0,2)+'/'+sha.slice(2),need,false,maxBytes,gitRoot)).bytes;
    const data=inflateSync(compressed,{maxOutputLength:maxBytes});
    const zero=data.indexOf(0);
    if(zero<0||zero>24||!/^commit [0-9]+$/.test(data.subarray(0,zero).toString())||
       Number(data.subarray(7,zero).toString())!==data.length-zero-1||createHash('sha1').update(data).digest('hex')!==sha)return unavailable(need);
    const body=data.subarray(zero+1).toString('utf8'),split=body.indexOf('\n\n');
    if(split<0)return unavailable(need);
    const headers=body.slice(0,split).split('\n'),parents=headers.filter(v=>v.startsWith('parent ')).map(v=>v.slice(7));
    if(!headers.length||!/^tree [a-f0-9]{40}$/.test(headers[0]!)||parents.length>1||parents.some(v=>!commitSha.test(v)))return unavailable(need);
    // First paragraph is Git's oneline subject. Redact the full message
    // before selecting it so multi-line credential blocks remain masked.
    const subject=redactDiagnosticLog(body.slice(split+2)).trimStart().split(/\n[ \t]*\n/,1)[0]!.replace(/\s+/g,' ').trim();
    out.push(sha.slice(0,7)+' '+(subject||'[提交摘要为空]').slice(0,512));
    if(!parents[0])break;
    sha=parents[0];
  }
  if(await repositoryHead(dir,gitRoot)!==head)return unavailable(need);
  return {stdout:out.join('\n'),truncated:false};
}
/** Only the explicitly registered current symlink, via checked parent fd
 * and independently held in-root target fd chain. */
async function currentLink(entry:ControlledPathRegistration,need:Need,withStat:boolean,parent:HeldPath):Promise<Projection>{
  if(basename(entry.path)!=='current'||dirname(entry.path)!==entry.root)return unavailable(need);
  parent.verify();
  {
    const before=lstatSync(entry.path);
    if(!stableSymlinkOwner(before))return unavailable(need);
    const raw=parent.readChildLink('current'),target=resolve(entry.root,raw);
    // Never normalize a raw traversal or intermediate symlink into an
    // apparently valid target. Only a direct, exact release path.
    const relative=target.slice(entry.root.length+1);
    if(!safeRegisteredPath(target)||!target.startsWith(entry.root+'/')||
      !/^plugin-releases\/[a-f0-9]{40}(?:\/runtime)?$/.test(relative)||!(raw===target||raw===relative))return unavailable(need);
    const held=await holdRegisteredPath(target,'directory',need,[parent]);
    try{
      const current=lstatSync(entry.path),rawAgain=parent.readChildLink('current');
      if(!stableSymlinkOwner(current)||!sameControlledInode(before,current)||before.ctimeMs!==current.ctimeMs||rawAgain!==raw)return unavailable(need);
      parent.verify();const stat=held.verify();
      const visible=relative.split('/').every(v=>safeName(v));
      const rows=['targetWithinRegisteredRoot=true',...(visible?['target='+relative]:[])];
      if(withStat)rows.push('kind=symlink','targetKind=directory','sizeBytes='+stat.size,
        'mode='+(stat.mode&0o777).toString(8),'modifiedAt='+stat.mtime.toISOString());
      return {stdout:rows.join('\n'),truncated:false};
    }finally{held.close();}
  }
}
export async function executeControlledFileProjection(plan:ControlledPlan,policy:ControlledCommandPolicy):Promise<Projection>{
  if(!['log-tail','dir-list','dir-stat','dir-link','repo-head','repo-status','repo-log'].includes(plan.kind))return unavailable('safe_file_root');
  const p=validateControlledPlan(plan,policy) as Extract<ControlledPlan,{kind:'log-tail'|'dir-list'|'dir-stat'|'dir-link'|'repo-head'|'repo-status'|'repo-log'}>;
  const repo=p.kind==='repo-head'||p.kind==='repo-status'||p.kind==='repo-log';
  const need:Need=repo?'isolated_repository':p.kind==='log-tail'?'safe_log_source':'safe_file_root';
  // status --short can read arbitrary worktree contents and use filters,
  // fsmonitor, submodule helpers. No verified OS sandbox for those reads.
  if(p.kind==='repo-status')return unavailable('isolated_repository');
  const map=repo?policy.repositories:p.kind==='log-tail'?policy.logFiles:policy.directories;
  try{
    if(!map||!Object.hasOwn(map,p.sourceId))return unavailable(need);
    const entry=validRoot(map[p.sourceId]!,need);
    const root=await holdRegisteredPath(entry.root,'directory',need);
    try{
      if(p.kind==='log-tail'){
        if(!entry.root.endsWith('/logs')||!entry.path.startsWith(entry.root+'/')||!(/\.(?:log|jsonl)$/.test(entry.path)))return unavailable(need);
        const read=await protectedRead(entry.path,need,true,maxBytes,root),text=read.bytes.toString('utf8');
        const first=read.truncatedStart?text.indexOf('\n'):-1;
        const completeStart=read.truncatedStart?(first<0?'':text.slice(first+1)):text;
        const truncatedEnd=!!completeStart&&!completeStart.endsWith('\n');
        const complete=truncatedEnd?completeStart.slice(0,completeStart.lastIndexOf('\n')+1):completeStart;
        root.verify();
        return {stdout:diagnosticLogLines(complete,p.lines,{truncatedStart:read.truncatedStart}).join('\n'),
          truncated:read.truncatedStart||truncatedEnd};
      }
      if(p.kind==='repo-head'||p.kind==='repo-log'){
        const repoRoot=await holdRegisteredPath(entry.path,'directory',need,[root]);
        try{
          const gitRoot=await holdRegisteredPath(entry.path+'/.git','directory',need,[repoRoot]);
          try{
            const sha=await repositoryHead(entry.path,gitRoot);
            const result=p.kind==='repo-log'?await repositoryLog(entry.path,sha,p.lines,gitRoot):{stdout:'sha='+sha,truncated:false};
            gitRoot.verify();repoRoot.verify();root.verify();return result;
          }finally{gitRoot.close();}
        }finally{repoRoot.close();}
      }
      if(p.kind==='dir-link'||(p.kind==='dir-stat'&&basename(entry.path)==='current'&&dirname(entry.path)===entry.root&&lstatSync(entry.path).isSymbolicLink())){
        const result=await currentLink(entry,need,p.kind==='dir-stat',root);root.verify();return result;
      }
      const opened=await holdRegisteredPath(entry.path,p.kind==='dir-list'?'directory':'either',need,[root]);
      try{
        if(p.kind==='dir-stat'){
          const stat=opened.verify();root.verify();
          return {stdout:['kind='+(stat.isDirectory()?'directory':'file'),'sizeBytes='+stat.size,
            'mode='+(stat.mode&0o777).toString(8),'modifiedAt='+stat.mtime.toISOString()].join('\n'),truncated:false};
        }
        const sample=opened.list(maxEntries);
        let directories=0,files=0,other=0;const rows:string[]=[];
        for(const item of sample.rows){
          // DT_DIR=4 and DT_REG=8. Do not follow unknown or special entries.
          if(item.type===4)directories++;else if(item.type===8)files++;else other++;
          const name=safeName(item.name);
          if(name&&(item.type===4||item.type===8))rows.push((item.type===4?'directory':'file')+' '+name);
        }
        opened.verify();root.verify();
        return {stdout:['sampled='+sample.rows.length,'directories='+directories,'files='+files,'other='+other,...rows].join('\n'),truncated:sample.truncated};
      }finally{opened.close();}
    }finally{root.close();}
  }catch(error){if(error instanceof CompanyError)throw error;return unavailable(need);}
}
