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
import { dualCall, ownerOpen, ownerAudit, type DualActor } from '../src/dual-queue.ts';

const enabled = process.env.RUN_COORDINATION_FORK_TESTS === '1';
const run = test.skipIf(!enabled);
const rootPass = 'dual-queue-fork-fixture-only';
const NS = 'dual_wake_fixture';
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

// Test doubles are the transport boundary only. The queue, grants, fences, receipts and journals use the real isolated company fork.
const rk=()=>crypto.randomUUID();
const coordinator={...c1,tokenExp:Math.ceil(Date.now()/1000)+3600};
const open=async()=>{
 const t=await ownerOpen(db,{coordinatorSub:c1.sub,project:'alpha',title:'合成唤醒工单',message:'独立隔离库；不触及任何真实执行者',requestKey:rk()},'fixture-owner') as any;
 // These pre-Stage2 wake tests deliberately model historical rows: preserving
 // existing webhook / pool / receipt contracts is the test, not new team dispatch.
 await db.query('UPDATE ONLY $ref UNSET teamBindingRequired;',{ref:new RecordId('company_meta','dual:task:'+t.taskId)});
 return t;
};
type Runner=import('../src/mcp-bound-jobs.ts').ExecutorWakeRunner;
const issue=(task:any,action:string,more:Record<string,unknown>,runner?:Runner,connection=db)=>dualCall(connection,coordinator,'coordination_dispatch',{coordinatorId:task.coordinatorId,taskId:task.taskId,expectedVersion:task.version,action,requestKey:rk(),...more},undefined,runner) as Promise<any>;
const existing=(id:string)=>db.select<any>(new RecordId('company_meta','dual:task:'+id));
const wakeActivity=(id:string)=>db.select<any>(new RecordId('company_meta','dual:activity:'+id));
const ok:Runner={run:async()=>({status:'sent',at:new Date().toISOString()})};
run('通知失败不撤回已提交指令；两会话重试同请求只调用一次，固定绑定没有正文',async()=>{
 const first=await open(),requestKey=rk();let calls=0;let observed:any;
 const transport:Runner={run:async job=>{
   calls++;
   observed={job,state:(await existing(job.taskId))?.state,reserved:await db.select<any>(new RecordId('company_meta','dual:wake:'+job.wakeId))};
   await Bun.sleep(100); throw new Error('不泄露 transport details');
 }};
 const args={message:'不发出去的指令',executorSub:a.sub,requestKey};
 const [w1,w2]=await Promise.all([issue(first,'dispatch',args,transport),issue(first,'dispatch',args,transport,second)]);
 expect(calls).toBe(1);
 expect(observed.state).toBe('queued');expect(observed.reserved).toMatchObject({subject:coordinator.sub,executorSub:a.sub,stage:'reserved'});
 expect(Object.keys(observed.job).sort()).toEqual(['subject','projects','roles','expiresAt','sessionId','tenantId','scope','executorSub','taskId','version','project','wakeKind','wakeId'].sort());
 expect(JSON.stringify(observed.job)).not.toContain('不发出去');expect(w1).toEqual(w2);expect(w1.state).toBe('queued');expect(w1.wake.status).toBe('failed');expect(w1.wake.attempted).toBe(true);expect(w1.wake.channelKind).toBe('webhook');
 expect((await issue(first,'dispatch',args,transport)).wake).toEqual(w1.wake); expect(calls).toBe(1);
 expect((await wakeActivity(first.taskId))?.lastWake.status).toBe('failed');
 const audit=await ownerAudit(db,{taskId:first.taskId});
 expect(audit.events.filter(r=>r.action==='executor_wake')).toHaveLength(1);expect(JSON.stringify(audit)).not.toContain('transport details');
},30000);
run('nudge queued 或 claimed：原子冷却、无版本或租约改变，能够继续交卷',async()=>{
 const first=await open();const n=await issue(first,'dispatch',{message:'例行修复',executorSub:a.sub},ok);
 const prior=await existing(n.taskId);let counts=0;const transport:Runner={run:async j=>{counts++;expect(JSON.stringify(j)).not.toContain('仅审计');return {status:'sent',at:new Date().toISOString()}}};
 const results=await Promise.all([issue(n,'nudge',{message:'仅审计'},transport),issue(n,'nudge',{message:'仅审计二'},transport,second)]);
 expect(counts).toBe(1);expect(results.map(x=>x.wake.status).sort()).toEqual(['cooldown','sent']);
 expect(results.find(x=>x.wake.status==='cooldown').wake.retryAfterSec).toBeGreaterThan(0);
 expect(await existing(n.taskId)).toEqual(prior);
 const outsider=await issue(await open(),'dispatch',{message:'公共队列'});
 await expect(issue(outsider,'nudge',{executorSub:a.sub},ok)).rejects.toThrow();
 await expect(issue(n,'nudge',{executorSub:b.sub},ok)).rejects.toThrow();
 const held=(await dualCall(db,a,'work_next',{claim:true,project:'alpha'})).next as any;
 // An older queued task in another test can be the current claim. Select by its actual ID.
 const before=await existing(held.taskId);
 const actual={coordinatorId:before!.coordinatorId,taskId:held.taskId,version:held.version};
 const req=rk(),one=await issue(actual,'nudge',{requestKey:req},ok);
 expect(await existing(held.taskId)).toEqual(before);
 expect(await issue(actual,'nudge',{requestKey:req},ok)).toEqual(one);
 const final=await dualCall(db,a,'task_submit',{taskId:held.taskId,leaseId:held.leaseId,requestKey:rk(),reportMarkdown:'合成验证报告：催办前后的租约保持一致。'});
 expect(final.state).toBe('awaiting_reply');await expect(issue(final,'nudge',{},ok)).rejects.toThrow();
},30000);
run('未配置采用拉取；公开池不广播，错误版本拒绝',async()=>{
 const first=await open();
 const queued=await issue(first,'dispatch',{message:'合成，不唤醒',executorSub:b.sub});
 expect(queued.wake).toBeUndefined();
 let invoked=false;const no:Runner={run:async()=>{invoked=true;throw new Error()}};
 const res=await issue(queued,'nudge',{},no);expect(res.wake).toMatchObject({attempted:false,status:'pull_only',channelKind:'pull_only'});
 expect(invoked).toBe(false);expect((await issue(queued,'nudge',{},no)).wake.status).toBe('cooldown');
 await expect(issue({...queued,version:97},'nudge',{},no)).rejects.toThrow();
},30000);

