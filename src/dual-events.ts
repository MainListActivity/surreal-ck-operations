// Authenticated, metadata-only dual work event journal. No callback data reaches audit or tool responses.
import {RecordId,type Surreal} from 'surrealdb';
import {coordinationRecord} from './coordination.ts';
import {mcpPrincipalsOf} from './mcp-principals.ts';
import {cloudAgentScopes,type McpScenarioScope} from './mcp-scopes.ts';
import {isoDateTimeOf} from './iso-time.ts';
import {parseExecutorWakeChannel} from './executor-wake-channel.ts';
import {sha256Hex} from './sha256.ts';
import type {DualActor} from './dual-queue.ts';
import { DAILY_DUE_EVENT, DAILY_DUE_PROJECT, dailyJournalRef, type DailyMode } from './daily-report-clock.ts';
import { dailyReporterBinding, dailyReporterWriteGuard } from './daily-reporter.ts';

export const EVENT_NAME='dual.task.available';
export const EVENT_CAP=512, SUB_CAP=8, TENANT_SUB_CAP=128;
const DEFAULT_TTL=3600_000,MAX_TTL=86400_000,ROTATION_GRACE_MS=300_000;
type Obj=Record<string,unknown>;
type Name=typeof EVENT_NAME|typeof DAILY_DUE_EVENT;
type Filter={project:string;lane?:string;name?:typeof DAILY_DUE_EVENT;bindingRevision?:number};
type EventData={taskId:string;version:number;project:string;eventKind:string;lane?:string;at:string};
type EventRow={key:string;seq:number;at:string} & (
 {name?:undefined;scope:McpScenarioScope;coordinatorSub:string;recipient?:string;recipientSessions?:string[];data:EventData}
 | {name:typeof DAILY_DUE_EVENT;recipient:string;bindingRevision:number;expiresAt:string;data:{project:string;eventKind:typeof DAILY_DUE_EVENT;date:string;windowStart:string;windowEnd:string;idempotencyKey:string;mode:DailyMode}}
);
const isDaily=(e:EventRow):e is Extract<EventRow,{name:typeof DAILY_DUE_EVENT}>=>e.name===DAILY_DUE_EVENT;
type Journal={seq:number;entries:EventRow[];cursorKey?:string};
type PendingMessage={seq:number;id:string;cursor:string;attempts:number;firstAt:number;lastAttemptAt?:number};
type Sub={profile:'final'|'draft';id:string;sub:string;sid:string;tenant:string;scope:McpScenarioScope;filter:Filter;sealed:string;verifiedUntil:number;previous?:{sealed:string;expiresAt:number};expiresAt:number;bornAt:number;revision:string;authority:string;authRevision?:number;dailyAck?:string[];watermark:number;abandoned?:number[];pendingDelivery?:PendingMessage;pendingGap?:PendingMessage;inFlight?:{id:string;until:number}};
type Subs={rev?:string;items:Sub[]};
type Live={bindingRevision?:number;logicalSession:string;tenant:string;projects:string[];lanes:string[];coordinatorSub?:string;fenceAt:number;now:number;authority:string};
export interface EventHost{
 seal(url:string,secret:string,binding:string):string;
 open(ciphertext:string,binding:string):{url:string;secret:string};
 verify(url:string,secret:string,subscriptionId:string,principal?:string):Promise<void>;
 deliver(url:string,secret:string,subscriptionId:string,eventId:string,body:Record<string,unknown>,previousSecret?:string):Promise<boolean>;
 deliverAttempt?(url:string,secret:string,subscriptionId:string,eventId:string,body:Record<string,unknown>,previousSecret?:string):Promise<'accepted'|'retry'|'stop'|'gone'|'oversized'>;
}
export class EventError extends Error {
 constructor(readonly kind:'invalid'|'forbidden'|'not_found'|'unsupported'|'resource_exhausted'|'callback'|'unavailable',readonly reason?:string){ super(kind); }
}
const fail=(kind:EventError['kind'],reason?:string):never=>{throw new EventError(kind,reason);};
const obj=(x:unknown):Obj=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Obj:fail('invalid');
const id=(x:unknown):string=>typeof x==='string'&&/^[\w.:-]{1,128}$/.test(x)?x:fail('invalid');
const keys=(x:Obj,allowed:string[])=>{if(Object.keys(x).some(k=>!allowed.includes(k)&&k!=='_meta'))fail('invalid');};
const journal=(tenant:string)=>new RecordId('company_meta','dual:events:'+tenant);
const subscriptions=(tenant:string)=>new RecordId('company_meta','dual:eventsubs:'+tenant);
const fence=(type:'sub'|'session',v:string)=>new RecordId('company_meta','mcp_agent_revoke:'+type+':'+v);
const eventKey=(e:EventRow)=>'evt_'+sha256Hex(e.key);
const binding=(s:Pick<Sub,'tenant'|'scope'|'sub'|'sid'|'id'|'revision'|'profile'>)=>JSON.stringify([s.tenant,s.scope,s.sub,s.sid,s.id,s.revision,s.profile]);
const previousBinding=(s:Parameters<typeof binding>[0])=>binding(s)+':previous';
function sameAuthority(s:Sub|undefined,a:DualActor,l:Live,profile:Sub['profile']):s is Sub{
 return !!s&&s.sub===a.sub&&s.scope===a.scope&&s.tenant===l.tenant&&s.expiresAt>l.now&&s.authority===l.authority&&
   s.sid===a.sessionId&&s.profile===profile&&l.projects.includes(s.filter.project)&&(!s.filter.lane||l.lanes.includes(s.filter.lane))&&(!l.fenceAt||l.fenceAt<s.bornAt);
}

