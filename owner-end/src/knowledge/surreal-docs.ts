import { createHash } from 'node:crypto';
import { ValidationError, type Surreal, type SurrealTransaction } from 'surrealdb';
import { DocsError, DocsRequestKeyCollision, type AuditEvent, type DocsRepository, type DocsTransaction, type Draft, type DraftMeta, type Hit, type Version, type Ledger } from './docs-service.ts';

type Queryable = Pick<Surreal, 'query'> | Pick<SurrealTransaction, 'query'>;
type Row = Record<string, unknown>;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const bad = (): never => { throw new DocsError('unavailable'); };
const conflict = (): never => { throw new DocsError('conflict'); };
const str = (x:unknown):string => typeof x==='string' ? x : bad();
const id = (x:unknown):string => typeof x==='string' && UUID.test(x) ? x : bad();
const integer = (x:unknown):number => Number.isSafeInteger(x) && (x as number)>=0 ? x as number : bad();
const ledger = (x:unknown):Ledger => x==='decision'||x==='dispatch' ? x : bad();
// Never expose SDK diagnostics, query arguments, body text, or transport response.
const hide = (e:unknown):never => { throw e instanceof DocsError ? e : new DocsError('unavailable'); };
// The pinned fork masks values for RECORD sessions and returns a ValidationError.
// Match the exact fixed index failure, not arbitrary validation/unique/transport errors.
function isRequestIndexCollision(e:unknown):boolean {
  return e instanceof ValidationError &&
    e.message === 'Database index `docs_request` already contains a conflicting value in another record';
}
const result = async(db:Queryable, sql:string, vars:Record<string,unknown>={}) => {
  const items = await db.query<[unknown]>(sql,vars);
  if(items.length!==1 || !Array.isArray(items[0])) return bad();
  return (items[0] as unknown[]).map(x=>x && typeof x==='object' && !Array.isArray(x) ? x as Row : bad());
};
const one = (rows:Row[]):Row|null => rows.length===0 ? null : rows.length===1 ? rows[0] : bad();
const expectOne = (rows:Row[]):Row => one(rows) ?? conflict();
const published = (r:Row):Hit => ({docId:id(r.docId),version:integer(r.version),title:str(r.title),ledger:ledger(r.ledger)});
const draftMeta = (r:Row):DraftMeta => ({draftId:id(r.draftId),docId:id(r.docId),baseVersion:integer(r.baseVersion),title:str(r.title),ledger:ledger(r.ledger)});
const toDraft = (r:Row):Draft => ({...draftMeta(r),body:str(r.body),createdBy:str(r.createdBy),status:
  r.state==='pending'?'draft':r.state==='published'?'published':r.state==='retracted'||r.state==='superseded'?'obsolete':bad()});
const DRAFT_META = `record::id(draft) AS draftId, record::id(doc) AS docId, draft.base_revision AS baseVersion, draft.title AS title, doc.ledger AS ledger`;
const DRAFT = DRAFT_META+', draft.body AS body, draft.author_ref AS createdBy, state';
const LIVE = "doc.state = 'published' AND version != NONE AND version = doc.head AND version.doc = doc";
const HIT = 'record::id(doc) AS docId, doc.revision AS version, title, doc.ledger AS ledger';

export function indexTerms(input:string):string {
  const words=new Set<string>();
  for(const run of input.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu)??[]) {
    if(/^[a-z0-9]+$/.test(run)) words.add(run);
    else { const points=[...run]; for(let i=1;i<points.length;i++) words.add(points[i-1]+points[i]); }
  }
  return [...words].join(' ');
}

