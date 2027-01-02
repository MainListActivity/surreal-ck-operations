// Owner-managed, tenant-local capability. A reporter is still an executor. This
// record is intentionally independent of MCP principal grants and task/event lanes.
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord } from './coordination.ts';
import { agentModeRecord } from './mcp-agent-enabled.ts';
import { MCP_PRINCIPALS_RECORD, MCP_PRINCIPAL_SUB, mcpPrincipalsOf } from './mcp-principals.ts';
import { sha256Hex } from './sha256.ts';
import type { DualActor } from './dual-queue.ts';

type Args=Record<string,unknown>;
export interface DailyReporterConfig {tenantId:string;reporterSub?:string;revision:number;bindingRevision:number;minuteOfDay:number;updatedAt?:string}
export const dailyReporterConfigRecord=(tenantId:string)=>new RecordId('company_meta','daily:reporter:'+sha256Hex(tenantId));
const invalid=(s:string):never=>{throw new CompanyError('invalid',s);};
const unavailable=():never=>{throw new CompanyError('temporarily_unavailable','无法确认日报主笔配置');};
const denied=():never=>{throw new CompanyError('forbidden','只能指定本租户已启用、获准 sck_company 的执行者');};
const conflict=():never=>{throw new CompanyError('conflict','主笔配置版本或请求键已变化，请回查');};
const required=(v:unknown):v is string=>typeof v==='string'&&MCP_PRINCIPAL_SUB.test(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const shape=(row:Args,tenantId:string):DailyReporterConfig=>{
 if(row.kind!=='daily_report_config'||row.tenantId!==tenantId||!integer(row.revision)||!integer(row.bindingRevision)||row.bindingRevision>row.revision||
    !integer(row.minuteOfDay)||row.minuteOfDay>1439||row.reporterSub!=null&&!required(row.reporterSub)||typeof row.updatedAt!=='string')return unavailable();
 return {tenantId,revision:row.revision,bindingRevision:row.bindingRevision,minuteOfDay:row.minuteOfDay,updatedAt:row.updatedAt,...(typeof row.reporterSub==='string'?{reporterSub:row.reporterSub}:{})};
};
export async function getDailyReporterConfig(db:Surreal,tenantId:string):Promise<DailyReporterConfig>{
 if(!required(tenantId))return invalid('租户无效');
 const row=await db.select<Args>(dailyReporterConfigRecord(tenantId));
 return row==null?{tenantId,revision:0,bindingRevision:0,minuteOfDay:0}:shape(row,tenantId);
}
const subjectFence=(sub:string)=>new RecordId('company_meta','mcp_agent_revoke:sub:'+sub);
const sidFence=(sid:string)=>new RecordId('company_meta','mcp_agent_revoke:session:'+sid);
const authSql=`
 LET $dc=SELECT * FROM ONLY $dailyConfig;
 LET $dg=SELECT * FROM ONLY $dailyGrant;
 LET $dm=SELECT * FROM ONLY $dailyMode;
 LET $df=SELECT * FROM ONLY $dailySubjectFence;
 LET $dp=((SELECT VALUE principals FROM ONLY $dailyRegistration) ?? []).filter(|$x|
   $x.sub=$dailySubject AND $x.enabled=true AND $x.cloudAgent.identity='executor' AND $x.cloudAgent.tenantId=$dailyTenant AND
   $dailyScope IN ($x.cloudAgent.allowedScopes ?? [$x.cloudAgent.scope]));
 LET $dailyAllowed=$dc.kind='daily_report_config' AND $dc.tenantId=$dailyTenant AND $dc.reporterSub=$dailySubject AND $dc.bindingRevision>0 AND
   array::len($dp)=1 AND $dg.enabled=true AND $dg.subject=$dailySubject AND 'sck_company' IN ($dg.projects ?? []) AND
   ($dm=NONE OR ($dm.kind='agent_enabled' AND $dm.enabled=true AND $dm.sub=$dailySubject AND $dm.tenantId=$dailyTenant AND $dm.phase='complete')) AND
   ($dm.revision ?? 0)=$dailyEpoch AND ($df=NONE OR ($df.subject=$dailySubject AND $df.state='confirmed')) AND !record::exists($dailySessionFence) AND
   ($dailyExpiry=NONE OR $dailyExpiry>time::unix(time::now()));`;
const vars=(a:DualActor)=>({
 dailyConfig:dailyReporterConfigRecord(a.tenantId!),dailyGrant:coordinationRecord('grant',a.sub),dailyMode:agentModeRecord(a.sub),dailySubjectFence:subjectFence(a.sub),
 dailySessionFence:sidFence(a.sessionId),dailyRegistration:MCP_PRINCIPALS_RECORD,dailySubject:a.sub,dailyTenant:a.tenantId,dailyScope:a.scope,dailyEpoch:a.authRevision??0,dailyExpiry:a.tokenExp
});
function candidate(a:DualActor){return !!a&&a.identity==='executor'&&required(a.tenantId)&&required(a.sub)&&required(a.sessionId)&&a.projects.includes('sck_company');}

export async function dailyReporterBinding(db:Surreal,actor:DualActor):Promise<{revision:number;minuteOfDay:number}|null>{
 if(!candidate(actor))return null;
 // Fast negative path: existing coding clients must not pay for multiple DB reads
 // when no reporter is configured or the capability belongs to someone else.
 const configured=await getDailyReporterConfig(db,actor.tenantId!);
 if(configured.reporterSub!==actor.sub)return null;
 const r=await db.query<unknown[]>(`BEGIN; ${authSql} RETURN {allowed:$dailyAllowed,bindingRevision:$dc.bindingRevision,minuteOfDay:$dc.minuteOfDay}; COMMIT;`,vars(actor));
 const row=r.find(x=>x&&typeof x==='object'&&'allowed' in x) as Args|undefined;
 return row?.allowed===true&&integer(row.bindingRevision)&&row.bindingRevision>0&&integer(row.minuteOfDay)&&row.minuteOfDay<1440?{revision:row.bindingRevision,minuteOfDay:row.minuteOfDay}:null;
}
export async function isDailyReporter(db:Surreal,actor:DualActor){return (await dailyReporterBinding(db,actor))!==null;}
/** Insert inside the archive transaction. Both no-op fences serialize the write
 * against, respectively, a concurrent Owner reporter change and a session revoke. */
export function dailyReporterWriteGuard(actor:DualActor,revision:number){
 if(!candidate(actor)||!integer(revision)||revision===0)return denied();
 return {vars:{...vars(actor),dailyExpectedBinding:revision},sql:`${authSql}
 IF !$dailyAllowed OR $dc.bindingRevision!=$dailyExpectedBinding { THROW 'daily forbidden' };
 UPDATE ONLY $dailyConfig SET useFence=(useFence ?? 0)+1 RETURN NONE;
 UPDATE ONLY $dailyGrant SET dualFence=(dualFence ?? 0)+1 RETURN NONE;`};
}
export async function ownerDailyReporterConfig(db:Surreal,command:string,args:Args,tenant:string,owner:string):Promise<DailyReporterConfig>{
 if(!required(tenant)||!required(owner))return denied();
 if(command==='mcp.daily_report.config.get'){if(Object.keys(args).length)return invalid('只读配置无需输入');return getDailyReporterConfig(db,tenant);}
 if(command!=='mcp.daily_report.config.set'||Object.keys(args).some(k=>!['reporterSub','reporterIdentityKey','minuteOfDay','expectedRevision','requestKey'].includes(k)))return invalid('未知配置字段');
 const bySub=Object.hasOwn(args,'reporterSub'),byKey=Object.hasOwn(args,'reporterIdentityKey'),hasTime=Object.hasOwn(args,'minuteOfDay');
 if(!integer(args.expectedRevision)||!required(args.requestKey)||bySub&&byKey||!bySub&&!byKey&&!hasTime||bySub&&args.reporterSub!==null&&!required(args.reporterSub)||byKey&&!required(args.reporterIdentityKey)||
    hasTime&&(!integer(args.minuteOfDay)||args.minuteOfDay>1439))return invalid('需要有效 expectedRevision、requestKey 和主笔或时间配置');
 const requestDigest=sha256Hex(JSON.stringify([args.expectedRevision,bySub?['sub',args.reporterSub]:byKey?['key',args.reporterIdentityKey]:null,args.minuteOfDay??null]));
 const receipt=new RecordId('company_meta','daily:reporter:req:'+sha256Hex(JSON.stringify([tenant,owner,args.requestKey])));
 const readReplay=async()=>{const r=await db.select<Args>(receipt);if(!r)return null;if(r.kind!=='daily_report_config_receipt'||r.digest!==requestDigest)return conflict();
   return shape(r.result as Args,tenant);};
 const replay=await readReplay();if(replay)return replay;
 const prior=await getDailyReporterConfig(db,tenant);if(prior.revision!==args.expectedRevision)return conflict();
 let reporterSub=prior.reporterSub;
 if(byKey||bySub&&args.reporterSub!==null){
  const found=(await mcpPrincipalsOf(db)).filter(p=>p.enabled&&p.cloudAgent?.identity==='executor'&&p.cloudAgent.tenantId===tenant&&
    (byKey?p.cloudAgent.identityKey===args.reporterIdentityKey:p.sub===args.reporterSub));
  if(found.length!==1||found[0]!.sub===owner)return denied();reporterSub=found[0]!.sub;
 }else if(bySub)reporterSub=undefined;
 const minuteOfDay=hasTime?args.minuteOfDay as number:prior.minuteOfDay;
 const bindChanged=reporterSub!==prior.reporterSub, changed=bindChanged||minuteOfDay!==prior.minuteOfDay||prior.revision===0;
 const record=dailyReporterConfigRecord(tenant);
 const event=new RecordId('audit','daily:reporter:'+sha256Hex(JSON.stringify([tenant,owner,args.requestKey])));
 try {await db.query(`BEGIN;
   LET $old=SELECT * FROM ONLY $cfg;
   IF ($old.revision ?? 0)!=$expected OR ($old!=NONE AND ($old.kind!='daily_report_config' OR $old.tenantId!=$tenant)) {THROW 'daily config conflict'};
   IF $checkTarget {
     LET $dg=SELECT * FROM ONLY $grant;
     LET $dm=SELECT * FROM ONLY $mode;
     LET $dp=((SELECT VALUE principals FROM ONLY $reg) ?? []).filter(|$x| $x.sub=$target AND $x.enabled=true AND $x.cloudAgent.identity='executor' AND $x.cloudAgent.tenantId=$tenant AND ($identityKey=NONE OR $x.cloudAgent.identityKey=$identityKey));
     IF array::len($dp)!=1 OR $dg.subject!=$target OR $dg.enabled!=true OR 'sck_company' NOT IN ($dg.projects ?? []) OR
       ($dm!=NONE AND ($dm.tenantId!=$tenant OR $dm.sub!=$target OR $dm.kind!='agent_enabled' OR $dm.enabled!=true OR $dm.phase!='complete')) {THROW 'daily forbidden'};
   };
   IF $changed {
    UPSERT ONLY $cfg SET kind='daily_report_config',tenantId=$tenant,reporterSub=$target,revision=$nextRevision,bindingRevision=$nextBinding,minuteOfDay=$minute,updatedAt=<string>time::now() RETURN NONE;
    CREATE ONLY $event CONTENT {kind:'daily_report_config_change',tenantId:$tenant,actorKind:'owner',actorSub:$owner,at:<string>time::now(),
      version:$nextRevision,previousReporter:$old.reporterSub,reporterSub:$target,minuteOfDay:$minute} RETURN NONE;
   };
   CREATE ONLY $receipt CONTENT {kind:'daily_report_config_receipt',digest:$digest,result:(SELECT kind,tenantId,reporterSub,revision,bindingRevision,minuteOfDay,updatedAt FROM ONLY $cfg)} RETURN NONE;
   COMMIT;`,{cfg:record,tenant,expected:prior.revision,changed,checkTarget:(bySub||byKey)&&!!reporterSub,reg:MCP_PRINCIPALS_RECORD,grant:coordinationRecord('grant',reporterSub??'none'),
    mode:agentModeRecord(reporterSub??'none'),identityKey:byKey?args.reporterIdentityKey:undefined,target:reporterSub,nextRevision:prior.revision+1,nextBinding:prior.bindingRevision+(bindChanged?1:0),
    minute:minuteOfDay,event,owner,receipt,digest:requestDigest});
 }catch(e){const r=await readReplay();if(r)return r;const m=String(e);if(m.includes('daily forbidden'))return denied();if(/daily config conflict|transaction.*conflict|already contains|already exists/i.test(m))return conflict();return unavailable();}
 return await readReplay()??unavailable();
}
