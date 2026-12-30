/** The MCP diagnostic language is a compiler, NEVER a shell. Only finite typed
 * capabilities and safe projection operators cross the durable job boundary.
 * This module is Worker-safe; no process, fs, argv, or credentials. */
import { CompanyError } from '../core-errors.ts';

export type ControlledPathRegistration={root:string;path:string};
export type ControlledCommandPolicy = {
  platform:'linux'|'darwin'; scope?:'product.iterate'|'product.ops'|'company.self_upgrade';
  services?:readonly string[];healthUrls?:readonly string[];healthPins?:Readonly<Record<string,string>>;
  logServices?:readonly string[];
  logFiles?:Readonly<Record<string,ControlledPathRegistration>>;
  directories?:Readonly<Record<string,ControlledPathRegistration>>;
  repositories?:Readonly<Record<string,ControlledPathRegistration>>;
  restartableServices?:readonly string[];restartDomains?:Readonly<Record<string,'gui'|'user'>>;
  /** Stable IDs resolved only inside the authorized local runner. No
   * service-home paths, caller paths or guessed usernames cross the gateway. */
  runtimeServiceHomeIds?:{logFiles?:readonly string[];directories?:readonly string[];repositories?:readonly string[]};
  /** Owner-approved stage D exception, set only by the trusted builtin project/asset policy. */
  allowOwnerBackendRestart?:true;
};
type ProcessName='bun'|'node'|'surreal'|'sck'|'paseo'|'sshd'|'systemd';
export type ControlledFilter={kind:'head'|'tail';count:number}|{kind:'count'}|{kind:'grep';term:string};
type Operation=
  {kind:'os-version'|'runtime-version'|'uptime'|'disk'|'memory'|'processes'|'ports'|'git-version'}
  |{kind:'process-name';name:ProcessName}
  |{kind:'service';unit:string}
  |{kind:'journal-summary'|'journal-log';unit:string;lines:number;sinceSeconds?:number}
  |{kind:'log-tail';sourceId:string;lines:number}
  |{kind:'dir-list'|'dir-stat'|'dir-link';sourceId:string}
  |{kind:'repo-head'|'repo-status';sourceId:string}
  |{kind:'repo-log';sourceId:string;lines:number}
  |{kind:'service-restart';unit:string}
  |{kind:'health';url:string};
export type ControlledPlan=Operation&{pipeline:ControlledFilter[]};
const denied=():never=>{throw new CompanyError('forbidden','命令不属于受控诊断语法或当前资产授权能力');};
const invalid=():never=>{throw new CompanyError('invalid','受控诊断命令格式、字符或长度无效');};
const unconfigured=(need:'health_url'|'os_platform'|'safe_log_source'|'safe_file_root'|'isolated_repository'|'service_restart_privilege'='health_url'):never=>{throw new CompanyError('not_configured','当前资产未配置所需的固定受控诊断能力',false,{need:[need]});};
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
const registeredId=/^[a-z0-9][a-z0-9_-]{0,63}$/;
const safePathGrammar=/^\/[A-Za-z0-9_./ -]{1,4095}$/;
/** Defence-in-depth for owner-declared paths. Never a replacement for
 * node-side fd-confinement and explicit source registration. */
export function safeRegisteredPath(value:unknown):value is string {
  return typeof value==='string'&&safePathGrammar.test(value)&&value.split('/').slice(1).every(part=>
    !!part&&part.trim()===part&&part!=='.'&&part!=='..'&&part.length<=255&&
    !/^\.(?:env|ssh|aws|config)/i.test(part)&&
    !/^(?:private|vault|sck-vault|proc|keychain)$/i.test(part)&&
    !/(?:secret|token|credential|key|id_rsa|id_ed25519)/i.test(part));
}
function sourceId(value:string|undefined,rows?:Readonly<Record<string,ControlledPathRegistration>>,need:'safe_log_source'|'safe_file_root'|'isolated_repository'='safe_file_root',runtimeIds?:readonly string[]):string{
  if(!value||(!rows&&!runtimeIds?.length))return unconfigured(need);
  const matches=Object.entries(rows??{}).filter(([id,entry])=>registeredId.test(id)&&
    entry&&safeRegisteredPath(entry.root)&&safeRegisteredPath(entry.path)&&
    (entry.path===entry.root||entry.path.startsWith(entry.root+'/'))&&
    (need!=='safe_log_source'||(entry.root.endsWith('/logs')&&entry.path.startsWith(entry.root+'/')&&/\.(?:log|jsonl)$/.test(entry.path)))&&
    (value===id||value===entry.path));
  const registered=matches.map(([id])=>id);
  // A runtime entry authorizes its exact symbolic ID only. Matching an
  // absolute path still requires an owner-registered concrete path.
  if(registeredId.test(value)&&runtimeIds?.includes(value)&&!Object.hasOwn(rows??{},value))registered.push(value);
  if(registered.length!==1)return denied();
  return registered[0]!;
}
/** A positive owner approval remains mandatory. Core and infrastructure
 * labels cannot be made restartable even by that broad config. */