// Called only inside the business version/receipt transaction, including pool and pull-only tasks.
// Monotonic cursor and bounded journal share one record, so append and task commit cannot diverge.
export const eventAppendSql=`
 IF $entry.action IN ['dispatch','rework','supplement','next','nudge'] {
   LET $event_log=type::record('company_meta','dual:events:'+$entry.tenantId);
   LET $event_old=SELECT * FROM ONLY $event_log;
   LET $event_seq=($event_old.seq ?? 0)+1;
   LET $event_row={key:$entry.eventKey,seq:$event_seq,at:<string>time::now(),scope:$entry.scope,
     coordinatorSub:$entry.coordinatorSub,recipient:$entry.recipientSub,recipientSessions:$entry.recipientSessions,
     data:{taskId:$entry.taskId,version:$entry.version,project:$entry.project,eventKind:$entry.action,lane:$entry.lane,at:<string>time::now()}};
   LET $event_items=array::append(($event_old.entries ?? []),$event_row);
   LET $event_offset=math::max([0,array::len($event_items)-${EVENT_CAP}]);
   UPSERT ONLY $event_log SET kind='dual_event_log',seq=$event_seq,cursorKey=($event_old.cursorKey ?? <string>rand::uuid()),entries=array::slice($event_items,$event_offset,array::len($event_items)) RETURN NONE;
 };
`;

async function live(db:Surreal,a:Pick<DualActor,'sub'|'sessionId'|'scope'|'tenantId'>,bornAt?:number):Promise<Live>{
 const [ps,g,sf,sid,[stamp]]=await Promise.all([mcpPrincipalsOf(db),db.select<Obj>(coordinationRecord('grant',a.sub)),db.select<Obj>(fence('sub',a.sub)),db.select(fence('session',a.sessionId)),db.query<[string]>('RETURN <string>time::now();')]);
 const p=ps.find(p=>p.sub===a.sub), c=p?.cloudAgent, now=Date.parse(isoDateTimeOf(stamp));
 const fenceAt=sf?Date.parse(isoDateTimeOf(sf.updatedAt)):0;
 if(!Number.isFinite(now))return fail('unavailable');
 if(!p?.enabled||!c||c.identity!=='executor'||c.tenantId!==a.tenantId||!cloudAgentScopes(c).allowedScopes.includes(a.scope)||
    g?.enabled!==true||g.subject!==a.sub||!Array.isArray(g.projects)||!g.projects.every(p=>typeof p==='string')||
    sid||sf&&(sf.state!=='confirmed'||sf.subject!==a.sub||!Number.isFinite(fenceAt)||(bornAt!==undefined&&fenceAt>=bornAt)))return fail('forbidden');
 const authority=sha256Hex(JSON.stringify([p.updated_at??null,String(g.issuedAt??''),g.eventsAuthorityEpoch??null,g.permissionRevision??null,sf?.attempt??null,c.identity,c.coordinatorSub??null,
   [...(c.lanes??[])].sort(),[...cloudAgentScopes(c).allowedScopes].sort(),[...g.projects].sort(),g.enabled]));
 return {logicalSession:'cloud:'+c.identityKey,tenant:c.tenantId,projects:g.projects as string[],lanes:c.lanes??[],coordinatorSub:c.coordinatorSub,fenceAt,now,authority};
}
async function scoped(db:Surreal,a:DualActor,args:unknown,event:Name):Promise<{f:Filter;l:Live}>{
 if(a.identity!=='executor')return fail('forbidden');
 const l=await live(db,a), o=obj(args??{});keys(o,['project','lane']);
 const project=id(o.project),lane=o.lane===undefined?undefined:id(o.lane);
 if(event===DAILY_DUE_EVENT){
   if(project!==DAILY_DUE_PROJECT||lane!==undefined||!a.projects.includes(project)||!l.projects.includes(project))return fail('forbidden');
   const binding=await dailyReporterBinding(db,a);if(!binding)return fail('forbidden');
   return {f:{project,name:DAILY_DUE_EVENT,bindingRevision:binding.revision},l:{...l,bindingRevision:binding.revision}};
 }
 if(!l.projects.includes(project)||!a.projects.includes(project)||lane&&!l.lanes.includes(lane))return fail('forbidden');
 return {f:{project,...(lane?{lane}:{})},l};
}
function matches(e:EventRow,s:{sub:string;scope:McpScenarioScope;filter:Filter},l:Live){
 if(isDaily(e))return s.filter.name===DAILY_DUE_EVENT&&s.filter.project===DAILY_DUE_PROJECT&&e.data.project===DAILY_DUE_PROJECT&&!s.filter.lane&&
    e.recipient===s.sub&&e.bindingRevision===s.filter.bindingRevision&&e.bindingRevision===l.bindingRevision&&Date.parse(e.expiresAt)>l.now;
 if(s.filter.name===DAILY_DUE_EVENT)return false;
 return e.scope===s.scope&&e.data.project===s.filter.project&&l.projects.includes(e.data.project)&&
   (!s.filter.lane||e.data.lane===s.filter.lane)&&(!e.data.lane||l.lanes.includes(e.data.lane))&&
   (!e.recipient||e.recipient===s.sub)&&(e.recipientSessions===undefined||e.recipientSessions.includes(l.logicalSession))&&(!l.coordinatorSub||e.coordinatorSub===l.coordinatorSub);
}
const cursorContext=(a:{sub:string;scope:McpScenarioScope},tenant:string,f:Filter)=>JSON.stringify(f.name===DAILY_DUE_EVENT
 ?[tenant,a.sub,a.scope,DAILY_DUE_EVENT,f.project,f.bindingRevision]:[tenant,a.sub,a.scope,f.project,f.lane??null]);
