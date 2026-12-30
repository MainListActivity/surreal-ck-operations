/** Node-only controlled executor. It has no entry point for shell source or
 * arbitrary process arguments. All operations are revalidated against the
 * trusted project/asset policy; only approved projections enter the result. */
import { spawn } from 'node:child_process';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { arch, platform, release, uptime } from 'node:os';
import { request } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { CompanyError } from '../core-errors.ts';
import { dualDisplayText } from '../dual-display-text.ts';
import { compileControlledCommand, controlledHealthUrl, controlledPipeline, validateControlledPlan,
  type ControlledPlan, type ControlledCommandPolicy } from './controlled-command.ts';

export type ControlledTarget = {kind:'local-runner';platform:'linux'|'darwin';runtime?:{version:string;sha?:string}}
  | {kind:'ssh';platform:'linux';address:string;user:string;keyPath:string;knownHostsPath?:string};
export type ControlledExecResult={exitCode:number|null;timedOut:boolean;stdout:string;stderr:string;truncated:boolean};
type SshTarget=Extract<ControlledTarget,{kind:'ssh'}>;
type Command={bin:string;args:string[]};
type RawResult={exitCode:number|null;timedOut:boolean;stdout:string;truncated:boolean};
const MAX_OUTPUT=65536;
const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:'/nonexistent',LANG:'C',LC_ALL:'C',
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_OPTIONAL_LOCKS:'0'};
export type ControlledNeed='ssh_trust'|'restricted_identity'|'release_metadata'|'health_url'|'os_platform'|'fixed_program';
const fail=(reason:string,...need:ControlledNeed[]):never=>{throw new CompanyError('not_configured',reason,false,{need});};
const invalid=():never=>{throw new CompanyError('invalid','timeoutSec 必须为 1..120 秒整数');};
function timeoutOf(value:unknown):number{
  if(value===undefined)return 30;
  if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>120)return invalid();
  return value;
}
/** Defense in depth on ALREADY safe projections. Never a substitute for the
 * path/operation/field restrictions. Do not return generic child stderr. */