export function safeRestartUnit(unit:string,platform:ControlledCommandPolicy['platform'],allowOwnerBackendRestart=false):boolean {
  const grammar=platform==='linux'?/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,118}\.service$/:unitDarwin;
  // Stage D owner approval is exact: this one business backend unit,
  // never a wildcard and never another sck-owner or infrastructure service.
  if(allowOwnerBackendRestart&&platform==='linux'&&unit==='sck-owner-backend.service')return true;
  return typeof unit==='string'&&grammar.test(unit)&&
    !/(?:ssh|vault|mac[-_.]?native|org\.surrealck\.native|systemd|network|netplan|wpa[_-]?supplicant|dbus|journald|resolved|timesync|firewall|iptables|nftables|ufw|launchd|loginwindow|kernel|sck[-_.]?owner|caddy|nginx|surrealdb|tikv|docker|containerd|(?:^|[-_.])(?:pd|cron|crond)(?:[-_.]|$))/i.test(unit);
}
function authorizeRestart(unit:string|undefined,policy:ControlledCommandPolicy):string{
  if(policy.scope!=='company.self_upgrade'&&policy.scope!=='product.ops')return denied();
  const approved=authorizeUnit(unit,policy);
  if(!safeRestartUnit(approved,policy.platform,policy.allowOwnerBackendRestart===true)||!policy.restartableServices?.includes(approved))return denied();
  return approved;
}
function sinceSeconds(value:string|undefined):number{
  const m=/^(\d{1,5})(m|h)$/.exec(value??'');
  if(!m)return denied();const n=Number(m[1])*(m[2]==='h'?3600:60);
  if(n<60||n>7*86400)return denied();return n;
}
/** Canonical numeric loopback or exact registered company HTTPS host, only
 * fixed health routes. No query, credentials, fragment, arbitrary local ports,
 * caller-defined DNS, or customer/admin paths. */
export function controlledHealthUrl(value:unknown):string|undefined {
  if(typeof value!=='string'||!/^[\x21-\x7e]{1,120}$/.test(value))return undefined;
  const m=/^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})(\/(?:healthz|health|statusz|status))$/.exec(value);
  if(m){
    const port=Number(m[2]);if(port<1||port>65535||String(port)!==m[2])return undefined;
    return 'http://127.0.0.1:'+port+m[3];
  }
  const secure=/^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+maplayer\.top)(\/(?:healthz|health))$/.exec(value);
  return secure?'https://'+secure[1]+secure[2]:undefined;
}
/** Conservative, no DNS or platform dependencies: reject alternate IPv4
 * forms, transition/embedded IPv6, and non-public/special ranges. Used for
 * both explicit owner pins and each locally resolved destination. */