const b64url=(raw:Uint8Array)=>btoa(String.fromCharCode(...raw)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const from64url=(s:string)=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
async function cursorCipher(log:Journal){
 if(!log.cursorKey)return fail('unavailable');
 const key=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('dual-events-cursor-v1:'+log.cursorKey));
 return crypto.subtle.importKey('raw',key,'AES-GCM',false,['encrypt','decrypt']);
}
async function cursor(a:{sub:string;scope:McpScenarioScope},tenant:string,f:Filter,n:number,log:Journal):Promise<string>{
 const context=cursorContext(a,tenant,f);
 // Before the first event exists there is no journal key. This scoped bootstrap
 // token can only represent position zero, with no observable queue counter.
 if(!log.cursorKey&&n===0)return 'c1.start.'+sha256Hex(context);
 const iv=crypto.getRandomValues(new Uint8Array(12)), key=await cursorCipher(log);
 const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(context)},key,new TextEncoder().encode(String(n))));
 const packed=new Uint8Array(iv.length+encrypted.length);packed.set(iv);packed.set(encrypted,iv.length);
 return 'c1.'+b64url(packed);
}
async function position(a:{sub:string;scope:McpScenarioScope},tenant:string,f:Filter,v:unknown,log:Journal):Promise<number>{
 if(v===undefined||v===null)return log.seq;
 const context=cursorContext(a,tenant,f);
 if(v==='c1.start.'+sha256Hex(context))return 0;
 if(typeof v!=='string'||!/^c1\.[A-Za-z0-9_-]{39,100}$/.test(v))return fail('invalid');
 try{
   const packed=from64url(v.slice(3)),key=await cursorCipher(log);
   const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:packed.slice(0,12),additionalData:new TextEncoder().encode(context)},key,packed.slice(12));
   const encoded=new TextDecoder().decode(raw),n=Number(encoded);
   if(!/^\d+$/.test(encoded)||!Number.isSafeInteger(n)||n<0||n>log.seq)return fail('invalid');
   return n;
 }catch{return fail('invalid');}
}
const publicEvent=(e:EventRow):{eventId:string;name:Name;timestamp:string;data:Record<string,unknown>}=>isDaily(e)?
 {eventId:eventKey(e),name:DAILY_DUE_EVENT,timestamp:e.at,data:{project:e.data.project,eventKind:DAILY_DUE_EVENT,mode:e.data.mode,date:e.data.date,windowStart:e.data.windowStart,windowEnd:e.data.windowEnd,idempotencyKey:e.data.idempotencyKey}}:
 ({eventId:eventKey(e),name:EVENT_NAME,timestamp:e.at,data:{taskId:e.data.taskId,version:e.data.version,project:e.data.project,eventKind:e.data.eventKind,...(e.data.lane?{lane:e.data.lane}:{}),at:e.data.at}});
