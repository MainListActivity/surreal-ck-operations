/** The MCP diagnostic language is a compiler, NEVER a shell. Only finite typed
 * capabilities and safe projection operators cross the durable job boundary.
 * This module is Worker-safe; no process, fs, argv, or credentials. */
import { CompanyError } from '../core-errors.ts';

export type ControlledCommandPolicy = {platform:'linux'|'darwin';services?:readonly string[];healthUrls?:readonly string[]};
type ProcessName='bun'|'node'|'surreal'|'sck'|'paseo'|'sshd'|'systemd';
export type ControlledFilter={kind:'head'|'tail';count:number}|{kind:'count'}|{kind:'grep';term:string};
type Operation=
  {kind:'os-version'|'runtime-version'|'uptime'|'disk'|'processes'|'ports'|'git-version'}
  |{kind:'process-name';name:ProcessName}
  |{kind:'service';unit:string}
  |{kind:'journal-summary';unit:string;lines:number}
  |{kind:'health';url:string};
export type ControlledPlan=Operation&{pipeline:ControlledFilter[]};
const denied=():never=>{throw new CompanyError('forbidden','命令不属于受控诊断语法或当前资产授权能力');};
const invalid=():never=>{throw new CompanyError('invalid','受控诊断命令格式、字符或长度无效');};
const unconfigured=(need:'health_url'|'os_platform'='health_url'):never=>{throw new CompanyError('not_configured','当前资产未配置所需的固定受控诊断能力',false,{need:[need]});};
const names:readonly ProcessName[]=['bun','node','surreal','sck','paseo','sshd','systemd'];
// No arbitrary persisted search literals. These are selectors over the safe
// output vocabulary, not regular expressions or user-supplied shell fragments.
const grepTerms=new Set(['active','inactive','failed','running','LISTEN','version','sha','ok','ready','Linux','Darwin',
  'pid','ppid','state','port','disk','used','available','priority',...names]);
const word=/^[A-Za-z0-9_./:@%=,+-]+$/;
const unitLinux=/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,118}\.(service|timer)$/;
const unitDarwin=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const processName=(raw:string):ProcessName=>names.includes(raw as ProcessName)?raw as ProcessName:denied();
const count=(value:string|undefined,max:number):number=>{
  if(typeof value!=='string'||!/^\d{1,4}$/.test(value))return denied();
  const n=Number(value);if(!Number.isSafeInteger(n)||n<1||n>max)return denied();return n;
};
function authorizeUnit(unit:string|undefined,policy:ControlledCommandPolicy){
  if(!unit || !(policy.platform==='linux'?unitLinux:unitDarwin).test(unit) || !policy.services?.includes(unit))return denied();
  return unit;
}
/** Canonical numeric loopback or exact registered company HTTPS host, only
 * fixed health routes. No query, credentials, fragment, arbitrary local ports,
 * caller-defined DNS, or customer/admin paths. */
export function controlledHealthUrl(value:unknown):string|undefined {
  if(typeof value!=='string'||!/^[\x21-\x7e]{1,120}$/.test(value))return undefined;
  const m=/^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})(\/(?:healthz|health))$/.exec(value);
  if(m){
    const port=Number(m[2]);if(port<1||port>65535||String(port)!==m[2])return undefined;
    return 'http://127.0.0.1:'+port+m[3];
  }
  const secure=/^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+maplayer\.top)(\/(?:healthz|health))$/.exec(value);
  return secure?'https://'+secure[1]+secure[2]:undefined;
}
const authorizedHealth=(raw:string|undefined,policy:ControlledCommandPolicy):string=>{
  const urls=(policy.healthUrls??[]).map(controlledHealthUrl).filter((url):url is string=>!!url);
  if(raw===undefined){if(new Set(urls).size!==1)return unconfigured();return urls[0]!;}
  const value=controlledHealthUrl(raw);if(!value||!urls.includes(value))return denied();return value;
};

/** Tokenize only plain ASCII words, optional exact single/double quoting of
 * words, and pipeline separators. No escapes or shell interpolation even in
 * quotes, and no multi-command operators. Never retain the raw request. */
