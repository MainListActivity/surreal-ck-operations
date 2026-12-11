import {test,expect} from 'bun:test';
import type {Surreal} from 'surrealdb';
import {relayDocsAuditBatch} from '../src/knowledge/docs-audit-relay.ts';
import {runOwnerCommandOn,runCommand} from '../src/commands.ts';
import type {InternalDocs} from '../src/knowledge/docs-service.ts';
import {fakeSessions,testConfig} from './_support.ts';
import type {Caller} from '../src/auth/caller.ts';
const event={op:'put' as const,eventId:'a'.repeat(64),actor:'synthetic-sub',docId:crypto.randomUUID(),version:0,draftId:crypto.randomUUID()};
function fake(discard=false){
 const rows=new Map<string,Record<string,unknown>>();
 const db={query:async(sql:string,v:{rid:unknown;ev:Record<string,unknown>})=>{
   const id=String(v.rid);
   if(sql.startsWith('CREATE $rid')){
     if(rows.has(id))throw Error('already exists');
     if(!discard)rows.set(id,v.ev);return [[]];
   }
   if(sql.includes('FROM $rid'))return [rows.has(id)?[rows.get(id)]:[]];
   throw Error('unexpected');
 }} as unknown as Surreal;
 return {db,rows};
}
test('drain stores a safe durable event exactly once across an acknowledgement loss',async()=>{
 const {db,rows}=fake();let attempts=0;
 const marker='synthetic-private-marker';
 const outbox={pending:async()=>[{...event,title:marker,body:marker}],acknowledge:async()=>{if(++attempts===1) throw Error(marker)}};
 await expect(relayDocsAuditBatch(db,outbox)).rejects.toThrow('文档审计不可用');
 expect(await relayDocsAuditBatch(db,outbox)).toBe(1);
 expect(rows.size).toBe(1);
 expect(JSON.stringify([...rows.values()])).not.toContain(marker);
});
test('missing or different company audit witness never acknowledges',async()=>{
 for(const missing of [true,false]){
   const {db,rows}=fake(missing); let ack=0;
   if(!missing){await relayDocsAuditBatch(db,{pending:async()=>[{...event,actor:'different'}],acknowledge:async()=>{}});}
   await expect(relayDocsAuditBatch(db,{pending:async()=>[event],acknowledge:async()=>{ack++;}})).rejects.toThrow('文档审计不可用');
   expect(ack).toBe(0);
 }
});
test('owner dispatches review commands, machine with active role is still denied; no raw args in receipts',async()=>{
 const marker='synthetic-content-never-in-receipts';
 const {db,rows}=fake();
 const calls:string[]=[];
 const cfg={...testConfig(),docsGrants:[{sub:'synthetic-machine',provider:'synthetic-provider'}]};
 const docs={listDrafts:async()=>{calls.push('list');return {body:marker};},
   publish:async()=>{calls.push('publish');},retract:async()=>{calls.push('retract');}} as unknown as InternalDocs;
 for(const command of ['docs.list_drafts','docs.publish','docs.retract'])
   await runOwnerCommandOn({cfg,docs},db,'synthetic-owner',command,{title:marker});
 const sessions=fakeSessions(db);
 await expect(runCommand({cfg,docs,sessions},{kind:'agent',sub:'synthetic-sub'} as Caller,'docs.publish',{body:marker})).rejects.toThrow();
 expect(calls).toEqual(['list','publish','retract']);
 expect(rows.size).toBe(8);
 expect(JSON.stringify([...rows.values()])).not.toContain(marker);
});
test('owner cannot execute business code when durable audit readback is empty',async()=>{
 const {db}=fake(true); let ran=false;
 const docs={publish:async()=>{ran=true}} as unknown as InternalDocs;
 const cfg={...testConfig(),docsGrants:[{sub:'synthetic-machine',provider:'synthetic-provider'}]};
 await expect(runOwnerCommandOn({cfg,docs},db,'synthetic-owner','docs.publish',{})).rejects.toThrow('文档审计不可用');
 expect(ran).toBe(false);
});