// Separate journals: reporting activity must not advance a code-queue cursor,
// evict coding history, or induce a gap notification on the existing subscription.
const safeGet=async(db:Surreal,tenant:string,event:Name=EVENT_NAME):Promise<Journal>=>await db.select<Journal>(event===DAILY_DUE_EVENT?dailyJournalRef(tenant):journal(tenant))??{seq:0,entries:[]};
function name(o:Obj):Name {return o.name===EVENT_NAME||o.name===DAILY_DUE_EVENT?o.name:fail('not_found','event');}
export async function listEvents(db:Surreal,a:DualActor){
 if(a.identity!=='executor')return fail('forbidden');
 const l=await live(db,a), projects=l.projects.filter(p=>a.projects.includes(p));if(!projects.length)return {events:[]};
 const reporter=projects.includes(DAILY_DUE_PROJECT)?await dailyReporterBinding(db,a):null;
 return {events:[...(reporter?[{name:DAILY_DUE_EVENT,description:'仅被老板指定的全公司日报主笔：按此统计窗执行 daily_report collect/publish。不是派单，不调用 work_next。',delivery:['webhook','poll'],
  inputSchema:{type:'object',properties:{project:{type:'string',enum:[DAILY_DUE_PROJECT]}},required:['project'],additionalProperties:false},
  payloadSchema:{type:'object',properties:{project:{type:'string',enum:[DAILY_DUE_PROJECT]},eventKind:{type:'string',enum:[DAILY_DUE_EVENT]},mode:{type:'string',enum:['scheduled','manual']},date:{type:'string',format:'date'},windowStart:{type:'string',format:'date-time'},windowEnd:{type:'string',format:'date-time'},idempotencyKey:{type:'string'}},required:['project','eventKind','mode','date','windowStart','windowEnd','idempotencyKey'],additionalProperties:false}}]:[]),{name:EVENT_NAME,description:'协同任务已有新指令，请经 work_next 领取。',delivery:['webhook','poll'],
  inputSchema:{type:'object',properties:{project:{type:'string',enum:projects},...(l.lanes.length?{lane:{type:'string',enum:l.lanes}}:{})},required:['project'],additionalProperties:false},
  payloadSchema:{type:'object',properties:{taskId:{type:'string'},version:{type:'integer'},project:{type:'string'},eventKind:{type:'string',enum:['dispatch','rework','supplement','next','nudge']},lane:{type:'string'},at:{type:'string',format:'date-time'}},required:['taskId','version','project','eventKind','at'],additionalProperties:false}}]};
}
function range(o:Obj,l:Live,log:Journal,p:number){
 let truncated=p<(log.entries[0]?.seq??log.seq+1)-1;
 if(o.maxAgeMs!==undefined&&(!Number.isSafeInteger(o.maxAgeMs)||Number(o.maxAgeMs)<0))return fail('invalid');
 if(typeof o.maxAgeMs==='number'){const prior=log.entries.filter(e=>e.seq>p&&Date.parse(e.at)<l.now-Number(o.maxAgeMs));if(prior.length){p=prior.at(-1)!.seq;truncated=true;}}
 return {p,truncated};
}
export async function pollEvents(db:Surreal,a:DualActor,args:unknown){
 const o=obj(args);keys(o,['name','arguments','cursor','maxAgeMs','maxEvents','limit']);const event=name(o);
 const {f,l}=await scoped(db,a,o.arguments,event),log=await safeGet(db,l.tenant,event),{p,truncated}=range(o,l,log,await position(a,l.tenant,f,o.cursor,log));
 if(o.maxEvents!==undefined&&o.limit!==undefined&&o.maxEvents!==o.limit)return fail('invalid');
 const supplied=o.maxEvents??o.limit??50;if(!Number.isSafeInteger(supplied)||Number(supplied)<1)return fail('invalid');
 const cap=Math.min(100,Number(supplied)), all=log.entries.filter(e=>e.seq>p&&matches(e,{sub:a.sub,scope:a.scope,filter:f},l)),selected=all.slice(0,cap),hasMore=all.length>cap;
 return {events:selected.map(publicEvent),cursor:await cursor(a,l.tenant,f,hasMore?selected.at(-1)!.seq:log.seq,log),truncated,hasMore,nextPollMs:30000};
}
function callback(o:Obj,requireSecret:boolean){const d=obj(o.delivery);keys(d,requireSecret?['mode','url','secret']:['mode','url']);
 if(d.mode!=='webhook'&&(requireSecret||d.mode!==undefined))return fail('unsupported','webhook');
 let url:string;try{const parsed=parseExecutorWakeChannel({kind:'webhook',url:d.url});if(parsed.kind!=='webhook')return fail('invalid');url=parsed.url;}catch{return fail('invalid');}
 // Identity depends on the exact validated URL; all credential-bearing parts are sealed or hashed.
 if(!requireSecret)return {url,secret:''};
 if(typeof d.secret!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(d.secret))return fail('invalid');
 try{const raw=atob(d.secret.slice(6));if(raw.length<24||raw.length>64||btoa(raw)!==d.secret.slice(6))return fail('invalid');}catch{return fail('invalid');}
 return {url,secret:d.secret};
}
const subId=(a:DualActor,l:Live,f:Filter,url:string)=>'sub_'+sha256Hex(JSON.stringify(f.name===DAILY_DUE_EVENT
 ?[l.tenant,a.sub,a.scope,DAILY_DUE_EVENT,f.project,f.bindingRevision,url]:[l.tenant,a.sub,a.scope,EVENT_NAME,f.project,f.lane??null,url]));
