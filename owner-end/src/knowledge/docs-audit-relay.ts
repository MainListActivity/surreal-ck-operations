import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from '../../../src/core-errors.ts';
import type { AuditEntry } from '../../../src/command-guard.ts';
import type { AuditEvent } from './docs-service.ts';

export interface DocsAuditOutbox {
  pending(limit?: number): Promise<(AuditEvent & {eventId:string})[]>;
  acknowledge(eventId:string): Promise<void>;
}
const empty = 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const request = new RegExp('^(mcp\\.docs_(?:get|search|put)|docs\\.(?:list_drafts|publish|retract|unknown)):('+uuid+')$');
const event = new RegExp('^'+uuid+'$');
const roles = new Set(['owner','agent','runner','automation']);
const denied = () => new CompanyError('unavailable','文档审计不可用');
type Projection = {actor_kind:string;actor:string;command:string;args_digest:string;outcome:string;summary:string;reason?:string};
const safeActor=(v:string)=>/^(?:mcp:)?[a-zA-Z0-9_.:-]{1,128}$/.test(v)?v:'unmapped';

/** Independent CREATE + exact readback. A lost ACK after commit is safely recovered; a generic
 * database error, empty result, or different row at the same ID is not a successful receipt. */
async function persist(db:Surreal, key:string, projection:Projection): Promise<void>{
  const rid=new RecordId('ops_audit',key);
  try {
    await db.query('CREATE $rid CONTENT $ev RETURN NONE;', {rid,ev:projection});
  } catch { /* Could be duplicate or lost acknowledgement. Only an exact row is proof. */ }
  try {
    const [rows]=await db.query<[Projection[]]>(
      'SELECT actor_kind, actor, command, args_digest, outcome, summary, reason FROM $rid;',
      {rid});
    const stored=rows?.length===1?rows[0]:undefined;
    if(!stored || Object.entries(projection).some(([k,v])=>stored[k as keyof Projection]!==v)
       || (stored.reason??undefined)!==projection.reason) throw denied();
  }catch { throw denied(); }
}
/** A second whitelist at the sink: never forward args, result, error text or caller-supplied IDs. */
export async function persistDocsAttemptOrOutcome(db:Surreal,row:AuditEntry):Promise<void>{
  const m=typeof row.summary==='string' && request.exec(row.summary);
  if(!m||!roles.has(row.actorKind)||!['ok','denied','error'].includes(row.outcome)
      ||(row.command!=='docs.intent'&&row.command!==m[1])
      ||(row.reason!==undefined&&!['forbidden','unauthorized','invalid','not_found','conflict','unavailable'].includes(row.reason))) throw denied();
  const phase=row.command==='docs.intent'?'attempt':'finish';
  await persist(db,'docs-'+phase+'-'+m[2],{actor_kind:row.actorKind,actor:safeActor(row.actor),command:row.command,
    args_digest:empty,outcome:row.outcome,summary:m[0],...(row.reason?{reason:row.reason}:{})});
}
/** The docs database outbox is in the mutation transaction. Never mark delivered until the
 * append-only company ledger contains the identical committed-event projection. */
export async function relayDocsAuditBatch(db:Surreal,source:DocsAuditOutbox,limit=20):Promise<number>{
 try{
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw denied();
  const rows=await source.pending(limit);
  if(!Array.isArray(rows)||rows.length>limit)throw denied();
  for(const e of rows){
    if(!e||typeof e.eventId!=='string'||!/^[a-f0-9]{64}$/.test(e.eventId)
      ||!['put','publish','retract'].includes(e.op)||typeof e.docId!=='string'||!event.test(e.docId)
      ||typeof e.actor!=='string'||!Number.isSafeInteger(e.version)||e.version<0||
      (e.op==='retract'?e.draftId!==undefined:typeof e.draftId!=='string'||!event.test(e.draftId)))throw denied();
    const summary=e.op+':'+e.docId+':'+e.version+(e.draftId?':'+e.draftId:'');
    await persist(db,'docs-commit-'+e.eventId,{
      actor_kind:e.op==='put'?'agent':'owner',actor:safeActor(e.actor),
      command:'docs.committed.'+e.op,args_digest:empty,outcome:'ok',summary});
    await source.acknowledge(e.eventId);
  }
  return rows.length;
 }catch {throw denied();}
}
