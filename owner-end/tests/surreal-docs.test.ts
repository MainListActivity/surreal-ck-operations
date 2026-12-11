import { describe, expect, test } from 'bun:test';
import { ValidationError, type Surreal } from 'surrealdb';
import { InternalDocs } from '../src/knowledge/docs-service.ts';
import { indexTerms, SurrealDocsRepository } from '../src/knowledge/surreal-docs.ts';
const d='11111111-1111-4111-8111-111111111111',v='22222222-2222-4222-8222-222222222222',k='33333333-3333-4333-8333-333333333333';
function rig(answer:(q:string,args:Record<string,unknown>)=>unknown[],failed=false){
 const log:string[]=[],binds:Record<string,unknown>[]=[];
 const query=async(q:string,args:Record<string,unknown>)=>{log.push(q);binds.push(args);return [answer(q,args)];};
 const close=async()=>{log.push('CLOSE');};
 const scope={query,async commit(){log.push('COMMIT');if(failed) throw Error('synthetic raw provider response')},async cancel(){log.push('CANCEL')}};
 const db={query,close,async beginTransaction(){log.push('BEGIN');return scope;}};
 return {log,binds,repo:new SurrealDocsRepository(async()=>db as unknown as Surreal)};
}
describe('dedicated document repository',()=>{
 test('public projection uses bound windows, any-match references, match count then BM25 then stable ID; handle closes',async()=>{
  const r=rig(()=>[{docId:d,version:1,title:'合成',ledger:'decision',unexpected:'not returned'}]);
  expect(indexTerms('ＡBC 冬至复盘 冬至')).toBe('abc 冬至 至复 复盘');
  const a=await r.repo.searchPublished(['冬至','abc'],5);expect(a).toEqual([{docId:d,version:1,title:'合成',ledger:'decision'}]);
  expect(r.log[0]).not.toContain('冬至');expect(r.log[0]).toContain('@0@ $t0 OR search_terms @1@ $t1');
  expect(r.log[0]).toContain('matches DESC,relevance DESC,docId ASC');
  expect(r.log[0]).toContain('version = doc.head');expect(r.binds[0]).toEqual({limit:5,t0:'冬至',t1:'abc'});expect(r.log.at(-1)).toBe('CLOSE');
 });
 test('invalid window or limit is rejected without opening a session',async()=>{
  const r=rig(()=>[]);for(const [terms,n] of [[['中文','中文'],5],[[''],5],[['中文'],6],[['not valid'],2]] as const)
   await expect(r.repo.searchPublished(terms,n)).rejects.toThrow('unavailable');
  expect(r.log).toEqual([]);
 });
 test('draft, receipt (one immutable row), review and allowlisted outbox issued on a single transaction',async()=>{
  const r=rig(q=>q.startsWith('SELECT')?[]:[{id:'synthetic'}]);const title='春日计划',body='合成正文';
  await r.repo.transaction(async tx=>{
    await tx.createDraft({draftId:v,docId:d,createdBy:'actor',baseVersion:0,title,body,status:'draft',ledger:'dispatch'});
    await tx.recordReceipt('actor',k,'f'.repeat(64),v,d);
    await tx.appendOutbox({op:'put',actor:'actor',docId:d,draftId:v,version:0});
  });
  expect(r.log[0]).toBe('BEGIN'); expect(r.log.slice(-2)).toEqual(['COMMIT','CLOSE']);
  const i=r.log.findIndex(q=>q.includes("CREATE type::record('docs_outbox'"));expect(r.binds[i-1]).toEqual({key:expect.stringMatching(/^[a-f0-9]{64}$/),op:'put',actor:'actor',doc:d,revision:0,draft:v});
  expect(r.log.join('')).not.toContain(body);
 });
 test('only the exact request index opens a fresh receipt read; no receipt is not success',async()=>{
  for(const [index,requeries] of [['docs_request',1],['docs_unique_review',0]] as const) {
    let receipts=0;
    const r=rig(q=>{
      if(q.includes('SELECT request_digest')) { receipts++; return []; }
      if(q.startsWith('SELECT')) return [];
      if(q.includes("CREATE type::record('docs_version'")) {
        throw new ValidationError({kind:'Validation',code:0,message:
          `Database index \`${index}\` already contains a conflicting value in another record`});
      }
      return [{id:'synthetic'}];
    });
    const docs=new InternalDocs(r.repo,{enabled:()=>true,admit:async()=>'allow'});
    await expect(docs.put({subject:'actor',registered:true,allowed:true},
      {baseVersion:0,ledger:'decision',title:'合成决策',body:'合成正文',requestKey:k})).rejects.toMatchObject({code:'unavailable'});
    expect(receipts).toBe(1+requeries);
    expect(r.log.some(q=>q.includes('docs_outbox'))).toBe(false);
    expect(r.log.filter(q=>q.includes("CREATE type::record('docs_version'"))).toHaveLength(1);
    expect(r.log.filter(q=>q==='CANCEL')).toHaveLength(1+requeries);
  }
 });
 test('outbox insert failure cancels and does not echo diagnostic material',async()=>{
  const r=rig(q=>{if(q.includes('docs_outbox'))throw Error('synthetic transport material'); return []});
  await expect(r.repo.transaction(tx=>tx.appendOutbox({op:'put',actor:'actor',docId:d,draftId:v,version:0}))).rejects.toThrow('unavailable');
  expect(r.log.slice(-2)).toEqual(['CANCEL','CLOSE']);expect(r.log).not.toContain('COMMIT');
 });
 test('ambiguous commit is not automatically replayed on a fresh connection',async()=>{
  const r=rig(()=>[],true);await expect(r.repo.transaction(async()=>1)).rejects.toThrow('unavailable');
  expect(r.log).toEqual(['BEGIN','COMMIT','CANCEL','CLOSE']);
 });
 test('stale CAS or stale linkage cannot materialize a publication',async()=>{
  const r=rig(q=>q.includes('FROM type::record("docs_review"')?[{draftId:v,docId:d,baseVersion:0,title:'合成',body:'合成内容',ledger:'dispatch',state:'pending',createdBy:'actor'}]:[]);
  await expect(r.repo.transaction(async tx=>{if(!await tx.publish(v,d,0)) throw Error('conflict')})).rejects.toThrow();
  expect(r.log.some(q=>q.includes("UPSERT type::record('docs_published'"))).toBe(false);
 });
 test('retraction removes index entry in same transaction or rolls back on missing/mismatched publication',async()=>{
   const r=rig((q)=>q.startsWith('SELECT revision')?[{revision:1,active:v}]:q.startsWith('UPDATE')?[{id:d}]:[]);
   await expect(r.repo.transaction(tx=>tx.retract(d,1))).rejects.toThrow('conflict');expect(r.log.at(-2)).toBe('CANCEL');
 });
 test('pending outbox projection drops unexpected keys and checks acknowledgement by stable ID',async()=>{
  const key='a'.repeat(64);const r=rig(()=>[{eventId:key,op:'retract',actor:'actor',docId:d,version:2,body:'never'}]);
  expect(await r.repo.pending()).toEqual([{eventId:key,op:'retract',actor:'actor',docId:d,version:2}]);expect(r.log[0]).toContain("docs_outbox_ack");expect(r.log[0]).not.toContain(' > ');
 });
});
