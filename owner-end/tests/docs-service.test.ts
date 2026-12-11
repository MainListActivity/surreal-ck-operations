import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DocsError, InternalDocs } from '../src/knowledge/docs-service.ts';
import type { AuditEvent, DocsRepository, DocsTransaction, Draft, DraftMeta, Hit, Version } from '../src/knowledge/docs-service.ts';

interface S { heads: Map<string,{version:number;publishedDraft:string|null}>; drafts:Map<string,Draft>;
  receipts: Map<string,{digest:string;docId:string;draftId:string}>; events:AuditEvent[] }
const fresh=():S=>({heads:new Map(),drafts:new Map(),receipts:new Map(),events:[]});
class Fixture implements DocsRepository {
 state=fresh(); serial:Promise<void>=Promise.resolve(); rejectOutbox=false; transactionCount=0;
 async transaction<T>(fn:(tx:DocsTransaction)=>Promise<T>):Promise<T> {
   this.transactionCount++;
   const done=this.serial.then(async()=>{
     const s=structuredClone(this.state); const key=(actor:string,k:string)=>JSON.stringify([actor,k]);
     const tx:DocsTransaction={
       head:async id=>s.heads.get(id)??null, draft:async id=>s.drafts.get(id)??null,
       receipt:async(a,k)=>s.receipts.get(key(a,k))??null,
       createDraft:async d=>{assert(!s.drafts.has(d.draftId));s.drafts.set(d.draftId,{...d});},
       recordReceipt:async(a,k,digest,draftId,docId)=>{assert(!s.receipts.has(key(a,k)));s.receipts.set(key(a,k),{digest,draftId,docId});},
       publish:async(draftId,docId,v)=>{const d=s.drafts.get(draftId),h=s.heads.get(docId);
         if(!d||d.status!=='draft'||(h?.version??0)!==v)return false;
         d.status='published';s.heads.set(docId,{version:v+1,publishedDraft:draftId});return true;},
       retract:async(id,v)=>{const h=s.heads.get(id);if(!h?.publishedDraft||h.version!==v)return false;
         s.heads.set(id,{version:v+1,publishedDraft:null});return true;},
       appendOutbox:async e=>{if(this.rejectOutbox)throw new Error('synthetic store diagnostic sentinel');s.events.push({...e});},
     };
     const result=await fn(tx);this.state=s;return result;
   }); this.serial=done.then(()=>undefined,()=>undefined);return done;
 }
 async getPublished(docId:string):Promise<Version|null>{const h=this.state.heads.get(docId);
   if(!h?.publishedDraft)return null;const d=this.state.drafts.get(h.publishedDraft)!;
   return {docId,version:h.version,draftId:d.draftId,title:d.title,ledger:d.ledger,body:d.body};}
 async searchPublished(terms:readonly string[],n:number):Promise<Hit[]>{const hits:Hit[]=[];
   for(const id of this.state.heads.keys()){const d=await this.getPublished(id);
     if(d && terms.some(term=>(d.title+d.body).includes(term)))hits.push(d);}
   return hits.slice(0,n);}
 async getDraft(id:string){return this.state.drafts.get(id)??null;}
 async listDrafts(n:number):Promise<DraftMeta[]>{return [...this.state.drafts.values()].filter(x=>x.status==='draft').slice(0,n);}
}
const principal={subject:'synthetic-machine',registered:true,allowed:true};
const owner={subject:'synthetic-reviewer',isOwner:true};
const data=()=>({title:'示例决策',body:'普通测试说明',ledger:'decision',requestKey:randomUUID(),baseVersion:0});
const init=()=>{const db=new Fixture();return {db,svc:new InternalDocs(db,{enabled:()=>true,admit:async()=> 'allow'})}};
const err=(code:string)=>(e:unknown)=>e instanceof DocsError&&e.code===code&&e.message===code;
test('closed by default; registered subject must be explicitly allowed; machine cannot approve',async()=>{
 const {db,svc}=init();const payload=data();
 await assert.rejects(new InternalDocs(db).put(principal,payload),err('forbidden'));
 for(const p of [{...principal,allowed:false},{...principal,registered:false}]) {
  await assert.rejects(svc.put(p,payload),err('forbidden'));
  await assert.rejects(svc.get(p,{docId:randomUUID()}),err('forbidden'));
  await assert.rejects(svc.search(p,{query:'普通'}),err('forbidden'));
 }
 await assert.rejects(svc.listDrafts({subject:principal.subject,isOwner:false},{}),err('forbidden'));
 await assert.rejects(svc.publish({subject:principal.subject,isOwner:false},{}),err('forbidden'));
 assert.equal(db.transactionCount,0);
});
test('drafts are invisible to machine search/get until approved; metadata does not expose body; retract hides old version',async()=>{
 const {db,svc}=init(),a=data(),d=await svc.put(principal,a);
 assert.deepEqual(await svc.search(principal,{query:'普通'}),{hits:[]});
 await assert.rejects(svc.get(principal,{docId:d.docId}),err('not_found'));
 const md=await svc.listDrafts(owner,{});assert(!JSON.stringify(md).includes(a.body));
 assert.equal((await svc.listDrafts(owner,{draftId:d.draftId})).draft?.body,a.body);
 await svc.publish(owner,{draftId:d.draftId,baseVersion:0});
 await svc.publish(owner,{draftId:d.draftId,baseVersion:0});
 assert.equal((await svc.get(principal,{docId:d.docId})).body,a.body);
 const h=await svc.search(principal,{query:'普通'});assert.equal(h.hits.length,1);
 assert.deepEqual(Object.keys(h.hits[0]!).sort(),['docId','ledger','title','version']);
 await svc.retract(owner,{docId:d.docId,version:1});await svc.retract(owner,{docId:d.docId,version:1});
 await assert.rejects(svc.get(principal,{docId:d.docId}),err('not_found'));
 assert.deepEqual(await svc.search(principal,{query:'普通'}),{hits:[]});
 await assert.rejects(svc.publish(owner,{draftId:d.draftId,baseVersion:0}),err('conflict'));
 assert.deepEqual(db.state.events.map(x=>x.op),['put','publish','retract']);
 assert(!JSON.stringify(db.state.events).includes(a.body));
});
test('repository idempotency must be actor scoped; CAS prevents stale competing publication',async()=>{
 const {svc,db}=init(), p=data(),[a,b]=await Promise.all([svc.put(principal,p),svc.put(principal,p)]);assert.deepEqual(a,b);
 await assert.rejects(svc.put(principal,{...p,title:'另一个标题'}),err('conflict'));
 const other=await svc.put({...principal,subject:'other-synthetic'},p);assert.notEqual(other.draftId,a.draftId);
 await svc.publish(owner,{draftId:a.draftId,baseVersion:0});
 const x=await svc.put(principal,{...data(),docId:a.docId,baseVersion:1,title:'改一'});
 const y=await svc.put(principal,{...data(),docId:a.docId,baseVersion:1,title:'改二'});
 const results=await Promise.allSettled([svc.publish(owner,{draftId:x.draftId,baseVersion:1}),svc.publish(owner,{draftId:y.draftId,baseVersion:1})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(db.state.events.filter(e=>e.op==='publish'&&e.version===2).length,1);
 await assert.rejects(svc.retract(owner,{docId:a.docId,version:1}),err('conflict'));
});
test('deny before admission storage or outbox: malformed fields, obvious credentials, customer/operator content; normalized checks',async()=>{
 const {svc,db}=init();
 for (const body of ['密码：仅用于合成测试','ＡＰＩ＿ＫＥＹ＝synthetic','customer account: fixture','客户资料：合成样例','测试住址：虚构地区','高敏运维说明','Bearer synthetic-value','[link](https://example.invalid/a?code=demo)']) {
   await assert.rejects(svc.put(principal,{...data(),body}),err('content_denied'));
 }
 await assert.rejects(svc.put(principal,{...data(),status:'published'}),err('invalid'));
 await assert.rejects(svc.put(principal,{...data(),ledger:'ops'}),err('invalid'));
 await assert.rejects(svc.put(principal,{...data(),body:'x'.repeat(65537)}),err('invalid'));
 await assert.rejects(svc.search(principal,{query:'abc',limit:6}),err('invalid'));
 assert.equal(db.transactionCount,0);
});
test('server-side admission missing, rejected or broken is closed and diagnostics never escape',async()=>{
 const db=new Fixture();
 await assert.rejects(new InternalDocs(db,{enabled:()=>true}).put(principal,data()),err('unavailable'));
 await assert.rejects(new InternalDocs(db,{enabled:()=>true,admit:async()=> 'deny'}).put(principal,data()),err('content_denied'));
 await assert.rejects(new InternalDocs(db,{enabled:()=>true,admit:async()=>{throw new Error('synthetic private diagnostic')}}).put(principal,data()),err('unavailable'));
 assert.equal(db.transactionCount,0);
});
test('outbox failure rolls back draft and receipt; public error is fixed category',async()=>{
 const {db,svc}=init();db.rejectOutbox=true;const p=data();await assert.rejects(svc.put(principal,p),err('unavailable'));
 assert.equal(db.state.drafts.size,0);assert.equal(db.state.receipts.size,0);assert.equal(db.state.events.length,0);
 db.rejectOutbox=false;await svc.put(principal,p);assert.equal(db.state.drafts.size,1);
});
