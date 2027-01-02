/** Fixed PST, not America/Los_Angeles. UTC epochs are used for all decisions; DST
 * and process/browser timezones cannot shorten a business window. */
import { RecordId, type Surreal } from 'surrealdb';
import { isoDateTimeOf } from './iso-time.ts';
import { sha256Hex } from './sha256.ts';

export const DAILY_DUE_EVENT = 'daily_report.due' as const;
export const DAILY_DUE_PROJECT = 'sck_company' as const;
const dayMs = 86_400_000, offsetMs = 8 * 3_600_000;
export type DailyMode = 'scheduled'|'manual';
export type DailyWindow = {date:string;windowStart:string;windowEnd:string;expiresAt:string};
export type DailyDue = DailyWindow & {mode:DailyMode;idempotencyKey:string;reporterSub:string;bindingRevision:number;status:'pending'|'delivered'|'archived';seq:number;archivedVersion?:number};
const iso=(ms:number)=>new Date(ms).toISOString();
export const dailyJournalRef=(tenant:string)=>new RecordId('company_meta','daily:events:'+sha256Hex(tenant));
/** For scheduled delivery, select the most recent closed window only. No replay
 * of older days after downtime. A manual request ends at its trusted issue time. */
export function dailyReportWindow(at:Date,minuteOfDay=0,mode:DailyMode='scheduled'):DailyWindow {
  const now=at.getTime();
  if(!Number.isFinite(now)||!Number.isInteger(minuteOfDay)||minuteOfDay<0||minuteOfDay>=1440)throw Error('invalid daily clock');
  const midnight=Math.floor((now-offsetMs)/dayMs)*dayMs+offsetMs;
  let cut=midnight+minuteOfDay*60_000;
  if(cut>now)cut-=dayMs;
  const end=mode==='manual'?now:cut;
  return {date:iso((mode==='manual'?now:end-dayMs)-offsetMs).slice(0,10),
    windowStart:iso(end-dayMs),windowEnd:iso(end),expiresAt:iso(mode==='manual'?midnight+dayMs:cut+dayMs)};
}
export async function dailyDbNow(db:Surreal):Promise<Date>{
  const [clock]=await db.query<[string]>('RETURN <string>time::now();');
  const at=new Date(isoDateTimeOf(clock));
  if(!Number.isFinite(at.getTime()))throw Error('daily clock unavailable');
  return at;
}
interface JournalItem {name:typeof DAILY_DUE_EVENT;key:string;seq:number;recipient:string;bindingRevision:number;expiresAt:string;deliveredAt?:string;archivedAt?:string;archivedVersion?:number;data:{mode:DailyMode;date:string;windowStart:string;windowEnd:string;idempotencyKey:string}}
export async function readCurrentDailyRequests(db:Surreal,tenant:string):Promise<DailyDue[]>{
  const [record,now]=await Promise.all([db.select<{kind:string;tenantId:string;entries:JournalItem[]}>(dailyJournalRef(tenant)),dailyDbNow(db)]);
  if(!record||record.kind!=='daily_event_log'||record.tenantId!==tenant||!Array.isArray(record.entries))return [];
  return record.entries.filter(e=>e.name===DAILY_DUE_EVENT&&e.key===e.data.idempotencyKey&&Date.parse(e.expiresAt)>now.getTime())
    .map(e=>({...e.data,expiresAt:e.expiresAt,reporterSub:e.recipient,bindingRevision:e.bindingRevision,seq:e.seq,status:e.archivedAt?'archived':e.deliveredAt?'delivered':'pending',...(e.archivedAt?{archivedVersion:e.archivedVersion}:{})}));
}
export async function readTenantDueWindow(db:Surreal,tenant:string,idempotencyKey:string):Promise<DailyDue|null>{
  return (await readCurrentDailyRequests(db,tenant)).find(e=>e.idempotencyKey===idempotencyKey)??null;
}
