/**
 * Phase 3B: exercise the actual company SurrealDB fork, including independent connections.
 * Nothing connects to production; all identities, projects, messages and lease proofs are synthetic.
 * RUN_COORDINATION_FORK_TESTS=1 SCK_TEST_SURREAL_BIN=<fork> bun test tests/dual-wake.fork.test.ts
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { installNodeHost } from '../src/host-node.ts';
import { coordinationRecord } from '../src/coordination.ts';
import { MCP_PRINCIPALS_RECORD } from '../src/mcp-principals.ts';
import { type DualActor } from '../src/dual-queue.ts';
import {eventAppendSql,pollEvents,listEvents,subscribeEvent,unsubscribeEvent,deliverEvent,EVENT_NAME,type EventHost} from '../src/dual-events.ts';

const enabled = process.env.RUN_COORDINATION_FORK_TESTS === '1';
const run = test.skipIf(!enabled);
const rootPass = 'dual-queue-fork-fixture-only';
const NS = 'dual_events_fixture';
const scope = 'product.iterate' as const;
const coord = (sub:string, projects:string[]):DualActor => ({sub,sessionId:sub+'-session',identity:'coordinator',projects,scope});
const exec = (sub:string, projects:string[], coordinatorSub?:string, lanes?:string[]):DualActor =>
  ({sub,sessionId:sub+'-session',identity:'executor',projects,scope,...(coordinatorSub ? {coordinatorSub}:{}), ...(lanes ? {lanes}: {})});
const c1=coord('coordinator-a',['alpha']), c2=coord('coordinator-b',['alpha']), c3=coord('coordinator-c',['beta']);
const a=exec('executor-a',['alpha'],c1.sub,['red']);
const b=exec('executor-b',['alpha'],undefined,['red']);
const d=exec('executor-d',['alpha'],c2.sub,['red']);
const e=exec('executor-e',['alpha'],undefined,['blue']);
const f=exec('executor-f',['beta'],undefined,['red']);
const g=exec('executor-g',['alpha','beta'],undefined,['red','blue']);
const actors=[c1,c2,c3,a,b,d,e,f,g];

let company:CompanyDatabase, db:Surreal, second:Surreal, dir:string;
let proc:ReturnType<typeof Bun.spawn>;

beforeAll(async()=>{
 if(!enabled)return;
 installNodeHost();
 dir=mkdtempSync(join(tmpdir(),'sck-dual-queue-fork-'));
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});
 const port=probe.port!;probe.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',rootPass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;
 for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break}}catch{}await Bun.sleep(40)}
 if(!ready)throw new Error('company fixture fork unavailable');
 const url='ws://127.0.0.1:'+port+'/rpc';
 company=new CompanyDatabase({url,rootUser:'root',rootPassword:rootPass,namespace:NS,database:'main'});
 await company.connect(); await company.db.use({namespace:NS,database:'main'});await company.bootstrap();
 db=company.db;
 for(const id of ['alpha','beta'])await db.query("UPSERT ONLY $p CONTENT {name:$name,repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',id),name:id});
 await db.query('UPSERT ONLY $row SET principals=$principals;',{row:MCP_PRINCIPALS_RECORD,principals:actors.map(x=>({
  sub:x.sub,label:x.sub,providers:[x.identity==='coordinator'?'company-coordinator':'cloud-agent'],enabled:true,
  cloudAgent:{identityKey:x.sub,tenantId:'fixture-company',scope:x.scope,identity:x.identity,...(x.sub===a.sub||x.sub===e.sub?{wakeChannel:{kind:'webhook',url:'https://wakes.example.org/fixture/private'}}:{}),
   ...(x.coordinatorSub?{coordinatorSub:x.coordinatorSub}:{}),...(x.lanes?{lanes:x.lanes}:{})}
 }))});
 for(const x of actors)await db.query('CREATE ONLY $row CONTENT $grant;',{row:coordinationRecord('grant',x.sub),grant:{subject:x.sub,enabled:true,projects:x.projects,tasks:[],roles:['engineering','qa'],codeProjects:[]}});
 second=new Surreal();await second.connect(url);await second.signin({username:'root',password:rootPass});
 await second.use({namespace:NS,database:'main'});
},90000);
afterAll(async()=>{
 if(!enabled)return;
 await second?.close().catch(()=>undefined);await company?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
 if(dir)rmSync(dir,{recursive:true,force:true});
});


const act={...a,tenantId:'fixture-company'};
const bob={...b,tenantId:'fixture-company'};
const filter={project:'alpha',lane:'red'};
const q={name:EVENT_NAME,arguments:filter,cursor:null};
const append=async (eventKey:string,recipient?:string,project='alpha',lane='red',coordinatorSub=c1.sub)=>{
 await db.query('BEGIN; '+eventAppendSql+' COMMIT;',{entry:{action:'dispatch',eventKey,tenantId:'fixture-company',scope,coordinatorSub,recipientSub:recipient,taskId:'fixture-task',version:2,project,lane}});
};
let deliveries:Record<string,unknown>[]=[];
const sealed=new Map<string,{url:string;secret:string;binding:string}>();
const host:EventHost={
 seal(url,secret,binding){const key=crypto.randomUUID();sealed.set(key,{url,secret,binding});return key;},
 open(key,binding){const x=sealed.get(key)!;if(x.binding!==binding)throw Error('invalid');return x;},
 verify:async()=>{},
 deliver:async(_u,_s,_id,_eventId,body)=>{deliveries.push(body);return true;}
};
const request={name:EVENT_NAME,arguments:filter,delivery:{mode:'webhook',url:'https://callback.example.org/fixture',secret:'whsec_'+btoa('x'.repeat(32))},ttlMs:60000};
run('authorized polling and callback, scope filtering, immutable cursor, idempotent delivery, revocation',async()=>{
 expect((await listEvents(db,act)).events).toHaveLength(1);
 await expect(pollEvents(db,act,{...q,arguments:{project:'beta'}})).rejects.toThrow('forbidden');
 const start=await pollEvents(db,act,q),other=await pollEvents(db,bob,q);
 const sub=await subscribeEvent(db,act,request,host);
 expect(sub.id).toStartWith('sub_');
 await append('evt-demo',a.sub);await append('evt-other',b.sub);
 const only=await pollEvents(db,act,{...q,cursor:start.cursor});
 expect(only.events).toHaveLength(1);
 expect(only.events[0]?.data).toMatchObject({taskId:'fixture-task',eventKind:'dispatch',project:'alpha',lane:'red'});
 expect((await pollEvents(db,bob,{...q,cursor:other.cursor})).events).toHaveLength(1);
 expect(await deliverEvent(db,'fixture-company','evt-demo',host)).toEqual({matched:1,sent:1});
 expect(await deliverEvent(db,'fixture-company','evt-demo',host)).toEqual({matched:1,sent:1});
 expect(deliveries).toHaveLength(1);
 const persisted=await db.select(new RecordId('company_meta','dual:eventsubs:fixture-company'));
 expect(JSON.stringify(persisted)).not.toContain(request.delivery.secret);
 expect(JSON.stringify(persisted)).not.toContain(request.delivery.url);
 await db.query('CREATE ONLY $ref SET state="revoked";',{ref:new RecordId('company_meta','mcp_agent_revoke:session:'+act.sessionId)});
 await append('evt-fenced',a.sub);
 expect(await deliverEvent(db,'fixture-company','evt-fenced',host)).toEqual({matched:0,sent:0});
 expect(deliveries).toHaveLength(1);
},60000);
run('draft webhook id equals event id, bounded authenticated cursor, TTL, URL-only unsubscribe and retention gap',async()=>{
 const actor={...bob,tokenExp:Math.floor(Date.now()/1000)+60};
 const start=await pollEvents(db,actor,q);
 const ids:string[]=[];
 const draftHost={...host,deliver:async(_u:string,_s:string,_sub:string,id:string,body:Record<string,unknown>)=>{expect(typeof body.eventId).toBe('string');expect(id).toBe(String(body.eventId));ids.push(id);return true;}};
 const sub=await subscribeEvent(db,actor,{...request,ttlMs:86400000},draftHost,'draft');
 expect(Date.parse(sub.refreshBefore)).toBeLessThanOrEqual(actor.tokenExp*1000);
 await append('one-draft',b.sub);await append('two-draft',b.sub);
 await expect(pollEvents(db,actor,{...q,cursor:start.cursor,maxEvents:0})).rejects.toThrow('invalid');
 await expect(pollEvents(db,actor,{...q,cursor:start.cursor,arguments:{project:'alpha'}})).rejects.toThrow('invalid');
 const page=await pollEvents(db,actor,{...q,cursor:start.cursor,maxEvents:1});expect(page.events).toHaveLength(1);expect(page.hasMore).toBe(true);
 const end=await pollEvents(db,actor,{...q,cursor:page.cursor,maxEvents:1});expect(end.events).toHaveLength(1);expect(end.hasMore).toBe(false);
 expect(await deliverEvent(db,'fixture-company','two-draft',draftHost)).toEqual({matched:1,sent:1});
 expect(ids).toHaveLength(2);
 const unsub={name:EVENT_NAME,arguments:filter,delivery:{url:request.delivery.url}};
 await unsubscribeEvent(db,actor,unsub,'draft');
 expect(await unsubscribeEvent(db,actor,unsub,'draft')).toEqual({});
 await expect(unsubscribeEvent(db,actor,unsub,'final')).rejects.toThrow('not_found');
 await append('cancelled',b.sub);
 expect(await deliverEvent(db,'fixture-company','cancelled',draftHost)).toEqual({matched:0,sent:0});
 // Drive actual bounded SurrealDB transaction over retention limit.
 for(let i=0;i<520;i++)await append('history-'+i,b.sub);
 const truncated=await pollEvents(db,actor,{...q,cursor:start.cursor,maxEvents:100});
 expect(truncated.truncated).toBe(true);expect(truncated.events).toHaveLength(100);expect(truncated.hasMore).toBe(true);
 const stored=await db.select<{entries:unknown[]}>(new RecordId('company_meta','dual:events:fixture-company'));
 expect(stored?.entries).toHaveLength(512);
},60000);
run('Final random message id survives failed delivery/retry and confirmed authority loss never resurrects a subscription',async()=>{
 const actor={...bob,tokenExp:Math.floor(Date.now()/1000)+120};
 const calls:{id:string;eventId:unknown;cursor:unknown}[]=[];
 const retryHost={...host,deliver:async(_u:string,_s:string,_sub:string,id:string,body:Record<string,unknown>)=>{
   calls.push({id,eventId:body.eventId,cursor:body.cursor});return calls.length!==1;
 }};
 const sub=await subscribeEvent(db,actor,request,retryHost,'final');
 await append('retry-final',b.sub);
 expect(await deliverEvent(db,'fixture-company','retry-final',retryHost)).toEqual({matched:1,sent:0});
 expect(calls).toHaveLength(1);
 expect(calls[0]?.id).toMatch(/^msg_[0-9a-f-]{36}$/);
 expect(typeof calls[0]?.eventId).toBe('string');expect(calls[0]?.id).not.toBe(String(calls[0]?.eventId));
 const state=await db.select<{items:{id:string;pendingDelivery?:{id:string}}[]}>(new RecordId('company_meta','dual:eventsubs:fixture-company'));
 expect(state?.items.find(x=>x.id===sub.id)?.pendingDelivery?.id).toBe(calls[0]?.id);
 expect(await deliverEvent(db,'fixture-company','retry-final',retryHost)).toEqual({matched:1,sent:1});
 expect(calls).toHaveLength(2);expect(calls[0]).toEqual(calls[1]);
 const acknowledged=await db.select<{items:{id:string;pendingDelivery?:{id:string}}[]}>(new RecordId('company_meta','dual:eventsubs:fixture-company'));
 expect(acknowledged?.items.find(x=>x.id===sub.id)?.pendingDelivery).toBeUndefined();
 const grant=coordinationRecord('grant',b.sub);
 await db.query('UPDATE ONLY $r SET enabled=false,issuedAt=time::now();',{r:grant});
 await append('denied-final',b.sub);
 expect(await deliverEvent(db,'fixture-company','denied-final',retryHost)).toEqual({matched:0,sent:0});
 const invalidated=await db.select<{items:{id:string}[]}>(new RecordId('company_meta','dual:eventsubs:fixture-company'));
 expect(invalidated?.items.some(x=>x.id===sub.id)).toBe(false);
 await db.query('UPDATE ONLY $r SET enabled=true,issuedAt=time::now();',{r:grant});
 await append('regrant-final',b.sub);
 expect(await deliverEvent(db,'fixture-company','regrant-final',retryHost)).toEqual({matched:0,sent:0});
 expect(calls).toHaveLength(2);
 // Even an unobserved revoke+regrant via the management contract's issuedAt
 // revision invalidates the previously verified subscription.
 await subscribeEvent(db,actor,request,retryHost,'final');
 await db.query('UPDATE ONLY $r SET enabled=false,issuedAt=time::now();',{r:grant});
 await Bun.sleep(2);
 await db.query('UPDATE ONLY $r SET enabled=true,issuedAt=time::now();',{r:grant});
 await append('unobserved-regrant',b.sub);
 expect(await deliverEvent(db,'fixture-company','unobserved-regrant',retryHost)).toEqual({matched:0,sent:0});
 expect(calls).toHaveLength(2);
},60000);
run('classified transport retries only once, abandons HTTP410/413 without reporting sent or dropping subscription, and rechecks fences',async()=>{
 const actor={...g,tenantId:'fixture-company',tokenExp:Math.floor(Date.now()/1000)+120};
 const calls:{id:string;body:Record<string,unknown>}[]=[];
 let responses:('accepted'|'retry'|'stop'|'gone'|'oversized')[]=[];
 const classified:EventHost={...host,deliverAttempt:async(_u,_s,_sub,id,body)=>{
   calls.push({id,body});return responses.shift()??'accepted';
 }};
 await subscribeEvent(db,actor,request,classified,'final');
 responses=['retry','accepted'];
 await append('classified-retry',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-retry',classified)).toEqual({matched:1,sent:1});
 expect(calls).toHaveLength(2);expect(calls[0]).toEqual(calls[1]);
 responses=['gone'];
 await append('classified-410',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-410',classified)).toEqual({matched:1,sent:0});
 expect(await deliverEvent(db,'fixture-company','classified-410',classified)).toEqual({matched:1,sent:0});
 expect(calls).toHaveLength(3);
 responses=['oversized'];
 await append('classified-413',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-413',classified)).toEqual({matched:1,sent:0});
 expect(calls).toHaveLength(4);
 responses=['retry','retry'];
 await append('classified-exhausted',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-exhausted',classified)).toEqual({matched:1,sent:0});
 expect(await deliverEvent(db,'fixture-company','classified-exhausted',classified)).toEqual({matched:1,sent:0});
 expect(calls).toHaveLength(6);
 responses=['accepted'];
 await append('classified-still-active',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-still-active',classified)).toEqual({matched:1,sent:1});
 expect(calls).toHaveLength(7);
 let revokedCalls=0;
 const revoked:EventHost={...host,deliverAttempt:async()=>{
   revokedCalls++;await db.query('CREATE ONLY $ref SET state="revoked";',{ref:new RecordId('company_meta','mcp_agent_revoke:session:'+actor.sessionId)});return 'retry';
 }};
 await append('classified-mid-revoke',g.sub);
 expect(await deliverEvent(db,'fixture-company','classified-mid-revoke',revoked)).toEqual({matched:1,sent:0});
 expect(revokedCalls).toBe(1);
},60000);
run('three independent subscriptions on one executor receive exactly once under real fork CAS contention',async()=>{
 const actor={...f,tenantId:'fixture-company',tokenExp:Math.floor(Date.now()/1000)+120};
 const called:{sub:string;id:string;eventId:unknown}[]=[];
 const multi:EventHost={...host,deliverAttempt:async(_url,_secret,sub,id,body)=>{
   called.push({sub,id,eventId:body.eventId});await Bun.sleep(25);return 'accepted';
 }};
 for(const [i,profile] of ['final','final','draft'].entries()){
   await subscribeEvent(db,actor,{...request,arguments:{project:'beta',lane:'red'},delivery:{...request.delivery,url:'https://callback.example.org/multi-'+i}},multi,profile as 'final'|'draft');
 }
 for(let i=0;i<4;i++){
   const key='multi-'+i;await append(key,f.sub,'beta');
   const outcomes=await Promise.all([deliverEvent(db,'fixture-company',key,multi),deliverEvent(second,'fixture-company',key,multi)]);
   expect(outcomes.every(x=>x.matched===3)).toBe(true);
   const rows=called.slice(i*3,i*3+3);
   expect(rows).toHaveLength(3);
   expect(new Set(rows.map(x=>x.id)).size).toBe(3);
   expect(new Set(rows.map(x=>x.eventId)).size).toBe(1);
   expect(rows.filter(x=>x.id===x.eventId)).toHaveLength(1);
   expect(await deliverEvent(db,'fixture-company',key,multi)).toEqual({matched:3,sent:3});
 }
 expect(called).toHaveLength(12);
},60000);

run('route receipt hook precedes all fanout; failure/missing history cannot trigger another route',async()=>{
 const called:{id:string;before:boolean}[]=[];let routed=false,hooks=0;
 const check:EventHost={...host,deliverAttempt:async(_u,_s,_sub,id)=>{called.push({id,before:routed});return 'accepted';}};
 await append('route-hook',f.sub,'beta');
 await expect(deliverEvent(db,'fixture-company','route-hook',check,async()=>{hooks++;throw Error('route write failed');})).rejects.toThrow('unavailable');
 expect(hooks).toBe(1);expect(called).toHaveLength(0);
 hooks=0;
 expect(await deliverEvent(db,'fixture-company','route-hook',check,async()=>{hooks++;await Bun.sleep(10);routed=true;})).toEqual({matched:3,sent:3});
 expect(hooks).toBe(1);expect(called).toHaveLength(3);expect(called.every(x=>x.before)).toBe(true);
 await expect(deliverEvent(db,'fixture-company','missing-committed-event',check)).rejects.toThrow('unavailable');
},60000);
run('verified refresh cache does not extend original verification, rotation uses both keys only during original five-minute grace',async()=>{
 const actor={...e,tenantId:'fixture-company',tokenExp:Math.floor(Date.now()/1000)+7200};
 const oldSecret='whsec_'+btoa('a'.repeat(32)),newSecret='whsec_'+btoa('b'.repeat(32)),lastSecret='whsec_'+btoa('c'.repeat(32));
 const make=(secret:string)=>({...request,ttlMs:3600_000,arguments:{project:'alpha',lane:'blue'},delivery:{...request.delivery,url:'https://callback.example.org/key-rotation',secret}});
 let challenges=0;
 const delivered:{current:string;previous?:string}[]=[];
 const rotating:EventHost={...host,verify:async()=>{challenges++;},deliverAttempt:async(_u,current,_sub,_id,_body,previous)=>{delivered.push({current,...(previous?{previous}:{})});return 'accepted';}};
 const ref=new RecordId('company_meta','dual:eventsubs:fixture-company');
 type Stored={id:string;verifiedUntil:number;previous?:{expiresAt:number}};
 const read=async(id:string)=>(await db.select<{items:Stored[]}>(ref))?.items.find(x=>x.id===id);
 const first=await subscribeEvent(db,actor,make(oldSecret),rotating,'final');
 expect(challenges).toBe(1);
 const initial=await read(first.id);expect(initial?.verifiedUntil).toBeGreaterThan(Date.now());
 await subscribeEvent(db,actor,make(oldSecret),rotating,'final');expect(challenges).toBe(1);
 expect((await read(first.id))?.verifiedUntil).toBe(initial?.verifiedUntil);
 const altRequest={...make(oldSecret),arguments:{project:'alpha'}};
 const alt=await subscribeEvent(db,actor,altRequest,rotating,'final');expect(alt.id).not.toBe(first.id);expect(challenges).toBe(1);
 expect((await read(alt.id))?.verifiedUntil).toBe(initial?.verifiedUntil);
 await unsubscribeEvent(db,actor,{name:EVENT_NAME,arguments:altRequest.arguments,delivery:{url:altRequest.delivery.url}},'final');

 const rotated=await subscribeEvent(db,actor,make(newSecret),rotating,'final');expect(challenges).toBe(2);expect(rotated.id).toBe(first.id);
 const rotation=await read(first.id);expect(rotation?.previous?.expiresAt).toBeGreaterThan(Date.now());expect(rotation?.previous?.expiresAt).toBeLessThanOrEqual(Date.now()+300_000);
 await subscribeEvent(db,actor,make(newSecret),rotating,'final');expect(challenges).toBe(2);expect((await read(first.id))?.previous?.expiresAt).toBe(rotation?.previous?.expiresAt);expect((await read(first.id))?.verifiedUntil).toBe(rotation?.verifiedUntil);
 await append('rotation-active',e.sub,'alpha','blue');
 expect(await deliverEvent(db,'fixture-company','rotation-active',rotating)).toEqual({matched:1,sent:1});
 expect(delivered).toEqual([{current:newSecret,previous:oldSecret}]);
 // Move only the synthetic grant's verification/grace deadlines into the past.
 await db.query('UPDATE ONLY $ref SET items=items.map(|$s| IF $s.id=$id {object::extend($s,{verifiedUntil:$past,previous:object::extend($s.previous,{expiresAt:$past})})} ELSE {$s});',{ref,id:first.id,past:Date.now()-1000});
 await append('rotation-expired',e.sub,'alpha','blue');
 expect(await deliverEvent(db,'fixture-company','rotation-expired',rotating)).toEqual({matched:1,sent:1});
 expect(delivered[1]).toEqual({current:newSecret});expect((await read(first.id))?.previous).toBeUndefined();
 await subscribeEvent(db,actor,make(newSecret),rotating,'final');expect(challenges).toBe(3);
 await db.query('CREATE ONLY $ref SET state="revoked";',{ref:new RecordId('company_meta','mcp_agent_revoke:session:'+actor.sessionId)});
 await subscribeEvent(db,{...actor,sessionId:'fresh-rotation-session'},make(lastSecret),rotating,'final');expect(challenges).toBe(4);
 await append('rotation-fresh-session',e.sub,'alpha','blue');
 expect(await deliverEvent(db,'fixture-company','rotation-fresh-session',rotating)).toEqual({matched:1,sent:1});
 expect(delivered[2]).toEqual({current:lastSecret});
 const persisted=JSON.stringify(await db.select(ref));
 for(const secret of [oldSecret,newSecret,lastSecret])expect(persisted.includes(secret)).toBe(false);
 expect(persisted.includes('https://callback.example.org/key-rotation')).toBe(false);
},60000);

run('retention gap control is Final-only, precedes application event, retries with stable ID, and revoke stops all control traffic',async()=>{
 const actor={...d,tenantId:'fixture-company',tokenExp:Math.floor(Date.now()/1000)+120};
 const calls:{sub:string;id:string;body:Record<string,unknown>}[]=[];
 let declineGap=true;
 const gapHost:EventHost={...host,deliverAttempt:async(_u,_secret,sub,id,body)=>{
   calls.push({sub,id,body});if(body.type==='gap'&&declineGap)return 'retry';return 'accepted';
 }};
 const req=(suffix:string)=>({...request,delivery:{...request.delivery,url:'https://callback.example.org/gap-'+suffix}});
 const final=await subscribeEvent(db,actor,req('final'),gapHost,'final');
 const draft=await subscribeEvent(db,actor,req('draft'),gapHost,'draft');
 for(let i=0;i<520;i++)await append('gap-padding-'+i,a.sub);
 await append('gap-target',d.sub,'alpha','red',c2.sub);
 expect(await deliverEvent(db,'fixture-company','gap-target',gapHost)).toEqual({matched:2,sent:0,pending:2});
 expect(calls).toHaveLength(2);expect(calls[0]).toEqual(calls[1]);expect(calls[0]?.sub).toBe(final.id);
 expect(calls[0]?.id).toMatch(/^msg_gap_[0-9a-f-]{36}$/);
 expect(Object.keys(calls[0]!.body).sort()).toEqual(['cursor','type']);
 expect(calls[0]?.body.type).toBe('gap');
 // Exhausted gap never advances or sends application data. Refresh reports
 // explicit truncation, then sends the authorized retained application event.
 expect(await deliverEvent(db,'fixture-company','gap-target',gapHost)).toEqual({matched:2,sent:0,pending:2});
 expect(calls).toHaveLength(2);
 declineGap=false;
 const resumed=await subscribeEvent(db,actor,{...req('final'),cursor:final.cursor},gapHost,'final');expect(resumed.truncated).toBe(true);
 const resumedDraft=await subscribeEvent(db,actor,{...req('draft'),cursor:draft.cursor},gapHost,'draft');expect(resumedDraft.truncated).toBe(true);
 expect(calls.slice(2).filter(x=>x.body.type==='gap')).toHaveLength(0);
 expect(calls.slice(2).map(x=>x.sub).sort()).toEqual([draft.id,final.id].sort());
 expect(await deliverEvent(db,'fixture-company','gap-target',gapHost)).toEqual({matched:2,sent:2});
 // Create another real retention gap: Final control is accepted then body,
 // while draft remains blocked until refresh. Current grant/session precede it.
 for(let i=0;i<520;i++)await append('gap-padding-again-'+i,a.sub);
 await append('gap-target-two',d.sub,'alpha','red',c2.sub);
 expect(await deliverEvent(db,'fixture-company','gap-target-two',gapHost)).toEqual({matched:2,sent:1,pending:1});
 expect(calls.slice(4).map(x=>x.body.type??'event')).toEqual(['gap','event']);
 expect(calls.slice(4).every(x=>x.sub===final.id)).toBe(true);
 const count=calls.length;
 await db.query('CREATE ONLY $ref SET state="revoked";',{ref:new RecordId('company_meta','mcp_agent_revoke:session:'+actor.sessionId)});
 for(let i=0;i<520;i++)await append('gap-after-revoke-'+i,a.sub);
 await append('gap-target-revoked',d.sub,'alpha','red',c2.sub);
 expect(await deliverEvent(db,'fixture-company','gap-target-revoked',gapHost)).toEqual({matched:0,sent:0});expect(calls).toHaveLength(count);
},60000);

run('Stage2：云端订阅仍兼容旧事件，新任务的逻辑参与者过滤不会让旁人或 Native 目标进入云端 poll',async()=>{
 // Isolated fresh synthetic actor used to avoid revoking or re-registering any existing subscription.
 const actor={...b,tenantId:'fixture-company',sessionId:'fixture-stage2-filter'};
 const alt={...g,tenantId:'fixture-company',sessionId:'fixture-stage2-filter-alt'};
 const cursorA=(await pollEvents(db,actor,q)).cursor,cursorB=(await pollEvents(db,alt,q)).cursor;
 const keys=['stage2-pool','stage2-native','stage2-old'];
 for(const [eventKey,recipientSessions] of [[keys[0],['cloud:'+b.sub]],[keys[1],['paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab']],[keys[2],undefined]] as const){
   await db.query('BEGIN; '+eventAppendSql+' COMMIT;',{entry:{action:'dispatch',eventKey,tenantId:'fixture-company',scope,coordinatorSub:c1.sub,recipientSessions,taskId:eventKey,version:2,project:'alpha',lane:'red'}});
 }
 const ap=await pollEvents(db,actor,{...q,cursor:cursorA}),bp=await pollEvents(db,alt,{...q,cursor:cursorB});
 expect(ap.events.map(e=>e.data.taskId)).toEqual([keys[0],keys[2]]);
 expect(bp.events.map(e=>e.data.taskId)).toEqual([keys[2]]);
 expect(Object.keys(ap.events[0]!.data).sort()).toEqual(['at','eventKind','lane','project','taskId','version']);
},60000);
