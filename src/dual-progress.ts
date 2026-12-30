/** Runtime observations deliberately live outside the versioned dual task journal.
 * The activity row retains bounded natural milestones across lease generations.
 * Never expose the session or lease identifiers of these records to coordination readers.
 */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { dualDisplayText } from './dual-display-text.ts';
import { isoDateTimeOf } from './iso-time.ts';

export const DUAL_LEASE_SECONDS = 7200;
export const DUAL_PROGRESS_LIMIT = 20;
export const dualActivityRef = (taskId: string) => new RecordId('company_meta', 'dual:activity:' + taskId);
export interface ProgressTask {
  taskId: string; state: string; version: number; stateEnteredAt?: unknown;
  lease?: {id: string; sub: string; sid?: string; expiresAt: number};
}
interface ProgressNote {
  at: string; progressNote: string; executorSub: string; leaseId: string; version: number;
}
interface Activity {
  kind: 'dual_activity'; taskId: string; leaseId: string; executorSub: string;
  lastHeartbeatAt: string; progressNote?: string; recentProgress?: ProgressNote[];
}
export interface DualProgressFacts {
  queuedSeconds?: number; claimedSeconds?: number; leaseExpiresAt?: number;
  lastHeartbeatAt?: string; progressNote?: string; leaseActive?: boolean;
  recentProgress?: Array<{at:string;progressNote:string;executorSub:string;version:number;currentLease:boolean}>;
}
const queuedActions=['dispatch','supplement','rework','next','lease_expired','lease_revoked'];

export async function progressFactsOf(db: Surreal, tasks: readonly ProgressTask[]): Promise<Map<string,DualProgressFacts>> {
  const result = new Map<string,DualProgressFacts>();
  if (!tasks.length) return result;
  // One bounded batch for a page. Old task rows have no stateEnteredAt; use their
  // exact transition event, not updatedAt (which may have advanced with boss replies).
  const missing = tasks.filter(t=>['queued','claimed'].includes(t.state)&&!isoDateTimeOf(t.stateEnteredAt));
  const entries = tasks.map(t=>dualActivityRef(t.taskId));
  const rows = await db.query<unknown[]>(`RETURN time::unix(time::now());
    SELECT kind,taskId,leaseId,executorSub,lastHeartbeatAt,progressNote,recentProgress FROM $activity WHERE kind='dual_activity';
    ${missing.map((_,i)=>`SELECT at FROM $audit${i} WHERE kind='dual_event' AND action IN $actions${i} ORDER BY version DESC LIMIT 1;`).join('\n')}
  `, {activity:entries, ...Object.fromEntries(missing.flatMap((t,i)=>[
    ['audit'+i,new RecordIdRange('audit',new BoundIncluded('dual:'+t.taskId+':'),new BoundExcluded('dual:'+t.taskId+';'))],
    ['actions'+i,t.state==='queued'?queuedActions:['claim']]
  ]))});
  const now=Number(rows[0]);
  const activities=new Map(((rows[1]??[]) as Activity[]).map(row=>[row.taskId,row]));
  const fallback=new Map(missing.map((t,i)=>[t.taskId,((rows[i+2]??[]) as {at?:unknown}[])[0]?.at]));
  for(const t of tasks){
    const facts:DualProgressFacts={};
    const entered=isoDateTimeOf(t.stateEnteredAt)||isoDateTimeOf(fallback.get(t.taskId));
    if(entered && Number.isFinite(now)){
      const seconds=Math.max(0,Math.floor(now-Date.parse(entered)/1000));
      if(t.state==='queued')facts.queuedSeconds=seconds;
      if(t.state==='claimed')facts.claimedSeconds=seconds;
    }
    const lease=t.state==='claimed'?t.lease:undefined;
    if(lease && Number.isFinite(lease.expiresAt)){
      facts.leaseExpiresAt=lease.expiresAt;
      facts.leaseActive=lease.expiresAt>now;
    }
    const activity=activities.get(t.taskId);
    if(activity){
      if(lease && activity.leaseId===lease.id && activity.executorSub===lease.sub){
        const heartbeat=isoDateTimeOf(activity.lastHeartbeatAt);
        if(heartbeat)facts.lastHeartbeatAt=heartbeat;
        if(typeof activity.progressNote==='string')facts.progressNote=dualDisplayText(activity.progressNote);
      }
      if(Array.isArray(activity.recentProgress)){
        facts.recentProgress=activity.recentProgress.slice(-DUAL_PROGRESS_LIMIT).flatMap(p=>{
          const at=isoDateTimeOf(p.at);
          return at&&typeof p.progressNote==='string'&&typeof p.executorSub==='string'&&Number.isSafeInteger(p.version)
            ? [{at,progressNote:dualDisplayText(p.progressNote),executorSub:p.executorSub,version:p.version,
                currentLease:!!lease&&lease.id===p.leaseId&&lease.sub===p.executorSub}]:[];
        });
      }
    }
    result.set(t.taskId,facts);
  }
  return result;
}
export async function progressFacts(db:Surreal,t:ProgressTask):Promise<DualProgressFacts>{
  return (await progressFactsOf(db,[t])).get(t.taskId)??{};
}