export function redactControlledOutput(value:string):string{
  return dualDisplayText(value).replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,'[redacted]')
    .replace(/([?&](?:sig|x-amz-[\w-]+|code|access_token|refresh_token|token)=)[^\s&#]+/gi,'$1[redacted]')
    .replace(/(\bhttps?:\/\/)[^\s/]+@/gi,'$1[redacted]@');
}
const healthOf=(policy:ControlledCommandPolicy):string=>{
  // An asset's running release is attested by its registered local health
  // endpoint, not a different public project service. If there is exactly
  // one local health route use that; otherwise require an unambiguous policy.
  const loopback=[...new Set((policy.healthUrls??[]).flatMap(url=>{
    const canonical=controlledHealthUrl(url);
    return canonical?.startsWith('http://127.0.0.1:')?[canonical]:[];
  }))];
  if(loopback.length!==1)return fail('缺少无歧义的本机版本健康回执','health_url');
  const value=compileControlledCommand('curl '+loopback[0],policy);
  if(value.kind!=='health')return fail('固定健康地址未配置','health_url');
  return value.url;
};
function healthCommand(url:string,timeout:number):Command{
  if(controlledHealthUrl(url)!==url)return fail('固定健康地址无效','health_url');
  const protocol=url.startsWith('https:')?'=https':'=http';
  return {bin:'/usr/bin/curl',args:['--disable','--noproxy','*','--proto',protocol,'--proto-redir',protocol,
    '--no-location','--max-redirs','0','--silent','--show-error','--request','GET',
    '--connect-timeout',String(Math.min(5,timeout)),'--max-time',String(timeout),'--max-filesize',String(MAX_OUTPUT-128),
    '--header','Accept: application/json','--write-out','\n%{http_code}\n%{content_type}\n','--',url]};
}
function commandOf(plan:ControlledPlan,policy:ControlledCommandPolicy,timeout:number):Command{
  const linux=policy.platform==='linux';
  switch(plan.kind){
    case 'os-version':return {bin:'/usr/bin/uname',args:['-srm']};
    case 'uptime':return {bin:'/usr/bin/uptime',args:['-p']};
    case 'disk':return {bin:'/bin/df',args:['--block-size=1024','--output=size,used,avail,pcent','/']};
    // Never request command, argv, environ, users or filesystem paths.
    case 'processes':return linux?{bin:'/bin/ps',args:['-eo','pid=,ppid=,stat=']}:
      {bin:'/bin/ps',args:['-axo','pid=,ppid=,state=']};
    case 'process-name':return {bin:'/usr/bin/pgrep',args:['-x','--',plan.name]};
    case 'ports':return linux?{bin:'/usr/bin/ss',args:['-H','-ltn']}:
      {bin:'/usr/sbin/lsof',args:['-nP','-iTCP','-sTCP:LISTEN','-Fpn']};
    // --version never opens a repository, traverses an arbitrary path, reads
    // project files, runs hooks, or executes a user's configured git helper.
    case 'git-version':return {bin:'/usr/bin/git',args:['--version']};
    case 'service':return linux?{bin:'/usr/bin/systemctl',args:['--no-pager','--no-ask-password','--plain',
      '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStatus','show','--',plan.unit]}:
      // list with no arguments produces only PID/exit-status/registered label.
      // launchctl print/list <label> can expose program/environment dictionaries.
      {bin:'/bin/launchctl',args:['list']};
    case 'journal-summary':if(!linux)return fail('此平台无固定日志字段投影能力','os_platform');return {bin:'/usr/bin/journalctl',
      args:['--quiet','--no-pager','--output=json','--output-fields=PRIORITY','-u',plan.unit,'-n',String(plan.lines)]};
    case 'runtime-version':return healthCommand(healthOf(policy),timeout);
    case 'health':return healthCommand(plan.url,timeout);
  }
}
/** Deployment paths, never MCP input. Only ordinary absolute POSIX path
 * components, including internal ASCII spaces (e.g. macOS Application Support).
 * OpenSSH expands %/~ and parses -o config syntax; reject any expansion,
 * quoting, escape, separators, glob or noncanonical path before argv assembly. */
function trustedSshPath(value:unknown):value is string{
  return typeof value==='string'&&value.length<=4096&&/^\/[A-Za-z0-9_.\/ -]+$/.test(value)&&
    isAbsolute(value)&&resolve(value)===value&&value!=='/'&&
    value.slice(1).split('/').every(component=>component.length>0&&component.length<=255&&
      component.trim()===component&&component!=='.'&&component!=='..');
}
function checkTarget(target:ControlledTarget,policy:ControlledCommandPolicy){
  if(!target||target.platform!==policy.platform)return fail('目标平台与资产登记不一致','os_platform');
  if(target.kind==='local-runner'){
    if(platform()!==target.platform)return fail('目标平台与本机不一致','os_platform');
    if(typeof process.getuid!=='function'||process.getuid()===0)return fail('未验证实际受限的本机执行身份','restricted_identity');
  }else{
    // Only the existing dedicated, non-root account on an owner-registered
    // endpoint. No caller-provided host/user/path can enter this object.
    if(target.kind!=='ssh'||target.platform!=='linux'||target.user!=='sck-agent'||
      typeof target.address!=='string'||!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(target.address))return fail('未验证受限 SSH 目标','restricted_identity');
    if(!trustedSshPath(target.knownHostsPath)||!trustedSshPath(target.keyPath))return fail('缺少受信的 SSH 主机密钥配置','ssh_trust');
  }
}
async function checkFile(path:string,privateKey:boolean){
  try{
    const uid=process.getuid?.();
    const info=await lstat(path);
    // Never follow a mutable or unapproved link into credential data. Only
    // check metadata; the SSH client alone reads the deployed key material.
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||await realpath(path)!==resolve(path)||
      (info.uid!==uid&&info.uid!==0)||(info.mode&(privateKey?0o077:0o022))!==0)return false;
    return true;
  }catch{return false;}
}
/** Safe metadata-only verification, including all ancestor symlinks.
 * The production runner uses this same check immediately before SSH; no file
 * contents or untrusted path are ever returned. */