run('并发催办与交卷：合法 submit 始终成功，不因活动/催办冲突损伤租约',async()=>{
 for(let i=0;i<6;i++){
   const queued=await issue(await open(),'dispatch',{message:'并发合成指令',executorSub:a.sub,lane:'red'},ok);
   const held=(await dualCall(db,a,'work_next',{claim:true,project:'alpha',lane:'red'})).next as any;
   expect(held.taskId).toBe(queued.taskId);
   const t={coordinatorId:queued.coordinatorId,taskId:held.taskId,version:held.version};
   const [notice,report]=await Promise.allSettled([issue(t,'nudge',{message:'并发催办'},ok,second),
     dualCall(db,a,'task_submit',{taskId:t.taskId,leaseId:held.leaseId,reportMarkdown:'并发测试实测。',requestKey:rk()})]);
   expect(report.status).toBe('fulfilled');
   expect((await existing(t.taskId))?.state).toBe('awaiting_reply');
   if(notice.status==='fulfilled')expect(notice.value.version).toBe(t.version);
   else expect(notice.reason?.code).toBe('conflict');
 }
},30000);

run('补充、退回、下步均只通知原执行者一次；通过不投递，工单版本来自提交后记录',async()=>{
 const events:string[]=[],versions:number[]=[];
 const push:Runner={run:async job=>{
   const reservation=await db.select<any>(new RecordId('company_meta','dual:wake:'+job.wakeId));
   if(!reservation)throw new Error('missing fixture reservation');
   events.push(reservation.event);versions.push(job.version);
   return {status:'sent',at:new Date().toISOString()};
 }};
 let t=await issue(await open(),'dispatch',{message:'阶段验证',executorSub:e.sub,lane:'blue'},push);
 const pull=async()=>{const v=(await dualCall(db,e,'work_next',{claim:true,project:'alpha',lane:'blue'})).next as any;expect(v.taskId).toBe(t.taskId);return v;};
 let hold=await pull();
 t=await dualCall(db,e,'task_block',{taskId:t.taskId,leaseId:hold.leaseId,reason:'合成阻塞，等待说明。',requestKey:rk()});
 t=await issue(t,'supplement',{message:'补充合成说明'},push);
 for(const action of ['rework','next','accept']){
   hold=await pull();
   t=await dualCall(db,e,'task_submit',{taskId:t.taskId,leaseId:hold.leaseId,reportMarkdown:'独立隔离环境验证。',requestKey:rk()});
   const key=rk(),args={message:'合成回执',reportId:t.reportId,requestKey:key};
   const updated=await issue(t,action,args,push);
   const replay=await issue(t,action,args,push);
   // Existing dailyReportHint on accept is a live rolling projection, not a stored command receipt.
   if(action==='accept')expect(replay).toMatchObject({version:updated.version,state:'done',reportId:updated.reportId});
   else expect(replay).toEqual(updated);
   t=updated;
 }
 expect(t.state).toBe('done');expect(events).toEqual(['dispatch','supplement','rework','next']);
 expect(versions).toEqual([2,5,8,11]);
},30000);

