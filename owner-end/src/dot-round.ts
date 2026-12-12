/** D64 phase one: the server-generated offer is not a work credential. Only accepting
 * the current offer with the dedicated OAuth subject creates the credential for that turn. */
import { RecordId, type Surreal } from 'surrealdb';
import { DOT_ROUTE_OPEN_SQL } from '../../src/dot-lane.ts';
import { CompanyError } from '../../src/core-errors.ts';

const deny = (): never => { throw new CompanyError('forbidden', '没有本轮已授权的任务'); };
export const DOT_PROVIDER = 'chatgpt-dot';
export const DOT_DEF = 'chatgpt-dot-backup-summary';
export const DOT_TASK = 'ops-origin-backup-summary';
export const DOT_TOOL = 'ops_origin_backup_summary';
type Row = Record<string, unknown>;
const obj = (x: unknown): Row => x && typeof x === 'object' ? x as Row : {};
const key = (x: unknown) => obj(x).id;
const uuid = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x);
export async function dotEnabled(db: Surreal): Promise<boolean> {
  const def = await db.select<Row>(new RecordId('employee_def', DOT_DEF));
  if (def?.enabled !== true || def.provider !== DOT_PROVIDER || def.max_instances !== 1) return false;
  const [[open]] = await db.query<[[boolean]]>(`RETURN [${DOT_ROUTE_OPEN_SQL}];`);
  return open === true;
}
export function dotOffer(t: Row, now: number) {
  const o = obj(t.dot_offer);
  if (t.state !== 'doing' || t.type !== DOT_TASK || key(t.project) !== 'surreal_ck' ||
    !uuid(o.nonce) || typeof t.current_employee !== 'string' || !t.current_employee ||
    typeof t.delivery_id !== 'string' || !t.delivery_id || !Number.isInteger(t.fence) ||
    o.employee !== t.current_employee || o.delivery !== t.delivery_id || o.fence !== t.fence ||
    typeof t.lease_expires_at !== 'number' || !(t.lease_expires_at > now) ||
    typeof o.expires_at !== 'number' || !(o.expires_at > now)) return undefined;
  return o.nonce;
}
export function acceptedHandle(t: Row, sub: string) {
  const a = obj(t.dot_accept);
  return a.employee === t.current_employee && a.delivery === t.delivery_id && a.fence === t.fence &&
    a.sub === sub && uuid(a.handle) ? a.handle : undefined;
}
export function checkRound(t: Row, sub: string, handle: unknown, now: number) {
  if (!dotOffer(t, now) || !uuid(handle) || acceptedHandle(t, sub) !== handle) deny();
}
export const LIVE = `state = 'doing' AND type = 'ops-origin-backup-summary' AND project = $project
 AND current_employee = $emp AND delivery_id = $delivery AND fence = $fence AND lease_expires_at > $now
 AND ${DOT_ROUTE_OPEN_SQL} AND $def.enabled = true AND $def.provider = 'chatgpt-dot' AND $def.max_instances = 1 AND $def.dot_seat = $task
 AND $employee.def = $def AND $employee.provider = 'chatgpt-dot' AND $employee.revoked != true AND $employee.retired != true
 AND dot_offer.employee = $emp AND dot_offer.delivery = $delivery AND dot_offer.fence = $fence
 AND dot_offer.expires_at > $now AND dot_offer.nonce = $nonce`;
export const ACCEPTED = `dot_accept.employee = $emp AND dot_accept.delivery = $delivery AND dot_accept.fence = $fence
 AND dot_accept.sub = $sub AND dot_accept.handle = $handle`;
export function varsFor(t: Row, taskId: string, sub: string, now: number) {
  const nonce = dotOffer(t, now);
  if (!nonce) deny();
  return { task: new RecordId('task', taskId), project: new RecordId('project','surreal_ck'),
    employee:new RecordId('employee',String(t.current_employee)),def:new RecordId('employee_def',DOT_DEF),
    emp: t.current_employee, delivery: t.delivery_id, fence:t.fence, sub, now, nonce };
}
export async function acceptOffer(db: Surreal, t: Row, taskId: string, sub: string, offer: unknown, now: number) {
  const v = varsFor(t, taskId, sub, now);
  if (!uuid(offer) || offer !== v.nonce) deny();
  const handle = crypto.randomUUID();
  const [rows] = await db.query<[Row[]]>(`UPDATE $task SET dot_accept = $accept WHERE ${LIVE}
    AND (dot_accept = NONE OR dot_accept.delivery != $delivery OR dot_accept.fence != $fence) RETURN AFTER;`,
    {...v, accept: {employee:v.emp,delivery:v.delivery,fence:v.fence,sub,handle}});
  // Idempotent replay must still satisfy the *current* route, seat and lease.
  const after = rows?.[0] ?? (await db.query<[Row[]]>(`SELECT * FROM $task WHERE ${LIVE};`, v))[0]?.[0];
  if (!after || dotOffer(after,now) !== offer) return deny();
  return acceptedHandle(after, sub) ?? deny();
}

/** Budget reservation, job authorization and queue insertion are one statement/transaction.
 * A losing CAS never creates an uncounted or unbound job. Concurrency conflicts are retriable. */
export async function queueDotJob(db:Surreal,t:Row,taskId:string,sub:string,handle:unknown,now:number,
  input:Row,limit:number,used:number,counts:Record<string,number>) {
  checkRound(t,sub,handle,now);
  if (!Number.isInteger(limit) || used >= limit) return deny();
  const requested = input.limit ?? 3;
  if (Object.keys(input).some(k=>k!=='limit') || !Number.isInteger(requested) || Number(requested)<1 || Number(requested)>10)
    throw new CompanyError('invalid','仅允许 limit 1..10');
  const v = varsFor(t,taskId,sub,now), jobId=crypto.randomUUID();
  const prev=t.mcp_ops_used;
  const content={command:DOT_TOOL,input:JSON.stringify({limit:requested,_dotRound:{delivery:v.delivery,fence:v.fence}}),actor_kind:'agent',actor:v.emp,task:v.task,
    state:'queued',created_at:new Date(now*1000)};
  const [written] = await db.query<[unknown]>(`IF array::len((UPDATE $task SET mcp_ops_used = $next,
    dot_accept.jobs = array::append(dot_accept.jobs ?? [], $jobId)
    WHERE ${LIVE} AND ${ACCEPTED} AND (mcp_outcome = NONE OR mcp_outcome.delivery != $delivery OR mcp_outcome.fence != $fence)
    AND ${prev == null ? 'mcp_ops_used = NONE':'mcp_ops_used = $prev'} RETURN VALUE id)) = 1
    { RETURN (CREATE $job CONTENT $content RETURN VALUE id); } ELSE { RETURN []; };`,
    {...v,handle,jobId,job:new RecordId('ops_job',jobId),content,prev,
      next:{delivery:v.delivery,counts:{...counts,[DOT_TOOL]:used+1}}});
  if (!Array.isArray(written) || written.length !== 1) return deny();
  return jobId;
}
