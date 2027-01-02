/** Tenant-only daily reporter outbox. No task, lease, seat, affinity or coding
 * Events row is created here. Only the existing VPS host may deliver its data. */
import { type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { sha256Hex } from './sha256.ts';
import { dailyReporterConfigRecord, getDailyReporterConfig } from './daily-reporter.ts';
import { tenantHasDailyActivity } from './tenant-daily-report.ts';
import { DAILY_DUE_EVENT, DAILY_DUE_PROJECT, dailyDbNow, dailyJournalRef, dailyReportWindow, readCurrentDailyRequests,
  type DailyWindow, type DailyMode } from './daily-report-clock.ts';
import { deliverEvent, type EventHost } from './dual-events.ts';

type Status='no_reporter'|'quiet'|'pending'|'delivered'|'archived';
type Result=DailyWindow&{status:Status;mode:DailyMode;idempotencyKey?:string};
type Row={key:string;slot:string;seq:number;recipient:string;bindingRevision:number;expiresAt:string;deliveredAt?:string;archivedAt?:string;archivedVersion?:number;
  data:{mode:DailyMode;date:string;windowStart:string;windowEnd:string}};
type Journal={kind:string;tenantId:string;rev?:string;entries:Row[];quietCut?:string};
// Per-tenant cap on unexpired manual requests; never silently evict an in-flight due.
const CAP=128;

async function enqueue(db:Surreal,tenant:string,mode:DailyMode,requestKey?:string):Promise<Result>{
 for(let attempt=0;attempt<6;attempt++){
  const [now,config]=await Promise.all([dailyDbNow(db),getDailyReporterConfig(db,tenant)]);
  let window=dailyReportWindow(now,config.minuteOfDay,mode);
  if(!config.reporterSub)return {...window,mode,status:'no_reporter'};
  const slot=sha256Hex(JSON.stringify([tenant,mode,window.date,mode==='manual'?requestKey:null]));
  const key='daily_'+sha256Hex(JSON.stringify([slot,config.bindingRevision]));
  const journal=dailyJournalRef(tenant),old=await db.select<Journal>(journal);
  if(old&&(old.kind!=='daily_event_log'||old.tenantId!==tenant||!Array.isArray(old.entries)))throw new CompanyError('unavailable','日报事件日志不可用');
  const prior=old?.entries.find(e=>e.slot===slot&&Date.parse(e.expiresAt)>now.getTime());
  if(prior){
   // One logical date/request slot. A delivered-but-unpublished event belongs to
   // its recipient and grant epoch only; never credit its ACK to a later writer.
   window={date:prior.data.date,windowStart:prior.data.windowStart,windowEnd:prior.data.windowEnd,expiresAt:prior.expiresAt};
   if(prior.archivedAt)return {...window,mode,status:'archived'};
   if(prior.recipient===config.reporterSub&&prior.bindingRevision===config.bindingRevision)
    return {...window,mode,idempotencyKey:key,status:prior.deliveredAt?'delivered':'pending'};
  }
  if(mode==='scheduled'&&old?.quietCut===window.windowEnd)return {...window,mode,status:'quiet'};
  const active=await tenantHasDailyActivity(db,tenant,window.windowStart,window.windowEnd);
  if(!active&&mode==='manual')return {...window,mode,status:'quiet'};
  // The day/request slot is unique. Reassignment replaces only an unarchived
  // slot and creates a fresh transport key and sequence in the new consent epoch.
  const data={mode,date:window.date,windowStart:window.windowStart,windowEnd:window.windowEnd,
    project:DAILY_DUE_PROJECT,eventKind:DAILY_DUE_EVENT,idempotencyKey:key};
  const rev=crypto.randomUUID();
  try {
   await db.query(`BEGIN;
    LET $old=SELECT * FROM ONLY $journal;
    IF $old.rev!=$oldRev { THROW 'daily enqueue race' };
    LET $cfg=SELECT * FROM ONLY $cfgRef;
    IF $cfg.kind!='daily_report_config' OR $cfg.tenantId!=$tenant OR $cfg.reporterSub!=$sub OR $cfg.revision!=$configRevision OR $cfg.bindingRevision!=$binding { THROW 'daily enqueue race' };
    IF <datetime>$expiry<=time::now() {THROW 'daily enqueue race'};
    IF $active {
      LET $items=($old.entries ?? []).filter(|$e| <datetime>$e.expiresAt>time::now() AND $e.slot!=$slot);
      IF array::len($items)>=$cap { THROW 'daily capacity' };
      LET $seq=($old.seq ?? 0)+1;
      LET $e={key:$key,slot:$slot,seq:$seq,at:<string>time::now(),name:$name,recipient:$sub,bindingRevision:$binding,expiresAt:$expiry,data:$data};
      UPSERT ONLY $journal SET kind='daily_event_log',tenantId=$tenant,rev=$rev,seq=$seq,cursorKey=($old.cursorKey ?? <string>rand::uuid()),entries=array::append($items,$e) RETURN NONE;
    } ELSE {
      LET $items=($old.entries ?? []).filter(|$e| <datetime>$e.expiresAt>time::now());
      UPSERT ONLY $journal SET kind='daily_event_log',tenantId=$tenant,rev=$rev,seq=($old.seq ?? 0),entries=$items,quietCut=$windowEnd RETURN NONE;
    };
    COMMIT;`,{journal,oldRev:old?.rev,cfgRef:dailyReporterConfigRecord(tenant),tenant,sub:config.reporterSub,configRevision:config.revision,binding:config.bindingRevision,
     key,slot,rev,expiry:window.expiresAt,data,cap:CAP,name:DAILY_DUE_EVENT,active,windowEnd:window.windowEnd});
   return {...window,mode,...(active?{idempotencyKey:key}:{}),status:active?'pending':'quiet'};
  }catch(e){
   if(/daily capacity/.test(String(e)))throw new CompanyError('limit_reached','当日待发送日报请求过多');
   if(!/daily enqueue race|already contains|already exists|conflict|retry/i.test(String(e)))throw new CompanyError('temporarily_unavailable','日报待发送记录暂不可用');
  }
 }
 throw new CompanyError('temporarily_unavailable','日报请求并发变化，请重试',true);
}
/** Authorized owner command queues work; cannot fake an affirmative delivery before
 * a webhook returned 2xx. No user-supplied text is sent to the target. */
export function requestTenantDailyReport(db:Surreal,tenantId:string,note?:string,requestKey?:string):Promise<Result>{
 if(requestKey!==undefined&&(typeof requestKey!=='string'||!/^[\w.:-]{1,128}$/.test(requestKey))||note!==undefined&&(typeof note!=='string'||note.length>500))
  throw new CompanyError('invalid','日报请求参数无效');
 return enqueue(db,tenantId,'manual',requestKey??crypto.randomUUID());
}
export async function listTenantDailyRequests(db:Surreal,tenantId:string){
 const items=await readCurrentDailyRequests(db,tenantId),cfg=await getDailyReporterConfig(db,tenantId);
 return {items:items.filter(x=>cfg.reporterSub===x.reporterSub&&cfg.bindingRevision===x.bindingRevision)
  .map(({date,windowStart,windowEnd,expiresAt,mode,idempotencyKey,status})=>({date,windowStart,windowEnd,expiresAt,mode,idempotencyKey,status})).reverse()};
}
export async function tickTenantDailyReport(db:Surreal,tenantId:string,host:EventHost){
 const scheduled=await enqueue(db,tenantId,'scheduled');let delivered=0;
 if(scheduled.status==='no_reporter')return {scheduled,delivered};
 // Cheap bounded queue. A failed or absent subscriber stays pending only until the
 // cut; never let an unreachable endpoint delay other tenants or block server startup.
 const cfg=await getDailyReporterConfig(db,tenantId);
 const work=(await readCurrentDailyRequests(db,tenantId)).filter(e=>e.status==='pending'&&e.reporterSub===cfg.reporterSub&&e.bindingRevision===cfg.bindingRevision);
 // Rotate the bounded batch. Permanently unreachable old requests must not starve
 // later due windows; delivery within each subscription still retains journal order.
 const offset=work.length>4?Math.floor((await dailyDbNow(db)).getTime()/60_000)*4%work.length:0;
 for(let i=0;i<Math.min(work.length,4);i++){
  const item=work[(offset+i)%work.length]!;
  let result;
  try {result=await deliverEvent(db,tenantId,item.idempotencyKey,host,undefined,DAILY_DUE_EVENT);}
  catch(error){
   // Normal expiry or simultaneous reassignment/archival can retire the snapshot.
   if(!(await readCurrentDailyRequests(db,tenantId)).some(e=>e.idempotencyKey===item.idempotencyKey&&e.seq===item.seq&&e.status==='pending'))continue;
   throw error;
  }
  if(result.matched>0&&result.sent===result.matched){
   // Guard the *same* immutable sequence, intended sub and authority generation.
   // An owner swap during network I/O must not acknowledge a replacement slot.
   const rows=await db.query<unknown[]>(`BEGIN;
    LET $cfg=SELECT * FROM ONLY $c;
    LET $ok=$cfg.tenantId=$tenant AND $cfg.reporterSub=$sub AND $cfg.bindingRevision=$binding AND
      (SELECT VALUE entries FROM ONLY $ref).any(|$e| $e.seq=$seq AND $e.key=$key AND $e.recipient=$sub AND $e.bindingRevision=$binding AND $e.deliveredAt=NONE AND <datetime>$e.expiresAt>time::now());
    IF $ok {UPDATE ONLY $ref SET entries=entries.map(|$e| IF $e.seq=$seq AND $e.key=$key AND $e.recipient=$sub AND $e.bindingRevision=$binding {
     object::extend($e,{deliveredAt:<string>time::now()}) } ELSE { $e }),rev=$rev RETURN NONE;};
    RETURN {ack:$ok}; COMMIT;`,{c:dailyReporterConfigRecord(tenantId),tenant:tenantId,ref:dailyJournalRef(tenantId),sub:item.reporterSub,binding:item.bindingRevision,seq:item.seq,key:item.idempotencyKey,rev:crypto.randomUUID()});
   if(rows.some(row=>row&&typeof row==='object'&&'ack' in row&&row.ack===true))delivered++;
  }
 }
 return {scheduled,delivered};
}