run('短会话截止限制悬挂通知，无回调也保留原工单并落库失败回执',async()=>{
 const t=await open(),actor={...c1,tokenExp:Math.ceil(Date.now()/1000)+2};
 const args={coordinatorId:t.coordinatorId,taskId:t.taskId,action:'dispatch',executorSub:a.sub,message:'隔离截止测试',expectedVersion:t.version,requestKey:rk()};
 const since=Date.now();let attempts=0;
 // Original authorization may expire while its committed notification is in flight.
 const pending=dualCall(db,actor,'coordination_dispatch',args,undefined,{run:async()=>{attempts++;return new Promise(()=>{});}});
 const r=await pending.catch(async(e:any)=>{if(e.code!=='forbidden')throw e;
   // The expired call cannot read the outcome; a fresh, otherwise identical authenticated call can replay it.
   return dualCall(db,{...actor,tokenExp:Math.ceil(Date.now()/1000)+60},'coordination_dispatch',args,undefined,{run:async()=>{throw Error('already dispatched');}});}) as any;
 expect(Date.now()-since).toBeLessThan(7500);expect(attempts).toBe(1);
 expect(r.wake).toMatchObject({attempted:true,status:'failed',reason:'wake_timeout'});
 expect((await existing(t.taskId))?.state).toBe('queued');expect((await wakeActivity(t.taskId))?.lastWake.reason).toBe('wake_timeout');
},10000);

run('滚动升级：历史未投递浏览器唤醒回执安全收口，原指令仍在队列，静态发送器不被调用',async()=>{
 const first=await open(),requestKey=rk(),args={message:'合成历史回执',requestKey};
 const q=await issue(first,'dispatch',{message:'合成历史回执',executorSub:b.sub});
 const nudge=await issue(q,'nudge',args);
 expect(nudge.wake).toMatchObject({attempted:false,status:'pull_only',channelKind:'pull_only'});
 const [receipts]=await db.query<[any[]]>('SELECT id,wakeId FROM company_meta WHERE result.taskId=$id AND wakeId!=NONE;',{id:q.taskId});
 expect(receipts).toHaveLength(1);
 const rec=receipts[0],wakeId=rec.wakeId;
 const ref=new RecordId('company_meta','dual:wake:'+wakeId);
 const now=new Date().toISOString(),fact={kind:'runner_web_bridge',status:'pending',at:now};
 // Simulate a legacy queued receipt restored from the previous release in this isolated fork.
 // No legacy transport or browser executable exists in the candidate.
 await db.query(`BEGIN;
   CREATE ONLY $ref CONTENT {kind:'dual_wake',stage:'reserved',wakeId:$wakeId,wakeKind:'runner_web_bridge',
      subject:$subject,sessionId:$sessionId,scope:$scope,tenantId:'fixture-company',project:'alpha',executorSub:$executor,
      taskId:$taskId,version:$version,event:'nudge',at:<string>time::now(),expiresAt:<string>(time::now()+18s)};
   UPDATE ONLY $receipt SET result.wake={attempted:true,status:'pending',channelKind:'runner_web_bridge',at:$at}, wakeRoute='legacy';
   UPDATE ONLY $activity SET lastWake=$fact,lastWakeId=$wakeId; COMMIT;`,
   {ref,wakeId,subject:c1.sub,sessionId:c1.sessionId,scope,executor:b.sub,taskId:q.taskId,version:q.version,
    receipt:rec.id,activity:new RecordId('company_meta','dual:activity:'+q.taskId),at:now,fact});
 let sends=0;
 const trap:Runner={run:async()=>{sends++;throw Error('retired channel must not run');}};
 const replay=await issue(q,'nudge',args,trap);
 expect(replay).toMatchObject({taskId:q.taskId,state:'queued',version:q.version,wake:{
    attempted:false,status:'bridge_unavailable',channelKind:'runner_web_bridge',reason:'wake_channel_retired'}});
 expect(sends).toBe(0);
 expect(await issue(q,'nudge',args,trap)).toEqual(replay);
 expect((await db.select<any>(ref))?.stage).toBe('finished');
 expect((await existing(q.taskId))?.state).toBe('queued');
 expect((await ownerAudit(db,{taskId:q.taskId})).events.filter(x=>x.action==='executor_wake')).toHaveLength(1);
},30000);