function tokenize(command:unknown):string[][]{
  if(typeof command!=='string'||!command.trim()||new TextEncoder().encode(command).length>4096||
    /[^\x20-\x7e\t]/.test(command))return invalid();
  const groups:string[][]=[[]];
  let i=0;
  while(i<command.length){
    const c=command[i]!;
    if(c===' '||c==='\t'){i++;continue;}
    if(c==='|'){if(!groups.at(-1)!.length||groups.length>=5)return denied();groups.push([]);i++;continue;}
    let token='';
    if(c==="'"||c==='"'){
      const end=command.indexOf(c,i+1);
      if(end<0)return denied();token=command.slice(i+1,end);i=end+1;
      if(i<command.length&&!/[ \t|]/.test(command[i]!))return denied();
    }else{
      const start=i;while(i<command.length&&!/[ \t|]/.test(command[i]!))i++;
      token=command.slice(start,i);
    }
    if(!word.test(token)||groups.at(-1)!.length>=16)return denied();
    groups.at(-1)!.push(token);
  }
  if(!groups.at(-1)!.length)return denied();
  return groups;
}
const equalArgs=(a:string[],b:string[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
function operation(tokens:string[],policy:ControlledCommandPolicy):Operation{
  const [cmd,...args]=tokens;
  const noArgs=()=>{if(args.length)return denied();};
  switch(cmd){
    case 'uname':
      if(![[],['-srm'],['-s','-r','-m']].some(shape=>equalArgs(args,shape)))return denied();
      return {kind:'os-version'};
    case 'version':
      noArgs();return {kind:'runtime-version'};
    case 'uptime':if(args.length&&!equalArgs(args,['-p']))return denied();return {kind:'uptime'};
    case 'df':if(![[],['-h'],['-h','/'],['/']].some(shape=>equalArgs(args,shape)))return denied();return {kind:'disk'};
    case 'ps':
      if(args[0]==='-C'&&args.length===2)return {kind:'process-name',name:processName(args[1]!)};
      if(![[],['-e'],['-A'],['-eo','pid,ppid,stat'],['-axo','pid,ppid,state']].some(shape=>equalArgs(args,shape)))return denied();
      return {kind:'processes'};
    case 'pgrep':
      if(args.length!==2||args[0]!=='-x')return denied();return {kind:'process-name',name:processName(args[1]!)};
    case 'ss':
      if(policy.platform!=='linux'||!([[],['-ltn'],['-lnt'],['-H','-ltn']].some(shape=>equalArgs(args,shape))))return denied();
      return {kind:'ports'};
    case 'ports':noArgs();return {kind:'ports'};
    case 'git':if(!equalArgs(args,['--version']))return denied();return {kind:'git-version'};
    case 'systemctl':
      if(policy.platform!=='linux'||args.length!==2||!['status','show','is-active'].includes(args[0]!))return denied();
      return {kind:'service',unit:authorizeUnit(args[1],policy)};
    case 'launchctl':
      if(policy.platform!=='darwin'||args.length!==2||args[0]!=='list')return denied();
      return {kind:'service',unit:authorizeUnit(args[1],policy)};
    case 'journalctl': {
      if(policy.platform!=='linux'||args[0]!=='-u'||!([2,4].includes(args.length)))return denied();
      if(args.length===4&&args[2]!=='-n')return denied();
      return {kind:'journal-summary',unit:authorizeUnit(args[1],policy),lines:args.length===4?count(args[3],500):100};
    }
    case 'health':noArgs();return {kind:'health',url:authorizedHealth(undefined,policy)};
    case 'curl':{
      // All flags, URL and behavior recompiled, never forwarded. GET only. The
      // caller cannot choose headers, proxy, payload, files, redirects or auth.
      const url=args.at(-1);const flags=args.slice(0,-1);
      if(!url||flags.some(flag=>!['-f','-s','-S','-sS','-fsS','--fail','--silent','--show-error'].includes(flag)))return denied();
      return {kind:'health',url:authorizedHealth(url,policy)};
    }
    default:return denied();
  }
}
function filter(tokens:string[]):ControlledFilter{
  const [cmd,...args]=tokens;
  if(cmd==='head'||cmd==='tail'){
    if(args.length===0)return {kind:cmd,count:10};
    if(args.length!==2||args[0]!=='-n')return denied();
    return {kind:cmd,count:count(args[1],500)};
  }
  if(cmd==='wc'&&equalArgs(args,['-l']))return {kind:'count'};
  if(cmd==='grep'){
    const term=args.at(-1);
    if(!term||!grepTerms.has(term)||!(args.length===1||(args.length===2&&args[0]==='-F')))return denied();
    return {kind:'grep',term};
  }
  return denied();
}
export function compileControlledCommand(command:unknown,policy:ControlledCommandPolicy):ControlledPlan{
  if(!policy||!['linux','darwin'].includes(policy.platform))return unconfigured('os_platform');
  const [first,...rest]=tokenize(command);
  return {...operation(first!,policy),pipeline:rest.map(filter)};
}
const object=(v:unknown):Record<string,unknown>=>{
  if(!v||typeof v!=='object'||Array.isArray(v))return denied();return v as Record<string,unknown>;
};
const canonicalFilter=(v:unknown)=>{
  const f=object(v);
  if(f.kind==='head'||f.kind==='tail')return [f.kind,'-n',typeof f.count==='number'?String(f.count):'invalid'].join(' ');
  if(f.kind==='count')return 'wc -l';
  if(f.kind==='grep'&&typeof f.term==='string')return 'grep -F '+f.term;
  return denied();
};
const canonicalOperation=(v:Record<string,unknown>,policy:ControlledCommandPolicy):string=>{
  switch(v.kind){
    case 'os-version':return 'uname -srm';
    case 'runtime-version':return 'version';
    case 'uptime':return 'uptime';
    case 'disk':return 'df -h';
    case 'processes':return 'ps';
    case 'process-name':return typeof v.name==='string'?'pgrep -x '+v.name:denied();
    case 'ports':return 'ports';
    case 'git-version':return 'git --version';
    case 'service':return typeof v.unit==='string'?(policy.platform==='linux'?'systemctl show ':'launchctl list ')+v.unit:denied();
    case 'journal-summary':return typeof v.unit==='string'&&typeof v.lines==='number'?'journalctl -u '+v.unit+' -n '+v.lines:denied();
    case 'health':return typeof v.url==='string'?'curl '+v.url:denied();
    default:return denied();
  }
};
function exact(a:unknown,b:unknown):boolean{
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const av=a as Record<string,unknown>,bv=b as Record<string,unknown>;
  const keys=Object.keys(av);
  return keys.length===Object.keys(bv).length&&keys.every(k=>Object.hasOwn(bv,k)&&exact(av[k],bv[k]));
}
/** Runner-side validation does not trust a persisted plan. Construct a candidate
 * command from typed fields, recompile and require exact allowed shape. */
export function validateControlledPlan(raw:unknown,policy:ControlledCommandPolicy):ControlledPlan{
  const v=object(raw);
  if(!Array.isArray(v.pipeline)||v.pipeline.length>4)return denied();
  const result=compileControlledCommand([canonicalOperation(v,policy),...v.pipeline.map(canonicalFilter)].join(' | '),policy);
  if(!exact(raw,result))return denied();
  return result;
}
/** Safe fixed audit metadata. No raw input, search literals, credentials, paths
 * or unsupported fields. Only call after compile/validate. */
export function controlledPlanSummary(plan:ControlledPlan):string{
  return [plan.kind,...plan.pipeline.map(op=>op.kind)].join('|');
}
/** Only already-authorized and projected text enters this mini pipeline.
 * No program launches, reading files, regex execution, or expansion. */
export function controlledPipeline(value:string,plan:ControlledPlan):string{
  let lines=value?value.replace(/\n$/,'').split('\n'):[];
  for(const p of plan.pipeline){
    if(p.kind==='head')lines=lines.slice(0,p.count);
    else if(p.kind==='tail')lines=lines.slice(-p.count);
    else if(p.kind==='count')lines=[String(lines.length)];
    else if(p.kind==='grep')lines=lines.filter(line=>line.includes(p.term));
  }
  return lines.length?lines.join('\n')+'\n':'';
}