class Tx implements DocsTransaction {
  private pending:Draft|null=null;
  attemptedRequestInsert=false;
  constructor(private db:Queryable) {}
  async head(docId:string) {
    const r=one(await result(this.db,'SELECT revision, IF head != NONE THEN record::id(head) ELSE NONE END AS active FROM type::record("docs_document",$doc);',{doc:id(docId)}));
    return r && {version:integer(r.revision),publishedDraft:r.active==null?null:id(r.active)};
  }
  async receipt(actor:string,requestKey:string) {
    const r=one(await result(this.db,'SELECT request_digest, record::id(id) AS draftId, record::id(doc) AS docId FROM docs_version WHERE author_ref=$actor AND request_key=$key LIMIT 2;',{actor,key:id(requestKey)}));
    return r && {digest:str(r.request_digest),draftId:id(r.draftId),docId:id(r.docId)};
  }
  async draft(draftId:string) {
    const r=one(await result(this.db,`SELECT ${DRAFT} FROM type::record("docs_review",$draft) WHERE doc = draft.doc;`,{draft:id(draftId)}));
    return r && toDraft(r);
  }
  async createDraft(d:Draft) { if(this.pending) bad(); this.pending=d; }
  async recordReceipt(actor:string,requestKey:string,digest:string,draftId:string,docId:string) {
    const d=this.pending;
    if(!d || d.docId!==docId || d.draftId!==draftId || d.createdBy!==actor || !/^[a-f0-9]{64}$/.test(digest)) return bad();
    this.pending=null;
    const v={doc:id(docId),draft:id(draftId),actor,key:id(requestKey),digest,base:d.baseVersion,ledger:d.ledger,title:d.title,body:d.body};
    const h=one(await result(this.db,'SELECT revision,ledger FROM type::record("docs_document",$doc);',v));
    if(!h) {
      if(d.baseVersion!==0) conflict();
      expectOne(await result(this.db,"CREATE type::record('docs_document',$doc) SET ledger=$ledger,revision=0,state='unpublished' RETURN id;",v));
    } else if(h.revision!==d.baseVersion || h.ledger!==d.ledger) conflict();
    this.attemptedRequestInsert=true;
    expectOne(await result(this.db,"CREATE type::record('docs_version',$draft) SET doc=type::record('docs_document',$doc),author_ref=$actor,request_key=$key,request_digest=$digest,base_revision=$base,title=$title,body=$body,created_at=time::now() RETURN id;",v));
    expectOne(await result(this.db,"CREATE type::record('docs_review',$draft) SET draft=type::record('docs_version',$draft),doc=type::record('docs_document',$doc),state='pending',revision=$base RETURN id;",v));
  }
  async publish(draftId:string,docId:string,base:number) {
    const d=await this.draft(draftId);
    if(!d || d.docId!==docId || d.status!=='draft' || d.baseVersion!==base) return false;
    const v={draft:id(draftId),doc:id(docId),base,next:integer(base+1),terms:indexTerms(d.title+' '+d.body),title:d.title};
    const h=one(await result(this.db,"UPDATE type::record('docs_document',$doc) SET revision=$next,head=type::record('docs_version',$draft),state='published' WHERE revision=$base RETURN id;",v));
    if(!h) return false;
    expectOne(await result(this.db,"UPDATE type::record('docs_review',$draft) SET state='published',revision=$next WHERE state='pending' AND doc=type::record('docs_document',$doc) AND draft=type::record('docs_version',$draft) RETURN id;",v));
    // Expire competing proposals at this base and the former publication. Never change archived content.
    await result(this.db,"UPDATE docs_review SET state='superseded' WHERE doc=type::record('docs_document',$doc) AND id!=type::record('docs_review',$draft) AND state IN ['pending','published'] RETURN NONE;",v);
    expectOne(await result(this.db,"UPSERT type::record('docs_published',$doc) SET doc=type::record('docs_document',$doc),version=type::record('docs_version',$draft),search_terms=$terms,title=$title RETURN id;",v));
    return true;
  }
  async retract(docId:string,base:number) {
    const v={doc:id(docId),base,next:integer(base+1)};
    const h=await this.head(docId); if(h?.version!==base||!h.publishedDraft) return false;
    const q={...v,draft:h.publishedDraft};
    if(!one(await result(this.db,"UPDATE type::record('docs_document',$doc) SET revision=$next,head=NONE,state='retracted' WHERE revision=$base AND head=type::record('docs_version',$draft) RETURN id;",q))) return false;
    expectOne(await result(this.db,"DELETE type::record('docs_published',$doc) WHERE version=type::record('docs_version',$draft) RETURN BEFORE;",q));
    expectOne(await result(this.db,"UPDATE type::record('docs_review',$draft) SET state='retracted' WHERE state='published' RETURN id;",q));
    await result(this.db,"UPDATE docs_review SET state='superseded' WHERE doc=type::record('docs_document',$doc) AND state='pending' RETURN NONE;",q);
    return true;
  }
  async appendOutbox(e:AuditEvent) {
    const draft=e.draftId?id(e.draftId):null;
    const key=createHash('sha256').update(JSON.stringify([e.op,id(e.docId),integer(e.version),draft])).digest('hex');
    expectOne(await result(this.db,`CREATE type::record('docs_outbox',$key) SET op=$op,actor_ref=$actor,doc=type::record('docs_document',$doc),${draft?"draft=type::record('docs_version',$draft),":""}revision=$revision,created_at=time::now() RETURN id;`,
      {key,op:e.op,actor:e.actor,doc:e.docId,revision:e.version,...(draft?{draft}:{})}));
  }
  complete() { if(this.pending) bad(); }
}

