/** Admission is per logical execution slot, not the OAuth subject, team, project or runner.
 * Do not mutate the principal / event authority or release a lease when admission changes. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { sha256Hex } from './sha256.ts';

export const drainReasons=['manual','quota_low','maintenance'] as const;
export type DrainReason=typeof drainReasons[number];
type Fields={draining:boolean;drainReason:DrainReason|null;drainUpdatedAt:string|null;drainUpdatedBy:string|null};
const initial:Fields={draining:false,drainReason:null,drainUpdatedAt:null,drainUpdatedBy:null};
export const drainRef=(tenant:string,sessionId:string)=>new RecordId('company_meta','dual:drain:'+sha256Hex(JSON.stringify([tenant,sessionId])));
export const drainDenied=():never=>{throw new CompanyError('executor_draining','executor_draining：执行会话已停接新单');};
export async function drainStates(db:Surreal,tenant:string,ids:string[]):Promise<Map<string,Fields>>{
  const map=new Map(ids.map(id=>[id,initial]));
  if(!map.size)return map;
  const [rows]=await db.query<[{kind:string;tenantId:string;sessionId:string;draining:boolean;drainReason?:DrainReason;drainUpdatedAt?:string;drainUpdatedBy?:string}[]]>(
    'SELECT kind,tenantId,sessionId,draining,drainReason,drainUpdatedAt,drainUpdatedBy FROM $refs;',
    {refs:[...map.keys()].map(id=>drainRef(tenant,id))});
  for(const r of rows){
    if(!r||r.kind!=='dual_session_drain'||r.tenantId!==tenant||!map.has(r.sessionId)||typeof r.draining!=='boolean'||
      (r.drainReason!=null&&!drainReasons.includes(r.drainReason))||
      (r.drainUpdatedBy!=null&&(typeof r.drainUpdatedBy!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,254}$/.test(r.drainUpdatedBy)))||
      (r.drainUpdatedAt!=null&&(typeof r.drainUpdatedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(r.drainUpdatedAt))))throw new CompanyError('unavailable','会话接单状态不可用');
    map.set(r.sessionId,{draining:r.draining,drainReason:r.drainReason??null,drainUpdatedAt:r.drainUpdatedAt??null,drainUpdatedBy:r.drainUpdatedBy??null});
  }
  return map;
}
// Per-slot *write* fence: snapshot isolation alone cannot serialize owner drain with a
// dispatch/first claim. On rollback no new audit, event, task version or wake is emitted.
export const admissionSql=`
  FOR $slot IN $admission_slots {
    LET $ds=SELECT kind,tenantId,sessionId,draining FROM ONLY $slot.ref;
    IF $ds!=NONE AND ($ds.kind!='dual_session_drain' OR $ds.tenantId!=$tenant OR $ds.sessionId!=$slot.sid OR $ds.draining!=false) {THROW 'dual executor draining'};
    UPSERT ONLY $slot.ref SET kind='dual_session_drain',tenantId=$tenant,sessionId=$slot.sid,draining=false,admissionEpoch=(admissionEpoch ?? 0)+1 RETURN NONE;
  };`;