export async function verifyControlledSshTrustFiles(target:SshTarget):Promise<void>{
  checkTarget(target,{platform:'linux'});
  if(!trustedSshPath(target?.knownHostsPath)||!trustedSshPath(target?.keyPath)||
    !await checkFile(target.knownHostsPath,false)||!await checkFile(target.keyPath,true))
      return fail('缺少安全的 SSH 私钥路径或主机密钥确认','ssh_trust');
}
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
/** Build SSH argv only from the recompiled typed plan. SSH itself requires a
 * remote command string, not local shell evaluation; every argument is quoted
 * independently. Remote GNU timeout and env -i are fixed trusted binaries. */
export function controlledSshArgv(raw:unknown,policy:ControlledCommandPolicy,target:SshTarget,timeoutSec?:number):string[]{
  const plan=validateControlledPlan(raw,policy),timeout=timeoutOf(timeoutSec);
  checkTarget(target,policy);
  return sshArgv(target,timeout,commandOf(plan,policy,timeout));
}
function sshArgv(target:SshTarget,timeout:number,cmd:Command):string[]{
  const remote=['/usr/bin/env','-i',...Object.entries(env).map(([k,v])=>k+'='+v),
    '/usr/bin/timeout','--signal=KILL',String(timeout)+'s',cmd.bin,...cmd.args].map(quote).join(' ');
  return ['-F','/dev/null','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','GlobalKnownHostsFile=/dev/null',
    // -o is parsed by OpenSSH's own config tokenizer (not by a shell).
    // Double-quote the validated literal to preserve exactly one path with
    // spaces. -i is a regular argv option and receives the bare path instead.
    '-o','UserKnownHostsFile="'+target.knownHostsPath!+'"',
    '-o','IdentitiesOnly=yes','-o','IdentityAgent=none','-o','ControlMaster=no','-o','ControlPath=none',
    '-o','ProxyCommand=none','-o','ProxyJump=none','-o','PermitLocalCommand=no','-o','ClearAllForwardings=yes',
    '-o','ForwardAgent=no','-o','ForwardX11=no','-o','RequestTTY=no','-o','EscapeChar=none','-o','NumberOfPasswordPrompts=0',
    '-o','UpdateHostKeys=no','-o','VerifyHostKeyDNS=no','-o','CanonicalizeHostname=no','-o','KnownHostsCommand=none','-o','ConnectionAttempts=1',
    '-o','ConnectTimeout='+Math.min(timeout,5),'-o','ServerAliveInterval=5','-o','ServerAliveCountMax=2',
    '-i',target.keyPath,'--','sck-agent@'+target.address,remote];
}

/** Shared 64 KiB RAW byte budget, drains but never records raw stderr. Fixed
 * children cannot inherit app credentials, cwd, terminal or incidental fds.
 * Timeout/overflow terminates the whole detached local process group. */