export function isPublicDiagnosticAddress(value:unknown):value is string{
  if(typeof value!=='string'||value.length>64)return false;
  if(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)){
    const parts=value.split('.'),nums=parts.map(Number);
    if(nums.some((n,i)=>n>255||String(n)!==parts[i]))return false;
    const [a,b,c]=nums as [number,number,number,number];
    return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||
      (a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||(b===0&&(c===0||c===2))||(b===88&&c===99)))||
      (a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113));
  }
  if(!/^[A-Fa-f0-9:]+$/.test(value)||!value.includes(':'))return false;
  const pieces=value.split('::');if(pieces.length>2)return false;
  const left=pieces[0]?pieces[0].split(':'):[],right=pieces.length===2&&pieces[1]?pieces[1].split(':'):[];
  if([...left,...right].some(s=>!(/^[a-f0-9]{1,4}$/i.test(s))))return false;
  if(pieces.length===1&&left.length!==8)return false;
  if(pieces.length===2&&left.length+right.length>=8)return false;
  const normalized=[...left,...Array(Math.max(0,8-left.length-right.length)).fill('0'),...right].map(s=>parseInt(s,16));
  const [first,second]=normalized as [number,number];
  // Global unicast only; reject transition, documentation and IETF special
  // address blocks conservatively rather than risk an embedded local target.
  return first>=0x2000&&first<=0x3fff&&first!==0x2002&&first!==0x3ffe&&first!==0x3fff&&
    !(first===0x2001&&(second<0x200||second===0x0db8));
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
    /[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(command))return invalid();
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
    if(!token.length||token.length>4096||groups.at(-1)!.length>=16||/[\\;`$&<>]/.test(token))return denied();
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
      if(![[],['-srm'],['-a'],['-s','-r','-m']].some(shape=>equalArgs(args,shape)))return denied();
      return {kind:'os-version'};
    case 'version':
      noArgs();return {kind:'runtime-version'};
    case 'uptime':if(args.length&&!equalArgs(args,['-p']))return denied();return {kind:'uptime'};
    case 'df':if(![[],['-h'],['-h','/'],['/']].some(shape=>equalArgs(args,shape)))return denied();return {kind:'disk'};
    case 'free':if(policy.platform!=='linux'||!([[],['-m'],['-h']].some(shape=>equalArgs(args,shape))))return denied();return {kind:'memory'};
    case 'vm_stat':case 'memory_pressure':if(policy.platform!=='darwin')return denied();noArgs();return {kind:'memory'};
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
    case 'git':{
      if(equalArgs(args,['--version']))return {kind:'git-version'};
      if(args[0]!=='-C'||args.length<3)return denied();
      const src=sourceId(args[1],policy.repositories,'isolated_repository',policy.runtimeServiceHomeIds?.repositories),rest=args.slice(2);
      if(equalArgs(rest,['rev-parse','HEAD']))return {kind:'repo-head',sourceId:src};
      if(equalArgs(rest,['status','--short']))return {kind:'repo-status',sourceId:src};
      if(rest.length===4&&rest[0]==='log'&&rest[1]==='-n'&&rest[3]==='--oneline')return {kind:'repo-log',sourceId:src,lines:count(rest[2],20)};
      return denied();
    }
    case 'tail':
      if(policy.platform!=='darwin'||args.length!==3||args[0]!=='-n')return denied();
      return {kind:'log-tail',sourceId:sourceId(args[2],policy.logFiles,'safe_log_source',policy.runtimeServiceHomeIds?.logFiles),lines:count(args[1],500)};
    case 'ls':
      if(args.length!==2||args[0]!=='-la')return denied();
      return {kind:'dir-list',sourceId:sourceId(args[1],policy.directories,'safe_file_root',policy.runtimeServiceHomeIds?.directories)};
    case 'stat':
      if(args.length!==1)return denied();return {kind:'dir-stat',sourceId:sourceId(args[0],policy.directories,'safe_file_root',policy.runtimeServiceHomeIds?.directories)};
    case 'readlink':
      if(args.length!==1)return denied();return {kind:'dir-link',sourceId:sourceId(args[0],policy.directories,'safe_file_root',policy.runtimeServiceHomeIds?.directories)};
    case 'systemctl':
      if(policy.platform!=='linux'||args.length!==2)return denied();
      if(args[0]==='restart')return {kind:'service-restart',unit:authorizeRestart(args[1],policy)};
      if(!['status','show','is-active'].includes(args[0]!))return denied();
      return {kind:'service',unit:authorizeUnit(args[1],policy)};
    case 'launchctl':
      if(policy.platform!=='darwin'||args.length!==2)return denied();
      if(args[0]==='kickstart')return {kind:'service-restart',unit:authorizeRestart(args[1],policy)};
      if(args[0]!=='list')return denied();
      return {kind:'service',unit:authorizeUnit(args[1],policy)};
    case 'journalctl': {
      if(policy.platform!=='linux'||args[0]!=='-u'||!([2,4,6].includes(args.length)))return denied();
      const unit=authorizeUnit(args[1],policy);
      let lines=100,since:number|undefined,seenN=false;
      for(let i=2;i<args.length;i+=2){
        if(args[i]==='-n'&&!seenN){lines=count(args[i+1],500);seenN=true;}
        else if(args[i]==='--since'&&since===undefined)since=sinceSeconds(args[i+1]);
        else return denied();
      }
      return {kind:policy.logServices?.includes(unit)?'journal-log':'journal-summary',unit,lines,...(since===undefined?{}:{sinceSeconds:since})};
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
function filter(tokens:string[],ephemeral=false):ControlledFilter{
  const [cmd,...args]=tokens;
  if(cmd==='head'||cmd==='tail'){
    if(args.length===0)return {kind:cmd,count:10};
    if(args.length!==2||args[0]!=='-n')return denied();
    return {kind:cmd,count:count(args[1],500)};
  }
  if(cmd==='wc'&&equalArgs(args,['-l']))return {kind:'count'};
  if(cmd==='grep'){
    const term=args.at(-1);
    if(!term||!(args.length===1||(args.length===2&&args[0]==='-F')))return denied();
    if(ephemeral){if(term.length>100||!term.trim()||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(term))return denied();}
    else if(!grepTerms.has(term))return denied();
    return {kind:'grep',term};
  }
  return denied();
}
export function compileControlledCommand(command:unknown,policy:ControlledCommandPolicy):ControlledPlan{
  if(!policy||!['linux','darwin'].includes(policy.platform))return unconfigured('os_platform');
  const [first,...rest]=tokenize(command);
  const op=operation(first!,policy);
  if(op.kind==='service-restart'&&rest.length)return denied();
  return {...op,pipeline:rest.map(group=>filter(group))};
}
/** The gateway owns literal filters in request memory only. Durable plan is
 * empty-pipeline, contains registry IDs rather than source paths, and can be
 * recompiled by the runner without recovering a caller's filter text. */
export function compileControlledRequest(command:unknown,policy:ControlledCommandPolicy):{plan:ControlledPlan;pipeline:ControlledFilter[]}{
  if(!policy||!['linux','darwin'].includes(policy.platform))return unconfigured('os_platform');
  const [first,...rest]=tokenize(command),op=operation(first!,policy);
  if(op.kind==='service-restart'&&rest.length)return denied();
  return {plan:{...op,pipeline:[]},pipeline:rest.map(group=>filter(group,true))};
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
    case 'memory':return policy.platform==='linux'?'free -m':'vm_stat';
    case 'processes':return 'ps';
    case 'process-name':return typeof v.name==='string'?'pgrep -x '+v.name:denied();
    case 'ports':return 'ports';
    case 'git-version':return 'git --version';
    case 'service':return typeof v.unit==='string'?(policy.platform==='linux'?'systemctl show ':'launchctl list ')+v.unit:denied();
    case 'journal-summary':case 'journal-log':{
      if(typeof v.unit!=='string'||typeof v.lines!=='number')return denied();
      if(v.sinceSeconds!==undefined&&(typeof v.sinceSeconds!=='number'||!Number.isInteger(v.sinceSeconds)||v.sinceSeconds%60!==0))return denied();
      return 'journalctl -u '+v.unit+' -n '+v.lines+(v.sinceSeconds===undefined?'':' --since '+String(Number(v.sinceSeconds)/60)+'m');
    }
    case 'log-tail':return typeof v.sourceId==='string'&&typeof v.lines==='number'?'tail -n '+v.lines+' '+v.sourceId:denied();
    case 'dir-list':return typeof v.sourceId==='string'?'ls -la '+v.sourceId:denied();
    case 'dir-stat':return typeof v.sourceId==='string'?'stat '+v.sourceId:denied();
    case 'dir-link':return typeof v.sourceId==='string'?'readlink '+v.sourceId:denied();
    case 'repo-head':return typeof v.sourceId==='string'?'git -C '+v.sourceId+' rev-parse HEAD':denied();
    case 'repo-status':return typeof v.sourceId==='string'?'git -C '+v.sourceId+' status --short':denied();
    case 'repo-log':return typeof v.sourceId==='string'&&typeof v.lines==='number'?'git -C '+v.sourceId+' log -n '+v.lines+' --oneline':denied();
    case 'service-restart':return typeof v.unit==='string'?(policy.platform==='linux'?'systemctl restart ':'launchctl kickstart ')+v.unit:denied();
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
export function applyControlledPipeline(value:string,pipeline:readonly ControlledFilter[]):string{
  let lines=value?value.replace(/\n$/,'').split('\n'):[];
  for(const p of pipeline){
    if(p.kind==='head')lines=lines.slice(0,p.count);
    else if(p.kind==='tail')lines=lines.slice(-p.count);
    else if(p.kind==='count')lines=[String(lines.length)];
    else if(p.kind==='grep')lines=lines.filter(line=>line.includes(p.term));
  }
  return lines.length?lines.join('\n')+'\n':'';
}

export function controlledPipeline(value:string,plan:ControlledPlan):string{return applyControlledPipeline(value,plan.pipeline);}