export class SurrealDocsRepository implements DocsRepository {
  // The opener is injected by the gateway; it may only produce a fresh, bounded, dedicated RECORD session.
  constructor(private open:()=>Promise<Surreal>) {}
  private async using<T>(run:(db:Surreal)=>Promise<T>):Promise<T> {
    let db:Surreal|undefined;
    try { db=await this.open(); return await run(db); }
    catch(e) { return hide(e); }
    finally { await db?.close().catch(()=>{}); }
  }
  async transaction<T>(run:(tx:DocsTransaction)=>Promise<T>):Promise<T> {
    return this.using(async(db)=>{
      const scope=await db.beginTransaction(); const tx=new Tx(scope);
      try { const v=await run(tx); tx.complete(); await scope.commit(); return v; }
      catch(e) {
        await scope.cancel().catch(()=>{});
        if (tx.attemptedRequestInsert && isRequestIndexCollision(e)) throw new DocsRequestKeyCollision();
        throw e;
      }
    });
  }
  async searchPublished(terms:readonly string[],limit:number) {
    if(!terms.length||terms.length>64||new Set(terms).size!==terms.length||terms.some(t=>!/^(?:[\p{Script=Han}]{2}|[a-z0-9]{1,256})$/u.test(t))||!Number.isInteger(limit)||limit<1||limit>5) return bad();
    const refs=terms.map((_,i)=>i);
    // Match references are generated integer literals. Search values are exclusively bindings.
    const where=refs.map(i=>`search_terms @${i}@ $t${i}`).join(' OR ');
    const hits=refs.map(i=>`(IF $t${i} IN string::split(search_terms,' ') THEN 1 ELSE 0 END)`).join('+');
    const scores=refs.map(i=>`(search::score(${i}) ?? 0)`).join('+');
    return this.using(async db=>(await result(db,`SELECT ${HIT},${hits} AS matches,${scores} AS relevance FROM docs_published WHERE (${where}) AND ${LIVE} ORDER BY matches DESC,relevance DESC,docId ASC LIMIT $limit;`,
      Object.fromEntries([['limit',limit],...terms.map((t,i)=>['t'+i,t])]))).map(published));
  }
  async getPublished(docId:string):Promise<Version|null> {
    return this.using(async db=>{ const r=one(await result(db,`SELECT ${HIT},record::id(version) AS draftId,version.body AS body FROM type::record('docs_published',$doc) WHERE ${LIVE};`,{doc:id(docId)}));return r && {...published(r),draftId:id(r.draftId),body:str(r.body)};});
  }
  async getDraft(draftId:string) { return this.using(db=>new Tx(db).draft(draftId)); }
  async listDrafts(limit:number) {
    if(!Number.isInteger(limit)||limit<1||limit>30) return bad();
    return this.using(async db=>(await result(db,`SELECT ${DRAFT_META} FROM docs_review WHERE state='pending' AND draft.doc=doc AND draft.base_revision=doc.revision ORDER BY draftId LIMIT $limit;`,{limit})).map(draftMeta));
  }
  async pending(limit=50) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>100) return bad();
    return this.using(async db=>(await result(db,"SELECT record::id(id) AS eventId,op,actor_ref AS actor,record::id(doc) AS docId,IF draft!=NONE THEN record::id(draft) ELSE NONE END AS draftId,revision AS version,created_at FROM docs_outbox WHERE !record::exists(type::record('docs_outbox_ack',record::id(id))) ORDER BY created_at,eventId LIMIT $limit;",{limit})).map(r=>{
      if(typeof r.eventId!=='string'||!/^[a-f0-9]{64}$/.test(r.eventId)||(r.op!=='put'&&r.op!=='publish'&&r.op!=='retract')) return bad();
      return {eventId:r.eventId,op:r.op as AuditEvent['op'],actor:str(r.actor),docId:id(r.docId),version:integer(r.version),...(r.draftId==null?{}:{draftId:id(r.draftId)})};
    }));
  }
  async acknowledge(eventId:string) {
    if(!/^[a-f0-9]{64}$/.test(eventId)) return bad();
    await this.using(async db=>{
      const tx=await db.beginTransaction();
      try {
        if(!one(await result(tx,"SELECT id FROM type::record('docs_outbox',$key);",{key:eventId}))) return bad();
        if(!one(await result(tx,"SELECT id FROM type::record('docs_outbox_ack',$key);",{key:eventId})))
          expectOne(await result(tx,"CREATE type::record('docs_outbox_ack',$key) SET event=type::record('docs_outbox',$key),delivered_at=time::now() RETURN id;",{key:eventId}));
        await tx.commit();
      } catch(e) { await tx.cancel().catch(()=>{}); throw e; }
    });
  }
}
