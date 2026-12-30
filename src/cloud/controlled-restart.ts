/** Narrow service restarts: explicit positive policy + scope, hard core-unit
 * exclusions, and a fresh canonical Id/Names check. Only the trusted caller
 * supplies a fixed-process implementation. No sudo, shell or retry. */
import { CompanyError } from '../core-errors.ts';
import { safeRestartUnit, validateControlledPlan, type ControlledCommandPolicy } from './controlled-command.ts';

export type RestartStep={bin:'/usr/bin/systemctl';args:string[]};
export type RestartObservation={exitCode:number|null;timedOut:boolean;truncated:boolean;stdout:string;permissionDenied?:boolean};
export type RestartProjection={exitCode:number|null;timedOut:boolean;stdout:string;stderr:string;truncated:boolean};
const denied=():never=>{throw new CompanyError('forbidden','未确认可重启业务服务的真实规范身份');};
export async function executeControlledRestart(plan:unknown,policy:ControlledCommandPolicy,
  invoke:(step:RestartStep)=>Promise<RestartObservation>):Promise<RestartProjection>{
  const verified=validateControlledPlan(plan,policy);
  if(verified.kind!=='service-restart'||verified.pipeline.length||!safeRestartUnit(verified.unit,policy.platform,policy.allowOwnerBackendRestart===true))return denied();
  // launchctl list cannot establish a service's canonical launchd domain;
  // launchctl print may expose ProgramArguments and secrets. Do not guess a
  // domain or try a destructive command just to discover permissions.
  if(policy.platform!=='linux')throw new CompanyError('not_configured','尚未证明此业务标签的安全 launchd 域与重启权限',false,{need:['service_restart_privilege']});
  const unit=verified.unit,start=performance.now();
  const options=['--no-pager','--no-ask-password'];
  const before=await invoke({bin:'/usr/bin/systemctl',args:[...options,'--property=Id,Names,LoadState','show','--',unit]});
  if(before.timedOut)return {exitCode:before.exitCode,timedOut:true,truncated:before.truncated,stdout:'',stderr:'服务规范身份复核超时，未执行重启'};
  if(before.exitCode!==0||before.truncated)return denied();
  const fields=new Map<string,string>();
  for(const line of before.stdout.trim().split(/\r?\n/)){
    const m=/^(Id|Names|LoadState)=([A-Za-z0-9_.@ -]+)$/.exec(line);
    if(!m||fields.has(m[1]!))return denied();fields.set(m[1]!,m[2]!);
  }
  const names=fields.get('Names')?.split(/ +/).filter(Boolean)??[];
  // Alias mapping, templates and unloaded targets may refer to other units.
  // Every actual Name must be positively approved, non-core; canonical Id
  // must equal the requested name. No hidden cross-project alias restarts.
  if(fields.get('Id')!==unit||fields.get('LoadState')!=='loaded'||!names.includes(unit)||!names.length||
    names.some(name=>!safeRestartUnit(name,'linux',policy.allowOwnerBackendRestart===true)||!policy.services?.includes(name)||!policy.restartableServices?.includes(name)))return denied();
  const result=await invoke({bin:'/usr/bin/systemctl',args:[...options,'restart','--',unit]});
  const durationMs=Math.max(0,Math.floor(performance.now()-start));
  if(result.timedOut||result.truncated)return {exitCode:result.exitCode,timedOut:result.timedOut,truncated:result.truncated,
    stdout:'',stderr:'重启结果未确认，禁止自动重试'};
  if(result.exitCode!==0){
    if(result.permissionDenied)throw new CompanyError('not_configured','受限系统身份缺少该业务服务的重启权限',false,
      {need:['service_restart_privilege'],exitCode:result.exitCode,durationMs});
    return {exitCode:result.exitCode,timedOut:false,truncated:false,stdout:'',stderr:'重启未成功完成，请核实服务状态'};
  }
  return {exitCode:0,timedOut:false,truncated:false,stdout:'unit='+unit+'\nrestart=completed\n',stderr:''};
}