function run(cmd:Command,timeout:number):Promise<RawResult>{
  return new Promise((done,reject)=>{
    const child=spawn(cmd.bin,cmd.args,{shell:false,cwd:'/',env,stdio:['ignore','pipe','pipe'],detached:true});
    let settled=false,timedOut=false,truncated=false,size=0;
    const chunks:Buffer[]=[];
    const finish=(exitCode:number|null)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      done({exitCode,timedOut,truncated,stdout:Buffer.concat(chunks).toString('utf8')});
    };
    const stop=()=>{if(child.pid){try{process.kill(-child.pid,'SIGKILL');}catch{try{child.kill('SIGKILL');}catch{}}}};
    const collect=(chunk:Buffer,isStdout:boolean)=>{
      if(settled)return;
      const room=Math.max(0,MAX_OUTPUT-size),kept=chunk.subarray(0,room);
      if(isStdout&&kept.length)chunks.push(kept);
      size+=kept.length;
      if(chunk.length>room){truncated=true;stop();finish(null);}
    };
    const timer=setTimeout(()=>{timedOut=true;stop();finish(null);},timeout*1000);
    child.stdout.on('data',chunk=>collect(Buffer.from(chunk),true));
    child.stderr.on('data',chunk=>collect(Buffer.from(chunk),false));
    child.once('error',()=>{if(!settled){settled=true;clearTimeout(timer);reject(new CompanyError('not_configured','固定受控诊断程序不可用',false,{need:['fixed_program']}));}});
    child.once('close',code=>finish(code));
  });
}
const versionText=(value:unknown):string|undefined=>typeof value==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev)(?:\.\d{1,6})?)?(?:\+[a-f0-9]{7,40})?$/.test(value)?value:undefined;
const shaText=(value:unknown):string|undefined=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value)?value:undefined;
const osText=(value:string)=>/^[A-Za-z0-9_.+-]{1,128}$/.test(value)?value:undefined;
const lines=(text:string)=>text.trim().split(/\r?\n/);
const numberText=(v:string|undefined)=>!!v&&/^\d{1,20}$/.test(v);
const kv=(key:string,value:unknown)=>key+'='+String(value);
function projectHealth(body:string,status:number,contentType:string,versionOnly:boolean):{stdout:string;exitCode:number}{
  // Never return arbitrary HTTP body or headers (including Set-Cookie). Only
  // the known public health contract with primitive typed fields survives.
  if(status<200||status>299)return {stdout:kv('http_status',status),exitCode:1};
  if(!/^application\/json(?:\s*;|$)/i.test(contentType))return {stdout:kv('http_status',status)+'\nhealth=unverified',exitCode:1};
  let data:Record<string,unknown>;
  try{const v=JSON.parse(body);if(!v||typeof v!=='object'||Array.isArray(v))throwError();data=v;}catch{return {stdout:kv('http_status',status)+'\nhealth=unverified',exitCode:1};}
  const fields=[kv('http_status',status)];
  if(typeof data.ok==='boolean')fields.push(kv('ok',data.ok));
  if(typeof data.ready==='boolean')fields.push(kv('ready',data.ready));
  if(versionText(data.version))fields.push(kv('version',data.version));
  if(shaText(data.sha))fields.push(kv('sha',data.sha));
  const db=data.surrealdb==='up'||data.surrealdb==='down'?data.surrealdb:undefined;
  const config=data.config&&typeof data.config==='object'&&!Array.isArray(data.config)&&typeof (data.config as Record<string,unknown>).ok==='boolean'
    ?(data.config as Record<string,unknown>).ok as boolean:undefined;
  if(db!==undefined)fields.push(kv('surrealdb',db));
  if(config!==undefined)fields.push(kv('config.ok',config));
  const good=versionOnly?!!versionText(data.version)&&!!shaText(data.sha):
    typeof data.ok==='boolean'||typeof data.ready==='boolean'||db!==undefined||config!==undefined;
  return {stdout:fields.join('\n'),exitCode:good&&data.ok!==false&&data.ready!==false&&db!=='down'&&config!==false?0:1};
}
function throwError():never{throw new Error('invalid');}
function localHealth(url:string,timeout:number):Promise<{stdout:string;exitCode:number|null;timedOut:boolean;truncated:boolean}>{
  if(controlledHealthUrl(url)!==url)return fail('固定健康地址无效','health_url');
  const u=new URL(url);
  return new Promise(done=>{
    let settled=false,timedOut=false,truncated=false;
    const finish=(stdout:string,exitCode:number|null)=>{
      if(settled)return;settled=true;clearTimeout(timer);done({stdout,exitCode,timedOut,truncated});
    };
    // Literal loopback or exact registry-issued company HTTPS name; no proxy,
    // redirects, caller headers, cookies, credentials or arbitrary URL data.
    // Explicit certificate validation, regardless of ambient environment.
    const secure=u.protocol==='https:';
    const options={hostname:secure?u.hostname:'127.0.0.1',port:secure?443:Number(u.port),path:u.pathname,
      method:'GET',headers:{accept:'application/json'},agent:false as const,...(secure?{servername:u.hostname,rejectUnauthorized:true}: {})};
    const req=(secure?httpsRequest:request)(options,res=>{
      const chunks:Buffer[]=[];let n=0;
      res.on('data',(part:Buffer)=>{
        if(settled)return;
        n+=part.length;if(n>MAX_OUTPUT){truncated=true;res.destroy();req.destroy();finish('health=unverified',1);return;}
        chunks.push(Buffer.from(part));
      });
      res.on('end',()=>{
        if(settled)return;
        const report=projectHealth(Buffer.concat(chunks).toString('utf8'),res.statusCode??0,typeof res.headers['content-type']==='string'?res.headers['content-type']:'',false);
        finish(report.stdout,report.exitCode);
      });
      res.on('error',()=>finish('health=unverified',1));
    });
    const timer=setTimeout(()=>{timedOut=true;req.destroy();finish('',null);},timeout*1000);
    req.on('error',()=>finish('health=unreachable',1));req.end();
  });
}
function project(plan:ControlledPlan,raw:string,policy:ControlledCommandPolicy):{stdout:string;valid:boolean}{
  const out:string[]=[];
  switch(plan.kind){
    case 'os-version':{
      const parts=raw.trim().split(/\s+/);
      if(parts.length!==3||!parts.every(p=>!!osText(p)))return {stdout:'',valid:false};
      return {stdout:[kv('os',parts[0]),kv('release',parts[1]),kv('arch',parts[2])].join('\n'),valid:true};
    }
    case 'uptime':return /^up (?:[0-9]+ (?:years?|weeks?|days?|hours?|minutes?)(?:, )?)+$/.test(raw.trim())?{stdout:raw.trim(),valid:true}:{stdout:'',valid:false};
    case 'disk':{
      const m=/(?:^|\n)\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s*$/.exec(raw.trim());
      return m?{stdout:[kv('sizeKiB',m[1]),kv('usedKiB',m[2]),kv('availableKiB',m[3]),kv('usedPercent',m[4])].join('\n'),valid:true}:{stdout:'',valid:false};
    }
    case 'processes':
      for(const line of lines(raw)){const m=/^\s*(\d+)\s+(\d+)\s+([A-Za-z<>+-]{1,16})\s*$/.exec(line);
        if(m)out.push(kv('pid',m[1])+' '+kv('ppid',m[2])+' '+kv('state',m[3]));}
      return {stdout:out.join('\n'),valid:true};
    case 'process-name':
      for(const line of lines(raw))if(numberText(line.trim()))out.push(kv('process',plan.name)+' '+kv('pid',line.trim()));
      return {stdout:out.join('\n'),valid:true};
    case 'ports':{
      // Only listening port numbers, never host addresses or other endpoint data.
      const ports=new Set<number>();
      for(const line of lines(raw)){
        const address=policy.platform==='linux'?(/^LISTEN\s+\d+\s+\d+\s+(\S+)\s+/.exec(line.trim())?.[1]):(/^n(.+)$/.exec(line)?.[1]);
        if(!address)continue;
        const m=/(?:^|:)(\d{1,5})$/.exec(address);
        if(m&&Number(m[1])>0&&Number(m[1])<=65535)ports.add(Number(m[1]));
      }
      return {stdout:[...ports].sort((a,b)=>a-b).map(port=>'LISTEN port='+port).join('\n'),valid:true};
    }
    case 'git-version':{
      const m=/^git version (\d+\.\d+\.\d+)(?:\s+\(Apple Git-[\d.]+\))?$/.exec(raw.trim());
      return m?{stdout:kv('git version',m[1]),valid:true}:{stdout:'',valid:false};
    }
    case 'service':{
      if(policy.platform==='linux'){
        for(const line of lines(raw)){
          const m=/^(LoadState|ActiveState|SubState|MainPID|ExecMainStatus)=([A-Za-z0-9-]{1,32})$/.exec(line);
          if(m)out.push(kv(m[1]!,m[2]));
        }
        if(!out.length)return {stdout:'',valid:false};
      }else{
        const wanted=lines(raw).map(line=>line.trim().split(/\s+/)).find(parts=>parts.length===3&&parts[2]===plan.unit);
        if(!wanted)return {stdout:'service=not_listed',valid:true};
        if(!/^(?:-|\d{1,20})$/.test(wanted[0]!)||!/^-?\d{1,12}$/.test(wanted[1]!))return {stdout:'',valid:false};
        out.push(kv('pid',wanted[0]!),kv('lastExitStatus',wanted[1]!));
      }
      return {stdout:[kv('unit',plan.unit),...out].join('\n'),valid:true};
    }
    case 'journal-summary':{
      const allowed=new Set(['PRIORITY','__CURSOR','__REALTIME_TIMESTAMP','__MONOTONIC_TIMESTAMP','_BOOT_ID','__SEQNUM','__SEQNUM_ID']);
      const counts=Array.from({length:8},()=>0);
      for(const line of lines(raw)){
        if(!line.trim())continue;
        try{
          const row=JSON.parse(line) as Record<string,unknown>;
          // If journalctl lacks output-fields support or returned an unexpected
          // field, discard this ENTIRE result, not a best-effort raw log scrub.
          if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!allowed.has(k))||
            !/^[0-7]$/.test(String(row.PRIORITY??'')))return {stdout:'',valid:false};
          counts[Number(row.PRIORITY)]!++;
        }catch{return {stdout:'',valid:false};}
      }
      return {stdout:[kv('unit',plan.unit),kv('records',counts.reduce((n,x)=>n+x,0)),...counts.map((n,i)=>'priority '+i+' count='+n)].join('\n'),valid:true};
    }
    case 'health':case 'runtime-version':return {stdout:'',valid:false};
  }
}
/** Final aggregate byte cap AFTER all projections and redaction. */
function capped(stdout:string,stderr:string):{stdout:string;stderr:string;truncated:boolean}{
  const a=Buffer.from(redactControlledOutput(stdout)),b=Buffer.from(redactControlledOutput(stderr));
  if(a.length+b.length<=MAX_OUTPUT)return {stdout:a.toString(),stderr:b.toString(),truncated:false};
  const first=a.subarray(0,MAX_OUTPUT);
  const second=b.subarray(0,MAX_OUTPUT-first.length);
  // Never introduce a replacement character beyond the byte budget on a
  // split UTF-8 character; strip the trailing incomplete byte sequence.
  const decode=(raw:Buffer)=>{let s=raw.toString('utf8');while(Buffer.byteLength(s)>raw.length)s=s.slice(0,-1);return s;};
  return {stdout:decode(first),stderr:decode(second),truncated:true};
}
function projectResult(plan:ControlledPlan,policy:ControlledCommandPolicy,result:RawResult):ControlledExecResult{
  let stdout='',stderr='',exitCode:number|null=0,timedOut=false,truncated=false;
  ({exitCode,timedOut,truncated}=result);
  if(!timedOut && (exitCode===0||(plan.kind==='process-name'&&exitCode===1))){
    if(plan.kind==='health'||plan.kind==='runtime-version'){
      const match=/\n(\d{3})\n([^\r\n]*)\n$/.exec(result.stdout);
      const data=match?projectHealth(result.stdout.slice(0,match.index),Number(match[1]),match[2]!,plan.kind==='runtime-version'):{stdout:'health=unverified',exitCode:1};
      ({stdout,exitCode}=data);
    }else{
      const data=project(plan,result.stdout,policy);stdout=data.stdout;if(!data.valid){exitCode=1;stderr='固定输出投影未通过校验';}
    }
  }else if(truncated){
    // Only safe line-oriented projections can retain a complete bounded prefix.
    if(['processes','process-name','ports'].includes(plan.kind))stdout=project(plan,result.stdout,policy).stdout;
  }
  if(exitCode!==0&&!(plan.kind==='process-name'&&exitCode===1)&&!stderr)
    stderr=timedOut?'受控诊断超时':truncated?'受控诊断输出达到上限':'固定受控诊断未成功完成';
  const cappedResult=capped(controlledPipeline(stdout,plan),stderr);
  return {exitCode,timedOut,stdout:cappedResult.stdout,stderr:cappedResult.stderr,truncated:truncated||cappedResult.truncated};
}
export async function executeControlledCommand(raw:unknown,policy:ControlledCommandPolicy,target:ControlledTarget,timeoutSec?:number):Promise<ControlledExecResult>{
  const plan=validateControlledPlan(raw,policy),timeout=timeoutOf(timeoutSec);
  checkTarget(target,policy);
  let stdout='',stderr='',exitCode:number|null=0,timedOut=false,truncated=false;
  if(target.kind==='local-runner'&&plan.kind==='runtime-version'){
    const version=versionText(target.runtime?.version),sha=shaText(target.runtime?.sha);
    if(!version||!sha)return fail('缺少可信执行端进程发行版本回执','release_metadata');
    stdout=[kv('version',version),kv('sha',sha)].join('\n');
  }else if(target.kind==='local-runner'&&plan.kind==='os-version'){
    stdout=[kv('os',platform()),kv('release',osText(release())??'unknown'),kv('arch',arch())].join('\n');
  }else if(target.kind==='local-runner'&&plan.kind==='uptime'){
    stdout=kv('uptimeSeconds',Math.floor(uptime()));
  }else if(target.kind==='local-runner'&&plan.kind==='disk'){
    const info=await statfs('/',{bigint:true});
    stdout=[kv('sizeKiB',info.blocks*info.bsize/1024n),kv('usedKiB',(info.blocks-info.bfree)*info.bsize/1024n),
      kv('availableKiB',info.bavail*info.bsize/1024n)].join('\n');
  }else if(target.kind==='local-runner'&&plan.kind==='health'){
    const result=await localHealth(plan.url,timeout);
    ({stdout,exitCode,timedOut,truncated}=result);
  }else{
    let cmd:Command;
    if(target.kind==='ssh'){
      await verifyControlledSshTrustFiles(target);
      const started=performance.now();
      // Verify the actual registered SSH account is non-root instead of
      // merely trusting its name. This first fixed, metadata-only call
      // uses the exact same strict transport and deployed key configuration.
      const probe=await run({bin:'/usr/bin/ssh',args:sshArgv(target,Math.min(timeout,5),{bin:'/usr/bin/id',args:['-u']})},Math.min(timeout,5));
      const uid=probe.stdout.trim();
      if(probe.exitCode!==0||probe.timedOut||probe.truncated||!/^\d{1,10}$/.test(uid)||Number(uid)===0)
        return fail('无法确认 SSH 远端非 root 受限执行身份','restricted_identity','ssh_trust');
      const remaining=Math.floor(timeout-(performance.now()-started)/1000);
      if(remaining<1)return {exitCode:null,timedOut:true,stdout:'',stderr:'受控诊断超时',truncated:false};
      cmd={bin:'/usr/bin/ssh',args:controlledSshArgv(plan,policy,target,remaining)};
      const result=await run(cmd,remaining);
      return projectResult(plan,policy,result);
    }else cmd=commandOf(plan,policy,timeout);
    const result=await run(cmd,timeout);
    return projectResult(plan,policy,result);
  }
  const result=capped(controlledPipeline(stdout,plan),stderr);
  return {exitCode,timedOut,stdout:result.stdout,stderr:result.stderr,truncated:truncated||result.truncated};
}