const snapshot=async(db:Surreal,t:string):Promise<Subs>=>await db.select<Subs>(subscriptions(t))??{items:[]};
// Tenant-wide revision CAS bounds storage and serializes subscription activation, cancellation and delivery.
type CommitGate={sql:string;vars:Record<string,unknown>};
async function save(db:Surreal,t:string,old:Subs,items:Sub[],gate?:CommitGate):Promise<boolean>{
 const rev=crypto.randomUUID(), ref=subscriptions(t);
 try{
 await db.query(`BEGIN; ${gate?.sql??''} LET $current=SELECT * FROM ONLY $ref; IF $current.rev != $oldRev { THROW 'events race'; }; UPSERT ONLY $ref SET kind='dual_event_subscriptions',rev=$rev,items=$items RETURN NONE; COMMIT;`,{...gate?.vars,ref,oldRev:old.rev,rev,items});return true;
 }catch(e){if(e instanceof Error&&e.message.includes('daily forbidden'))return fail('forbidden');if(e instanceof Error&&/events race|conflict|already exists/i.test(e.message))return false;throw e;}
}
async function modify<T>(db:Surreal,t:string,f:(old:Subs)=>Promise<{items:Sub[];value:T}|undefined>,gate?:CommitGate):Promise<T|undefined>{
 for(let attempt=0;attempt<16;attempt++){
   const old=await snapshot(db,t),change=await f(old);if(!change)return undefined;
   if(await save(db,t,old,change.items,gate))return change.value;
   // Multiple subscriptions in one dispatch contend for this bounded tenant row.
   // Randomized, capped CAS backoff lets the winner finish without serializing
   // independent webhook network calls or holding the DB transaction over I/O.
   const delay=Math.min(30,2+attempt*3);await new Promise(resolve=>setTimeout(resolve,delay+Math.floor(Math.random()*delay)));
 }
 return fail('unavailable');
}
function subActor(s:Sub){return {tenantId:s.tenant,scope:s.scope,sub:s.sub,sessionId:s.sid};}
async function validSub(db:Surreal,s:Sub):Promise<Live|undefined>{
 // An observed definite authority change invalidates the durable subscription.
 // A transient DB failure throws instead, both preventing delivery and preserving the
 // subscription for a later authenticated retry. Never delete a concurrent replacement.
 try{
   const l=await live(db,subActor(s),s.bornAt);
   if(s.filter.name===DAILY_DUE_EVENT){
     if(s.filter.project!==DAILY_DUE_PROJECT||s.filter.lane!==undefined)throw new EventError('forbidden');
     const reporter=await dailyReporterBinding(db,{...subActor(s),identity:'executor',projects:l.projects,...(s.authRevision?{authRevision:s.authRevision}:{})});
     if(!reporter||reporter.revision!==s.filter.bindingRevision)throw new EventError('forbidden');
     l.bindingRevision=reporter.revision;
   }
   if(l.now<s.expiresAt&&l.authority===s.authority&&l.projects.includes(s.filter.project)&&(!s.filter.lane||l.lanes.includes(s.filter.lane)))return l;
 }catch(e){if(!(e instanceof EventError&&e.kind==='forbidden'))return fail('unavailable');}
 await modify(db,s.tenant,async old=>old.items.some(x=>x.id===s.id&&x.revision===s.revision)
   ?{items:old.items.filter(x=>!(x.id===s.id&&x.revision===s.revision)),value:true}:undefined);
 return undefined;
}
export async function subscribeEvent(db:Surreal,a:DualActor,args:unknown,host:EventHost,profile:'final'|'draft'='final'){
 const o=obj(args);keys(o,['name','arguments','delivery','cursor','maxAgeMs','ttlMs']);const event=name(o);
 const {f,l}=await scoped(db,a,o.arguments,event),c=callback(o,true),id=subId(a,l,f,c.url);
 const ttl=o.ttlMs===null?MAX_TTL:o.ttlMs??DEFAULT_TTL;if(!Number.isSafeInteger(ttl)||Number(ttl)<1)return fail('invalid');
 const life=Math.min(MAX_TTL,Number(ttl)), revision=crypto.randomUUID(), log=await safeGet(db,l.tenant,event);
 const requested=range(o,l,log,await position(a,l.tenant,f,o.cursor,log));
 const prior=await snapshot(db,l.tenant);
 const active=prior.items.filter(s=>s.expiresAt>l.now&&s.id!==id);
 if(active.filter(s=>s.sub===a.sub).length>=SUB_CAP||active.length>=TENANT_SUB_CAP)return fail('resource_exhausted');
 // A verification cache covers only the exact already verified live binding and
 // signing key, never a new session, authority revision, URL or secret.
 const previous=prior.items.find(s=>s.id===id);
 let previousCredential:{url:string;secret:string}|undefined, rotatingCredential:{url:string;secret:string}|undefined;
 if(sameAuthority(previous,a,l,profile)&&previous.filter.bindingRevision===f.bindingRevision){
   try{
     const candidate=host.open(previous.sealed,binding(previous));
     if(candidate.url===c.url)previousCredential=candidate;
     if(previous.previous&&previous.previous.expiresAt>l.now){
       const old=host.open(previous.previous.sealed,previousBinding(previous));
       if(old.url===c.url)rotatingCredential=old;
     }
   }catch{/* unable to prove old binding: require a fresh challenge, never carry old secret */}
 }
 let cacheSource:Sub|undefined;
 if(previousCredential?.secret===c.secret&&previous!.verifiedUntil>l.now)cacheSource=previous;
 // Scope this search to at most the subject's existing subscription cap. A
 // validated principal may use the same callback and key for several filters
 // without turning those filters into repeated verification traffic.
 if(!cacheSource&&event===EVENT_NAME){
   for(const candidate of prior.items.filter(s=>s.id!==id&&!s.filter.name&&sameAuthority(s,a,l,profile)&&s.verifiedUntil>l.now).slice(0,SUB_CAP)){
     try{const stored=host.open(candidate.sealed,binding(candidate));if(stored.url===c.url&&stored.secret===c.secret){cacheSource=candidate;break;}}catch{/* stale encrypted record, no cache */}
   }
 }
 const verified=!!cacheSource;
 // Challenge precedes activation unless covered by the bounded verified cache.
 await scoped(db,a,o.arguments,event);
 if(!verified)try{await host.verify(c.url,c.secret,id,JSON.stringify([l.tenant,a.sub]));}catch(e){if(e instanceof Error&&e.message==='verification_limit')return fail('resource_exhausted');return fail('callback',e instanceof Error&&['connection_refused','timeout','tls_error','http_4xx','http_5xx','challenge_failed'].includes(e.message)?e.message:'challenge_failed');}
 const installed=await modify(db,l.tenant,async old=>{
   // Do not resurrect a concurrent unsubscribe or permission change during challenge.
   const before=prior.items.find(s=>s.id===id),current=old.items.find(s=>s.id===id);
   if(old.rev!==prior.rev||before?.revision!==current?.revision||current?.inFlight&&current.inFlight.until>l.now||current&&current.profile!==profile&&current.expiresAt>l.now)return fail('unavailable');
   const {l:now}=await scoped(db,a,o.arguments,event);if(now.fenceAt!==l.fenceAt||now.authority!==l.authority||now.bindingRevision!==l.bindingRevision)return fail('forbidden');
   const keep=old.items.filter(s=>s.expiresAt>now.now&&s.id!==id);
   if(keep.filter(s=>s.sub===a.sub).length>=SUB_CAP||keep.length>=TENANT_SUB_CAP)return fail('resource_exhausted');
   const expiresAt=Math.min(now.now+life,Number.isSafeInteger(a.tokenExp)?a.tokenExp!*1000:now.now+life);if(expiresAt<=now.now)return fail('forbidden');
   const sameLive=sameAuthority(current,a,now,profile)&&current.filter.bindingRevision===f.bindingRevision;
   const cached=cacheSource?old.items.find(s=>s.id===cacheSource!.id&&s.revision===cacheSource!.revision):undefined;
   if(verified&&(!sameAuthority(cached,a,now,profile)||cached.verifiedUntil<=now.now))return fail('unavailable');
   const verifiedUntil=Math.min(expiresAt,verified?cached!.verifiedUntil:l.now+DEFAULT_TTL);
   const floor=(log.entries[0]?.seq??log.seq+1)-1;
   // A new, explicitly opted-in reporter may pick up the still-live due item
   // queued earlier today while no subscriber existed. No prior grant/day is replayed.
   const firstPending=event===DAILY_DUE_EVENT&&!o.cursor&&o.maxAgeMs===undefined?log.entries.find(e=>isDaily(e)&&!Object.hasOwn(e,'deliveredAt')&&!Object.hasOwn(e,'archivedAt')&&matches(e,{sub:a.sub,scope:a.scope,filter:f},now)):undefined;
   const start=sameLive?current!.watermark:firstPending?Math.min(requested.p,firstPending.seq-1):requested.p;
   // A refresh can explicitly acknowledge the retention gap through its truncated
   // response. Don't carry stale pending messages at/below the advertised floor.
   const watermark=Math.max(start,floor);
   const base={id,profile,...(f.name&&a.authRevision?{authRevision:a.authRevision}:{}),sub:a.sub,sid:a.sessionId,scope:a.scope,tenant:l.tenant,filter:f,expiresAt,verifiedUntil,bornAt:now.now,revision,authority:now.authority,
     watermark,...(sameLive&&current!.dailyAck?{dailyAck:current!.dailyAck}:{}),...(sameLive&&current!.pendingDelivery&&current!.pendingDelivery.seq>watermark?{pendingDelivery:current!.pendingDelivery}:{}),
     ...(sameLive&&current!.pendingGap&&current!.pendingGap.seq>watermark?{pendingGap:current!.pendingGap}:{}),
     ...(sameLive&&current!.abandoned?{abandoned:current!.abandoned}:{})};
   let retiring:Sub['previous'];
   if(sameLive&&previousCredential){
     if(previousCredential.secret!==c.secret){
       retiring={sealed:host.seal(c.url,previousCredential.secret,previousBinding(base)),expiresAt:Math.min(now.now+ROTATION_GRACE_MS,expiresAt)};
     }else if(rotatingCredential&&current!.previous&&current!.previous.expiresAt>now.now){
       retiring={sealed:host.seal(c.url,rotatingCredential.secret,previousBinding(base)),expiresAt:Math.min(current!.previous.expiresAt,expiresAt)};
     }
   }
   const s:Sub={...base,sealed:host.seal(c.url,c.secret,binding(base)),...(retiring?{previous:retiring}:{})};
   return {items:[...keep,s],value:s};
 },event===DAILY_DUE_EVENT?dailyReporterWriteGuard(a,l.bindingRevision!):undefined);
 if(!installed)return fail('unavailable');
 // Return only an acknowledged watermark; refresh/dispatch can resume durable history.
 const latest=await safeGet(db,l.tenant,event);
 if(latest.seq>installed.watermark)await drainSub(db,installed,latest.seq,host,performance.now()+11_000);
 const final=(await snapshot(db,l.tenant)).items.find(s=>s.id===id&&s.revision===installed.revision);
 if(!final||!await validSub(db,final))return fail('forbidden');
 return {id,refreshBefore:new Date(final.expiresAt).toISOString(),cursor:await cursor(a,l.tenant,f,Math.min(final.watermark,latest.seq),latest),truncated:requested.truncated||!!(previous&&sameAuthority(previous,a,l,profile)&&previous.watermark<(log.entries[0]?.seq??log.seq+1)-1)};
}
export async function unsubscribeEvent(db:Surreal,a:DualActor,args:unknown,profile:'final'|'draft'='final'){
 const o=obj(args);keys(o,['name','arguments','delivery']);const event=name(o);
 const {f,l}=await scoped(db,a,o.arguments,event),c=callback(o,false),id=subId(a,l,f,c.url);
 const removed=await modify(db,l.tenant,async old=>{
   const {l:current}=await scoped(db,a,o.arguments,event);
   const s=old.items.find(s=>s.id===id&&s.profile===profile&&(event===EVENT_NAME||s.sid===a.sessionId&&s.filter.bindingRevision===l.bindingRevision));
   if(!s)return undefined;
   return {items:old.items.filter(x=>x!==s),value:s.expiresAt>current.now&&s.authority===current.authority&&(!current.fenceAt||current.fenceAt<s.bornAt)};
 });
 if(!removed&&profile==='final')return fail('not_found','subscription');
 return {};
}
// Each subscription gets a durable delivery latch and advances its acknowledged watermark.
// Restrict every batch to a shared monotonic budget; transport itself has a hard <=5s limit.
async function drainSub(db:Surreal,candidate:Sub,through:number,host:EventHost,deadline:number):Promise<number>{
 const tenant=candidate.tenant,claim=crypto.randomUUID();
 if(performance.now()+5_000>=deadline)return candidate.watermark;
 const locked=await modify(db,tenant,async old=>{
   const s=old.items.find(s=>s.id===candidate.id&&s.revision===candidate.revision);
   if(!s)return undefined;const l=await validSub(db,s);
   if(!l||s.watermark>=through||s.inFlight&&s.inFlight.until>l.now)return undefined;
   const next={...s,inFlight:{id:claim,until:l.now+60_000}};
   return {items:old.items.map(x=>x.id===s.id?next:x),value:next};
 });
 if(!locked)return (await snapshot(db,tenant)).items.find(x=>x.id===candidate.id)?.watermark??0;
 let watermark=locked.watermark;
 const currentLock=(x:Sub)=>x.id===locked.id&&x.revision===locked.revision&&x.inFlight?.id===claim;
 const advance=async(seq:number,abandon=false,dailyAck?:string)=>{
   const applied=await modify(db,tenant,async old=>{
     const current=old.items.find(currentLock);if(!current)return undefined;
     const {pendingDelivery:pending,pendingGap:gap,...rest}=current;
     const abandoned=(current.abandoned??[]).filter(n=>n>seq-EVENT_CAP);if(abandon&&!abandoned.includes(seq))abandoned.push(seq);
     const next={...rest,watermark:Math.max(current.watermark,seq),abandoned,...(dailyAck?{dailyAck:[...(rest.dailyAck??[]).filter(x=>x!==dailyAck),dailyAck].slice(-EVENT_CAP)}:{}),...(pending&&pending.seq>seq?{pendingDelivery:pending}:{}),...(gap&&gap.seq>seq?{pendingGap:gap}:{})};
     return {items:old.items.map(x=>x.id===current.id?next:x),value:true};
   });
   if(applied)watermark=Math.max(watermark,seq);
   return !!applied;
 };
 try{
   const fresh=await safeGet(db,tenant,locked.filter.name);
   const floor=(fresh.entries[0]?.seq??fresh.seq+1)-1;
   const hasGap=locked.filter.name!==DAILY_DUE_EVENT&&watermark<floor;
   // Draft receivers do not support control envelopes. A refresh gives them an
   // explicit truncated result before replay; do not silently skip history now.
   if(hasGap&&locked.profile==='draft')return watermark;
   const liveAtRead=await validSub(db,locked);if(!liveAtRead)return watermark;
   const eligible=fresh.entries.filter(e=>e.seq>watermark&&e.seq<=through&&matches(e,locked,liveAtRead));
   const pending:(EventRow|{seq:number;control:'gap'})[]=[
     ...(hasGap?[{seq:floor,control:'gap' as const}]:[]),
     ...eligible.slice(0,20)
   ];
   for(const item of pending){
     const gap='control' in item,slot=gap?'pendingGap':'pendingDelivery';
     if(performance.now()+5_000>=deadline)break;
     const current=(await snapshot(db,tenant)).items.find(currentLock);
     if(!current)break;
     const l=await validSub(db,current);if(!l)break;
     if(!gap&&!matches(item,current,l)){if(!await advance(item.seq))break;continue;}
     // A random transport-message ID is committed before POST. A retry (including
     // after server restart or response loss) uses the identical independent ID.
     // Only one pending item per subscription: no unbounded id map. If its event
     // fell out of the retained journal, abandon it and move to the retained item.
     const prepared=await modify(db,tenant,async old=>{
       const s=old.items.find(currentLock);if(!s)return undefined;
       const existing=s[slot];
       if(!gap&&existing&&existing.seq!==item.seq&&existing.seq>watermark&&fresh.entries.some(e=>e.seq===existing.seq&&(current.filter.name!==DAILY_DUE_EVENT||matches(e,current,l))))return undefined;
       const messageId=existing?.seq===item.seq?existing.id:gap?'msg_gap_'+crypto.randomUUID():s.profile==='draft'?eventKey(item):'msg_'+crypto.randomUUID();
       const eventCursor=existing?.seq===item.seq&&existing.cursor?existing.cursor:await cursor(s,tenant,s.filter,item.seq,fresh);
       const prior=existing?.seq===item.seq?existing:undefined;
       const pendingMessage:PendingMessage={seq:item.seq,id:messageId,cursor:eventCursor,attempts:prior?.attempts??0,firstAt:prior?.firstAt??l.now,...(prior?.lastAttemptAt!==undefined?{lastAttemptAt:prior.lastAttemptAt}:{})};
       const next={...s,[slot]:pendingMessage};
       return {items:old.items.map(x=>x.id===s.id?next:x),value:next};
     });
     if(!prepared)break;
     const credential=host.open(prepared.sealed,binding(prepared));
     const message=prepared[slot]!;const body=gap?{type:'gap',cursor:message.cursor}:{...publicEvent(item),cursor:message.cursor};
     let finished=false;
     // Two total attempts, even across requests/restarts. A pending attempt's durable
     // counters precede network I/O; ambiguous crash cannot reset the retry budget.
     // The coding channel keeps its existing two-attempt delivery contract. A daily
     // job stays pending within its own day: bounded exponential backoff, no catch-up
     // in any later day. Permanent receiver refusals require explicit remediation.
     const daily=!gap&&isDaily(item);
     // 32 covers a full 24h at the capped 1h backoff; the actual expiry always wins.
     const maxAttempts=daily?32:2, retryWindow=daily?Math.max(0,Date.parse(item.expiresAt)-message.firstAt):15*60_000;
     while(performance.now()+5_000<deadline){
       const attempt=await modify<{exhausted:true}|{exhausted:false;attempts:number}>(db,tenant,async old=>{
         const s=old.items.find(currentLock),p=s?.[slot];
         if(!s||p?.seq!==item.seq)return undefined;
         const live=await validSub(db,s);if(!live)return undefined;
         if(p.attempts>=maxAttempts||live.now-p.firstAt>=retryWindow)return {items:old.items,value:{exhausted:true as const}};
         if(p.lastAttemptAt!==undefined&&(daily||host.deliverAttempt)&&live.now-p.lastAttemptAt<
            (daily?Math.min(3600_000,60_000*2**Math.max(0,p.attempts-1)):100))return undefined;
         const {previous,...rest}=s;
         const attempts=p.attempts+1;const next={...rest,...(previous&&previous.expiresAt>live.now?{previous}:{}),[slot]:{...p,attempts,lastAttemptAt:live.now}};
         return {items:old.items.map(x=>x.id===s.id?next:x),value:{exhausted:false as const,attempts}};
       });
       if(!attempt)break;
       if(attempt.exhausted){if(!gap)finished=await advance(item.seq,true);break;}
       const final=(await snapshot(db,tenant)).items.find(currentLock);
       if(!final)break;const latestAuthority=await validSub(db,final);
       if(!latestAuthority||performance.now()+5_000>=deadline)break;
       if(!gap&&!matches(item,final,latestAuthority)){finished=await advance(item.seq,true);break;}
       let previousSecret:string|undefined;
       if(final.previous&&final.previous.expiresAt>latestAuthority.now){
         try{const old=host.open(final.previous.sealed,previousBinding(final));if(old.url===credential.url)previousSecret=old.secret;}catch{/* no usable old key */}
       }
       let outcome:'accepted'|'retry'|'stop'|'gone'|'oversized';
       try{
         outcome=host.deliverAttempt?await host.deliverAttempt(credential.url,credential.secret,final.id,message.id,body,previousSecret):
           await host.deliver(credential.url,credential.secret,final.id,message.id,body,previousSecret)?'accepted':'retry';
       }catch{outcome='retry';}
       if(outcome==='accepted'){finished=await advance(item.seq,false,daily?item.key:undefined);break;}
       // 410/413 decline this event, not the subscription (SEP-3415 §delivery).
       if(outcome!=='retry'||attempt.attempts>=maxAttempts){if(!gap)finished=await advance(item.seq,true);break;}
       // The old boolean fixture boundary still resumes via a later request. The
       // production classified transport retries a transient failure immediately.
       if(daily||!host.deliverAttempt||performance.now()+5_100>=deadline)break;
       await new Promise(resolve=>setTimeout(resolve,100));
     }
     if(!finished)break;
   }
   // Irrelevant rows are not messages for this subscription; once all retained
   // matching messages have been completed, advance across them in one write.
   if(eligible.length<=20&&(!pending.length||watermark>=pending.at(-1)!.seq)&&through>watermark&&await validSub(db,locked))await advance(Math.min(through,fresh.seq));
 }catch{/* sanitized, never expose callback details */}
 finally{await modify(db,tenant,async old=>{const current=old.items.find(currentLock);if(!current)return undefined;const {inFlight:_,...rest}=current;
    return {items:old.items.map(x=>x.id===current.id?rest:x),value:true};}).catch(()=>undefined);}
 return watermark;
}
export async function deliverEvent(db:Surreal,tenant:string,key:string,host:EventHost,beforeMatched?:()=>Promise<void>,eventName:Name=EVENT_NAME):Promise<{matched:number;sent:number;pending?:number}>{
 const deadline=performance.now()+11_000,log=await safeGet(db,tenant,eventName),event=log.entries.find(e=>e.key===key);
 // A missing committed receipt event may have been trimmed; never infer no
 // subscription and silently fall back to another delivery route.
 if(!event)return fail('unavailable');
 let matched=0,sent=0,pending=0;
 let routed:Promise<void>|undefined;
 const ensureRoute=()=>routed??=(Promise.resolve().then(()=>beforeMatched?.()).catch(()=>fail('unavailable')));
 const pool=(await snapshot(db,tenant)).items.filter(s=>(s.filter.name??EVENT_NAME)===eventName&&s.filter.project===event.data.project&&
   (isDaily(event)?s.sub===event.recipient:s.scope===event.scope&&(!event.recipient||event.recipient===s.sub)&&(!s.filter.lane||s.filter.lane===event.data.lane)));
 for(let i=0;i<pool.length;i+=4) {
   await Promise.all(pool.slice(i,i+4).map(async candidate=>{
     const l=await validSub(db,candidate);if(!l||!matches(event,candidate,l))return;
     matched++;
     await ensureRoute();
     const watermark=candidate.watermark>=event.seq?candidate.watermark:await drainSub(db,candidate,event.seq,host,deadline);
     const latest=(await snapshot(db,tenant)).items.find(s=>s.id===candidate.id&&s.revision===candidate.revision);
     if(watermark>=event.seq){if(latest&&!latest.abandoned?.includes(event.seq)&&(!isDaily(event)||latest.dailyAck?.includes(event.key)))sent++;}
     else if(latest?.inFlight&&latest.inFlight.until>l.now||latest?.pendingGap||latest?.profile==='draft'&&latest.watermark<(log.entries[0]?.seq??log.seq+1)-1||performance.now()+5000>=deadline)pending++;
   }));
 }
 return {matched,sent,...(pending?{pending}:{})};
}
