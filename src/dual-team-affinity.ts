/** A bounded task-local memory. Only fixed vocabulary features, safe module IDs and
 * lifecycle facts are saved, never an additional copy of instructions or reports. */
import type { Surreal } from 'surrealdb';
import { recentSessionEvidence } from './dual-session-history.ts';
import { CompanyError } from './core-errors.ts';
import { dailySafeProse, dualDisplayText } from './dual-display-text.ts';
import type { DualSeat } from './dual-seats.ts';

const labels:Record<string,RegExp>={
  oauth:/oauth|openid|pkce|登录|授权|鉴权/i, gateway:/gateway|proxy|网关|代理/i,
  ui:/frontend|chromium|css|html|浏览器|界面|前端/i, database:/surreal|rocksdb|database|数据库|迁移/i,
  lease:/lease|dispatch|queue|租约|派工|队列/i, sessions:/session|paseo|会话|席位/i,
  events:/webhook|events|事件|订阅/i, storage:/r2|bucket|存储|上传|下载/i,
  release:/release|deploy|升级|发布|部署/i, test:/test|regression|验收|测试|回归/i,
  security:/security|isolation|权限|隔离|安全/i, docs:/documentation|readme|文档/i,
  infra:/runner|linux|macos|worker|执行端/i, performance:/latency|performance|性能|延迟/i,
  reports:/report|报告|日报/i,
};
export type AffinityMemory={modules:string[];touchedModules:string[];messageFeatures:string[];taskType?:string;firstReportAt?:string;reworkCount:number;startedAt?:string;completedAt?:string};
const bad=():never=>{throw new CompanyError('invalid','亲和度参数无效或含敏感材料');};
const safeId=(v:unknown):v is string=>{
  if(typeof v!=='string'||v.length>128||!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,7}$/.test(v)||/[A-Za-z0-9_-]{32,}/.test(v)||/(?:^|[./])\.\.(?:$|[./])/.test(v)||/(?:secret|credential|private[_-]?key|password|\.pem|\.env)/i.test(v))return false;
  try{return dailySafeProse(v,'模块标识',128)===v;}catch{return false;}
};
const list=(v:unknown,strict=false):string[]=>{
  if(v===undefined)return [];
  if(!Array.isArray(v)||v.length>32||!v.every(safeId)){if(strict)return bad();return [];}
  return [...new Set(v)].sort();
};
const safeType=(v:unknown,strict=false):string|undefined=>{
  if(v===undefined)return undefined;
  if(!safeId(v)||v.includes('/')||v.length>48){if(strict)return bad();return undefined;}return v;
};
function features(v:unknown,query=false):string[]{
  if(v===undefined)return [];
  if(typeof v!=='string'||v.length>20000){if(query)return bad();return [];}
  // Credentials, private paths and URLs are never tokenized; a sensitive source
  // gets no features at all. Fixed technical word classes cannot reconstruct it.
  try{dailySafeProse(v,'推荐文本',20000);}catch{return [];}
  if(dualDisplayText(v)!==v)return [];
  const text=v.replace(/(?:https?|file):\/\/[^\s]+|(?:^|\s)\/[\w./-]+/gi,' ');
  return Object.keys(labels).filter(k=>labels[k]!.test(text)).sort();
}
const timestamp=(v:unknown):string|undefined=>typeof v==='string'&&Number.isFinite(Date.parse(v))?v:undefined;
function priorOf(prior:unknown):AffinityMemory{
  const p=(prior&&typeof prior==='object'?prior:{}) as Partial<AffinityMemory>;
  const type=safeType(p.taskType);
  const known=Array.isArray(p.messageFeatures)?[...new Set(p.messageFeatures.filter(k=>Object.hasOwn(labels,k)))].sort():[];
  return {modules:list(p.modules),touchedModules:list(p.touchedModules),messageFeatures:known,reworkCount:Number.isSafeInteger(p.reworkCount)&&p.reworkCount!>=0?p.reworkCount!:0,
    ...(type?{taskType:type}:{}),...(timestamp(p.startedAt)?{startedAt:p.startedAt}:{}),...(timestamp(p.firstReportAt)?{firstReportAt:p.firstReportAt}:{}),...(timestamp(p.completedAt)?{completedAt:p.completedAt}:{})};
}
export function affinityDispatch(input:{message?:unknown;modules?:unknown;taskType?:unknown},prior?:unknown):AffinityMemory{
  const p=priorOf(prior),modules=input.modules===undefined?p.modules:list(input.modules,true),type=input.taskType===undefined?p.taskType:safeType(input.taskType,true);
  return {...p,modules,messageFeatures:input.message===undefined?p.messageFeatures:[...new Set([...p.messageFeatures,...features(input.message)])].sort(),...(type?{taskType:type}:{})};
}
export function affinitySubmit(input:{touchedModules?:unknown},prior?:unknown):AffinityMemory{
  const p=priorOf(prior);return {...p,touchedModules:[...new Set([...p.touchedModules,...list(input.touchedModules,true)])].sort().slice(0,32)};
}
export function affinityTransition(prior:unknown,action:'claim'|'report'|'rework'|'accept',now:string):AffinityMemory{
  const p=priorOf(prior);
  if(!timestamp(now))return bad();
  if(action==='claim')return {...p,startedAt:p.startedAt??now};
  if(action==='report')return {...p,firstReportAt:p.firstReportAt??now};
  if(action==='rework')return {...p,reworkCount:Math.min(Number.MAX_SAFE_INTEGER,p.reworkCount+1)};
  return {...p,completedAt:now};
}
type Request={project?:unknown;modules?:unknown;taskType?:unknown;message?:unknown};
type Candidate={sessionId:string;status:string;projects:string[];member:boolean;pendingCount:number|null};
type Fact={project?:string;executorSessionId?:string;lastExecutorSessionId?:string;lease?:{expiresAt?:number;executorSessionId?:string};state:string;affinity?:unknown;version:number};
const overlap=(a:string[],b:string[])=>a.length&&b.length?a.filter(x=>b.includes(x)).length/new Set([...a,...b]).size:0;
const round=(x:number)=>Math.round(x*1000)/1000;
export function rankAffinity<T extends Candidate>(team:T[],facts:Fact[],request:Request,now:number){
  const modules=list(request.modules,true),type=safeType(request.taskType,true),message=features(request.message,true);
  return team.filter(r=>r.member&&(request.project===undefined||r.projects.includes(String(request.project)))).map(r=>{
    const scopeFacts=facts.filter(f=>!f.project||r.projects.includes(f.project));
    const history=scopeFacts.filter(f=>(f.lastExecutorSessionId??f.executorSessionId)===r.sessionId&&f.state==='done'&&f.affinity!=null).map(f=>priorOf(f.affinity));
    const active=scopeFacts.filter(f=>(f.lease?.executorSessionId??f.executorSessionId)===r.sessionId&&f.state!=='done'&&(f.state!=='claimed'||Number(f.lease?.expiresAt)>now)).length;
    const high=scopeFacts.filter(f=>(f.lastExecutorSessionId??f.executorSessionId)===r.sessionId&&f.state!=='done'&&priorOf(f.affinity).reworkCount>=2).length;
    const judged=history.filter(h=>h.firstReportAt&&h.completedAt);
    const first=judged.length?judged.filter(h=>h.reworkCount===0).length/judged.length:null;
    const elapsed=judged.flatMap(h=>{
      if(!h.startedAt||!h.completedAt)return [];
      const d=(Date.parse(h.completedAt)-Date.parse(h.startedAt))/1000;return Number.isFinite(d)&&d>=0?[d]:[];
    });
    const avg=elapsed.length?Math.round(elapsed.reduce((sum,n)=>sum+n,0)/elapsed.length):null;
    const load=r.status==='offline'||r.status==='needs_attention'?0:r.status==='busy'?0.25/(1+active):1/(1+active);
    const scoreBreakdown={moduleOverlap:round(Math.max(0,...history.map(h=>overlap(modules,[...new Set([...h.modules,...h.touchedModules])])))),textSimilarity:round(Math.max(0,...history.map(h=>overlap(message,h.messageFeatures)))),
      specialty:type&&history.length?round(history.filter(h=>h.taskType===type).length/history.length):0,
      efficiency:first===null?0:round(first*0.7+(avg===null?0:0.3*3600/(3600+avg))),load:round(load)};
    const score=round(0.30*scoreBreakdown.moduleOverlap+0.25*scoreBreakdown.textSimilarity+0.15*scoreBreakdown.specialty+0.15*scoreBreakdown.efficiency+0.15*scoreBreakdown.load);
    return {...r,score,scoreBreakdown,metrics:{completed:judged.length,firstPassRate:first===null?null:round(first),reworkCount:judged.reduce((n,h)=>n+h.reworkCount,0),elapsedSeconds:avg,activeTasks:active,highRoundTasks:high},
      warnings:[...(high?['high_round_tasks']:[]),...(r.status==='offline'?['offline']:[]),...(r.status==='needs_attention'?['needs_attention']:[]),...(!judged.length?['no_measured_history']:[])]};
  }).sort((a,b)=>b.score-a.score||a.sessionId.localeCompare(b.sessionId));
}
export async function recommendAffinity<T extends Candidate>(db:Surreal,seat:DualSeat,team:T[],raw:Request){
  if(raw.project!==undefined&&(typeof raw.project!=='string'||!seat.projects.includes(raw.project)))throw new CompanyError('forbidden','项目不在当前席位授权范围');
  const candidates=team.filter(r=>r.member&&(raw.project===undefined||r.projects.includes(String(raw.project))));
  // DB returns only bounded metadata projections, not task/instruction/report text.
  const [rows,now]=await db.query<[Fact[],number]>(`SELECT project,executorSessionId,lastExecutorSessionId,{executorSessionId:lease.executorSessionId,expiresAt:lease.expiresAt} AS lease,state,affinity,version,updatedAt FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩
    WHERE kind='dual_task' AND (resolution=NONE OR resolution!='cancelled') AND tenantId=$tenant AND coordinatorSub=$subject AND scope=$scope
      AND (state='done' OR coordinatorId=$seat) AND project IN $projects AND (executorSessionId IN $sessions OR lastExecutorSessionId IN $sessions OR lease.executorSessionId IN $sessions)
    ORDER BY updatedAt DESC LIMIT 200; RETURN time::unix(time::now());`,{tenant:seat.tenantId,subject:seat.coordinatorSub,scope:seat.scope,seat:seat.coordinatorId,projects:raw.project?[raw.project]:seat.projects,sessions:candidates.map(r=>r.sessionId)});
  if(!Array.isArray(rows)||!Number.isFinite(now))throw new CompanyError('unavailable','亲和度投影不可用');
  const ranked=rankAffinity(candidates,rows,raw,now);
  const refs=await recentSessionEvidence(db,seat,ranked.map(r=>({sessionId:r.sessionId,projects:r.projects})),raw.project as string|undefined);
  return ranked.map((candidate,index)=>({...candidate,recentEvidence:refs[index]??[]}));
}
