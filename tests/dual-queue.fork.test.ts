import { ownerSessionRoster, registeredPaseoSessions, observePaseoSession } from '../src/dual-roster.ts';
import { coordinationSeat,coordinationTeam } from '../src/dual-seats.ts';
/**
 * Phase one: exercise the actual company SurrealDB fork, including independent connections.
 * Nothing connects to production; all identities, projects, messages and lease proofs are synthetic.
 * RUN_COORDINATION_FORK_TESTS=1 SCK_TEST_SURREAL_BIN=<fork> bun test tests/dual-queue.fork.test.ts
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { installNodeHost } from '../src/host-node.ts';
import { coordinationRecord } from '../src/coordination.ts';
import { MCP_PRINCIPALS_RECORD } from '../src/mcp-principals.ts';
import { dualCall, ownerOpen, ownerAudit, releaseDualLeases, expireDualLeases, renewDualLease, type DualActor } from '../src/dual-queue.ts';

const enabled = process.env.RUN_COORDINATION_FORK_TESTS === '1';
const run = test.skipIf(!enabled);
const rootPass = 'dual-queue-fork-fixture-only';
const NS = 'dual_queue_fixture';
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
  cloudAgent:{identityKey:x.sub,tenantId:'fixture-company',scope:x.scope,identity:x.identity,
   ...(x.coordinatorSub?{coordinatorSub:x.coordinatorSub}:{}),...(x.lanes?{lanes:x.lanes}:{})}
 }))});
 for(const x of actors)await db.query('CREATE ONLY $row CONTENT $grant;',{row:coordinationRecord('grant',x.sub),grant:{subject:x.sub,enabled:true,projects:x.projects,tasks:[],roles:['engineering','qa'],codeProjects:[]}});
 for(const user of [c1,c2,c3])await coordinationSeat(db,user,{action:'open',scope:user.scope,projects:user.projects,coordinatorId:'caller-fixture',requestKey:'first-seat'});
 second=new Surreal();await second.connect(url);await second.signin({username:'root',password:rootPass});
 await second.use({namespace:NS,database:'main'});
},90000);
afterAll(async()=>{
 if(!enabled)return;
 await second?.close().catch(()=>undefined);await company?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
 if(dir)rmSync(dir,{recursive:true,force:true});
});

const key=()=>crypto.randomUUID();
const call=(who:DualActor,tool:string,args:Record<string,unknown>,connection=db)=>dualCall(connection,who,tool,who.identity==='coordinator'?{coordinatorId:'caller-fixture',...args}:args) as Promise<any>;
// These regression cases exercise tasks already stored by .185. Use actual owner creation then
// remove only the new marker in the isolated fixture; a separate test below proves new owner
// tasks cannot dispatch without teams. This does not remove any authorization fences.
const legacyOwnerOpen:typeof ownerOpen=async(...args)=>{
 const result=await ownerOpen(...args) as any;
 const ref=new RecordId('company_meta','dual:task:'+result.taskId);
 const row=await args[0].select<any>(ref);
 expect(row).toMatchObject({state:'open',version:1,teamBindingRequired:true});
 await args[0].query('UPDATE ONLY $ref UNSET teamBindingRequired;',{ref});
 return result;
};
const open=async(who:DualActor, project:string, title:string)=>{
 const result=await legacyOwnerOpen(db,{coordinatorSub:who.sub,coordinatorId:'caller-fixture',project,title,message:'合成老板要求：'+title,requestKey:key()},'fixture-owner') as any;
 expect(result.state).toBe('open');expect(result.version).toBe(1);return result;
};
const command=(who:DualActor,taskId:string,version:number,action:string,message:string,extra:Record<string,unknown>={})=>
 call(who,'coordination_dispatch',{taskId,expectedVersion:version,action,message,requestKey:key(),...extra});
const next=(who:DualActor,claim:boolean,connection=db)=>call(who,'work_next',{claim},connection);
const claim=async(who:DualActor,taskId:string)=>{
 const result=await next(who,true);
 expect(result.status).toBe('claimed');expect(result.next.taskId).toBe(taskId);
 expect(typeof result.next.leaseId).toBe('string');return result.next;
};
const submit=(who:DualActor,lease:any,reportMarkdown:string,requestKey=key())=>call(who,'task_submit',{taskId:lease.taskId,leaseId:lease.leaseId,reportMarkdown,requestKey});
const block=(who:DualActor,lease:any)=>call(who,'task_block',{taskId:lease.taskId,leaseId:lease.leaseId,reason:'合成阻塞：缺少隔离测试前置物料。',requestKey:key()});
const audit=async(filter:Record<string,unknown>)=>(await ownerAudit(db,filter) as any).events as any[];



run('会话停接：原定向单完整收尾、公共池与新派发硬拒、恢复、审计和授权隔离',async()=>{
 const tenant='fixture-company', me={kind:'owner',sub:'synthetic-owner',tenantId:tenant};
 const ca='cloud:'+a.sub, cb='cloud:'+b.sub, coordId='caller-fixture';
 const op='mcp.session_roster.set_draining';
 const set=(sid:string,on:boolean,why?:string,c=db)=>ownerSessionRoster(c,op,{sessionId:sid,draining:on,...(why?{drainReason:why}:{})},me,async()=>[]) as Promise<any>;
 const team=async(action:string,sid?:string,project?:string)=>coordinationTeam(db,c1,{action,coordinatorId:coordId,...(sid?{sessionId:sid}:{}),...(project?{project}:{})}) as Promise<any>;
 const fresh=async(title:string)=>call(c1,'coordination_create',{project:'alpha',title,message:title,requestKey:key()});
 await team('add',ca);await team('add',cb);
 const prior=await fresh('已指派待认领的合成任务');
 const args={taskId:prior.taskId,expectedVersion:1,action:'dispatch',message:'定向指令',executorSessionId:ca,requestKey:key()};
 expect(await call(c1,'coordination_dispatch',args)).toMatchObject({state:'queued',version:2});
 const old=await open(c1,'alpha','按主体设置的旧版任务');
 await command(c1,old.taskId,1,'dispatch','旧版定向指令',{executorSub:a.sub});
 const [changed,replay]=await Promise.all([set(ca,true,'quota_low'),set(ca,true,'quota_low',second)]);
 expect([changed.changed,replay.changed].sort()).toEqual([false,true]);
 expect(changed).toMatchObject({draining:true,drainReason:'quota_low',drainUpdatedBy:'synthetic-owner'});
 expect(changed.drainUpdatedAt).toBe(replay.drainUpdatedAt);
 await expect(ownerSessionRoster(db,op,{sessionId:ca,draining:false},{...me,tenantId:'unrelated-tenant'},async()=>[])).rejects.toMatchObject({code:'forbidden'});
 await expect(ownerSessionRoster(db,op,{sessionId:ca,draining:false},{...me,kind:'agent'},async()=>[])).rejects.toMatchObject({code:'forbidden'});
 await expect(set(ca,true,'not_a_reason')).rejects.toMatchObject({code:'invalid'});
 const rows=(await team('discover')).sessions;
 expect(rows.find((r:any)=>r.sessionId===ca)).toMatchObject({draining:true,drainReason:'quota_low',dispatchable:false});
 expect(rows.find((r:any)=>r.sessionId===cb)).toMatchObject({draining:false,dispatchable:true});
 expect((await team('recommend',undefined,'alpha')).sessions.map((r:any)=>r.sessionId)).not.toContain(ca);
 await expect(team('recommend',ca,'alpha')).rejects.toMatchObject({code:'executor_draining'});
 await expect(team('recommend',ca,'beta')).rejects.toMatchObject({code:'forbidden'});
 expect((await team('recommend',cb,'alpha')).sessions.map((r:any)=>r.sessionId)).toEqual([cb]);
 const nf=await fresh('禁止新派发'),legacy=await open(c1,'alpha','禁止按主体漏过');
 for(const [t,selector] of [[nf,{executorSessionId:ca}],[nf,{executorSub:a.sub}],[legacy,{executorSub:a.sub}]] as const){
   await expect(command(c1,t.taskId,1,'dispatch','不得下发',selector)).rejects.toMatchObject({code:'executor_draining'});
   expect((await audit({taskId:t.taskId})).map(x=>x.version)).toEqual([1]);
 }
 // Legitimate idempotent replay predates the new policy; it cannot duplicate a dispatch.
 expect(await call(c1,'coordination_dispatch',args)).toMatchObject({state:'queued',version:2});
 const oldLease=await claim(a,prior.taskId);
 const held=await next(a,true);expect(held.next.leaseId).toBe(oldLease.leaseId);
 expect(await command(c1,prior.taskId,oldLease.version,'nudge','同单催办')).toMatchObject({state:'claimed'});
 const blocked=await block(a,oldLease);expect(blocked.state).toBe('blocked');
 let current=await command(c1,prior.taskId,blocked.version,'supplement','补齐同一任务的材料');
 expect(current.state).toBe('queued');
 // The other already-directed legacy task may sort first.
 const first=await next(a,true);
 if(first.next.taskId===old.taskId){
   const r=await submit(a,first.next,'旧定向任务顺利完成');
   await command(c1,old.taskId,r.version,'accept','验收',{reportId:r.reportId});
 }
 const q=first.next.taskId===prior.taskId?first.next:await claim(a,prior.taskId);
 let report=await submit(a,q,'第一轮合成报告，等待协调回复。');
 for(const action of ['rework','next']){
   current=await command(c1,prior.taskId,report.version,action,'原工作继续',{reportId:report.reportId});
   expect(current.state).toBe('queued');
   report=await submit(a,await claim(a,prior.taskId),'更新后的同单报告。');
 }
 expect(await command(c1,prior.taskId,report.version,'accept','最终验收',{reportId:report.reportId})).toMatchObject({state:'done'});
 if(first.next.taskId!==old.taskId){
   const r=await submit(a,await claim(a,old.taskId),'旧定向任务顺利完成');
   await command(c1,old.taskId,r.version,'accept','验收',{reportId:r.reportId});
 }
 // Old subject-only unassigned pool remains open to other slots; no read/claim leakage.
 const p=await open(c1,'alpha','独立公共池任务');
 await command(c1,p.taskId,1,'dispatch','新的公共池任务');
 for(const take of [false,true])expect(await next(a,take)).toMatchObject({status:'idle',next:null});
 const rb=await submit(b,await claim(b,p.taskId),'另一会话认领了公共池任务。');await command(c1,p.taskId,rb.version,'accept','验收',{reportId:rb.reportId});
 // A team-bound pool also excludes the stopped slot from new event recipients.
 const p2=await fresh('新团队池任务');
 expect(await command(c1,p2.taskId,1,'dispatch','团队所有可接单成员')).toMatchObject({participantSessions:[cb]});
 const rb2=await submit(b,await claim(b,p2.taskId),'团队池只派给可用会话。');await command(c1,p2.taskId,rb2.version,'accept','验收',{reportId:rb2.reportId});
 expect(await set(ca,false)).toMatchObject({draining:false,drainReason:null,changed:true});
 expect(await set(ca,false)).toMatchObject({changed:false});
 expect((await team('discover')).sessions.find((r:any)=>r.sessionId===ca)).toMatchObject({dispatchable:true,draining:false});
 for(const t of [nf,legacy]){
   expect(await command(c1,t.taskId,1,'dispatch','恢复接新单',{executorSub:a.sub})).toMatchObject({state:'queued'});
   const r=await submit(a,await claim(a,t.taskId),'恢复后可以领取新任务。');await command(c1,t.taskId,r.version,'accept','验收',{reportId:r.reportId});
 }
 const [log]=await db.query<[any[]]>("SELECT draining,drainReason,actor FROM audit WHERE action='set_draining' AND tenantId=$t AND sessionId=$s;",{t:tenant,s:ca});
 expect(log).toHaveLength(2);expect(log.map(x=>x.draining).sort()).toEqual([false,true]);
 expect(log.every(x=>x.actor===me.sub)).toBe(true);
 await team('remove',ca);await team('remove',cb);
},90000);


run('停接仅影响一个逻辑槽：已登记 Paseo 与同一主体云会话独立',async()=>{
 const tenant='fixture-company',native='paseo:'+key(),cloud='cloud:'+a.sub,owner={kind:'owner',sub:'synthetic-owner',tenantId:tenant};
 const team=(action:string,sessionId:string)=>coordinationTeam(db,c1,{action,coordinatorId:'caller-fixture',sessionId});
 const roster=(action:string,input:Record<string,unknown>)=>ownerSessionRoster(db,'mcp.session_roster.'+action,input,owner,async()=>[]);
 await roster('register',{sessionId:native,runnerId:'drain-test-runner',executorSub:a.sub,projects:['alpha'],scopes:[scope],enabled:true});
 const [reg]=await registeredPaseoSessions(db,'drain-test-runner');
 await observePaseoSession(db,'drain-test-runner',reg!,{status:'ready',online:true,archived:false});
 await team('add',cloud);await team('add',native);
 const old=await open(c1,'alpha','原在途本机会话'),fresh=await open(c1,'alpha','同账号两个独立执行槽');
 await command(c1,old.taskId,1,'dispatch','待领取本机任务',{executorSessionId:native});
 const result=await roster('set_draining',{sessionId:native,draining:true});expect(result).toMatchObject({draining:true,drainReason:'manual'});
 await expect(command(c1,fresh.taskId,1,'dispatch','新本机任务',{executorSessionId:native})).rejects.toMatchObject({code:'executor_draining'});
 await expect(team('recommend',native)).rejects.toMatchObject({code:'executor_draining'});
 // No cross-slot deny: default selector by sub resolves to the *cloud* session.
 await command(c1,fresh.taskId,1,'dispatch','应走云会话',{executorSub:a.sub});
 const n=await call(a,'work_next',{claim:true,executorSessionId:native}),c=await claim(a,fresh.taskId);
 expect(n.next.taskId).toBe(old.taskId);expect(n.next.leaseId).not.toBe(c.leaseId);
 for(const l of [n.next,c]){
   const r=await submit(a,l,'两个逻辑槽独立完成合成测试。');
   await command(c1,r.taskId,r.version,'accept','通过',{reportId:r.reportId});
 }
 expect(await roster('set_draining',{sessionId:native,draining:false})).toMatchObject({changed:true,draining:false});
 expect((await team('recommend',native) as any).sessions.map((r:any)=>r.sessionId)).toEqual([native]);
 await team('remove',cloud);await team('remove',native);await roster('register',{sessionId:native,enabled:false});
},90000);

run('最终冲突诊断只含四个安全字段；真事务回滚、六次重试、幂等和权限保持不变',async()=>{
 const t=await open(c1,'alpha','diagnostic-fixture');
 const message='fixture-private-report-body', requestKey=key(), unexpectedAction='private-action-canary';
 const warn=spyOn(console,'warn').mockImplementation(()=>{});
 const line=(action:string,phase:string,attempts:number)=>[JSON.stringify({operation:'coordination_dispatch',action,phase,attempts})];
 const generic={code:'conflict',message:'状态或请求键已变化，请重读后再操作',details:undefined};
 try{
   await expect(command(c2,t.taskId,1,'accept',message)).rejects.toMatchObject({code:'forbidden'});
   expect(warn.mock.calls).toEqual([]);
   await expect(command(c1,t.taskId,9,'accept',message)).rejects.toMatchObject(generic);
   await expect(command(c1,t.taskId,1,'accept',message)).rejects.toMatchObject(generic);
   await expect(command(c1,t.taskId,1,unexpectedAction,message)).rejects.toMatchObject(generic);
   expect(warn.mock.calls).toEqual([line('accept','expected_version_mismatch',0),line('accept','reply_state_mismatch',0),line('unknown','unknown',0)]);
   warn.mockClear();
   const sent=await command(c1,t.taskId,1,'dispatch',message,{executorSub:a.sub,requestKey});
   expect(await command(c1,t.taskId,1,'dispatch',message,{executorSub:a.sub,requestKey})).toEqual(sent);
   expect(warn.mock.calls).toEqual([]);
   await expect(command(c1,t.taskId,1,'dispatch','different body',{executorSub:a.sub,requestKey})).rejects.toMatchObject(generic);
   const lease=await claim(a,t.taskId), report=await submit(a,lease,message);
   await expect(command(c1,t.taskId,report.version,'rework',message,{reportId:key()})).rejects.toMatchObject(generic);
   expect(warn.mock.calls).toEqual([line('dispatch','receipt_digest_mismatch',0),line('rework','reply_report_mismatch',0)]);
   warn.mockClear();
   // A synthetic unrelated occupant at the next audit key causes genuine fork transaction rollbacks.
   const ref=new RecordId('audit','dual:'+t.taskId+':'+String(report.version+1).padStart(10,'0'));
   await second.query("CREATE ONLY $ref SET kind='fixture_non_dispatch', detail=$secret;",{ref,secret:'fixture-private-storage-body'});
   const task=new RecordId('company_meta','dual:task:'+t.taskId), before=await db.select(task), history=await audit({taskId:t.taskId});
   const acceptKey=key(), accept=()=>command(c1,t.taskId,report.version,'accept',message,{reportId:report.reportId,requestKey:acceptKey});
   await expect(accept()).rejects.toMatchObject(generic);
   // Equality of the complete output excludes IDs, error/SQL, credentials, payloads and extra arguments.
   expect(warn.mock.calls).toEqual([line('accept','tx_duplicate_record',6)]);
   expect(await db.select(task)).toEqual(before);
   expect(await audit({taskId:t.taskId})).toEqual(history);
   await second.delete(ref);
   warn.mockClear();
   const done=await accept();
   expect(done.state).toBe('done');expect(done.version).toBe(report.version+1);
   expect(await accept()).toMatchObject({taskId:t.taskId,state:'done',version:done.version});
   expect(warn.mock.calls).toEqual([]);
 }finally{warn.mockRestore();}
},60000);

run('原子 claim 并发恰好一方取得指令；专属泳道、项目、未领取及第三方写入隔离',async()=>{
 const task=await open(c1,'alpha','race');
 const secret='fixture-race-instruction-18021';
 const dispatched=await command(c1,task.taskId,task.version,'dispatch',secret,{lane:'red'});
 expect(dispatched.version).toBeGreaterThan(task.version);
 for(const outsider of [d,e,f])expect((await next(outsider,true)).status).toBe('idle');
 const preview=await next(a,false);expect(JSON.stringify(preview)).not.toContain(secret);
 const [one,two]=await Promise.allSettled([next(a,true),next(b,true,second)]);
 const contenders=[{result:one,who:a},{result:two,who:b}];
 const winners=contenders.filter(x=>x.result.status==='fulfilled' && x.result.value.status==='claimed');
 expect(winners).toHaveLength(1);
 const won=winners[0]!;
 const lease=(won.result as PromiseFulfilledResult<any>).value.next;
 expect(lease.taskId).toBe(task.taskId);expect(JSON.stringify(lease)).toContain(secret);
 const lost=won.who===a?b:a;
 // Retry on an ordinary optimistic-conflict loss must not expose or change the winning lease.
 expect((await next(lost,true)).status).toBe('idle');
 await expect(submit(lost,lease,'合成报告：错误租约持有者不能交卷。')).rejects.toThrow();
 await expect(command(c2,task.taskId,lease.version,'accept','合成越权裁决')).rejects.toThrow();
 await expect(command(won.who,task.taskId,lease.version,'dispatch','合成执行者不能发自由指令')).rejects.toThrow();
 const requestKey=key();
 const report=await submit(won.who,lease,'合成验收报告：在隔离库完成并发，恰好单个认领。',requestKey);
 expect(report.state).toBe('awaiting_reply');expect(typeof report.reportId).toBe('string');
 const duplicate=await submit(won.who,lease,'合成验收报告：在隔离库完成并发，恰好单个认领。',requestKey);
 expect(duplicate).toEqual(report);
 await expect(command(c1,task.taskId,report.version,'accept','不允许裁决错误报告编号',{reportId:key()})).rejects.toThrow();
 const accepted=await command(c1,task.taskId,report.version,'accept','合成裁决：报告通过',{reportId:report.reportId});
 expect(accepted.state).toBe('done');
 const events=await audit({taskId:task.taskId});
 expect(events.length).toBeGreaterThanOrEqual(4);
 expect(JSON.stringify(events)).toContain(secret);
 expect(JSON.stringify(events).match(/合成验收报告：在隔离库完成并发，恰好单个认领。/g)).toHaveLength(1);
 expect((await audit({coordinatorSub:c1.sub})).some(x=>JSON.stringify(x).includes(task.taskId))).toBe(true);
 expect((await audit({executorSub:won.who.sub})).some(x=>JSON.stringify(x).includes(task.taskId))).toBe(true);
 expect((await audit({project:'alpha'})).some(x=>JSON.stringify(x).includes(task.taskId))).toBe(true);
 expect((await audit({project:'beta'})).some(x=>JSON.stringify(x).includes(task.taskId))).toBe(false);
 expect((await audit({coordinatorSub:c2.sub,taskId:task.taskId}))).toHaveLength(0);
},60000);

run('完整回复闭环：阻塞、补充、交卷、退回、重交、下一指令、最终通过；历史不覆写',async()=>{
 const task=await open(c1,'alpha','reply-chain');
 await command(c1,task.taskId,task.version,'dispatch','第一轮独立实施',{executorSub:a.sub,lane:'red'});
 expect((await next(b,true)).status).toBe('idle');
 const l1=await claim(a,task.taskId);
 const blocked=await block(a,l1);
 const supplemented=await command(c1,task.taskId,blocked.version,'supplement','补齐合成物料',{executorSub:a.sub});
 const l2=await claim(a,task.taskId);expect(l2.leaseId).not.toBe(l1.leaseId);
 expect(l2.version).toBeGreaterThanOrEqual(supplemented.version);
 await expect(submit(a,l1,'合成旧租约报告禁止迟到交卷')).rejects.toThrow();
 const report1=await submit(a,l2,'第一轮合成报告：仅完成部分验收。');
 expect(report1.state).toBe('awaiting_reply');
 const prefix=await audit({taskId:task.taskId});
 await expect(command(c1,task.taskId,report1.version,'rework','不可转给其他公司席位独立审查',{reportId:report1.reportId,executorSub:b.sub})).rejects.toThrow();
 const returned=await command(c1,task.taskId,report1.version,'rework','补足缺失的证据',{reportId:report1.reportId,executorSub:a.sub});
 const l3=await claim(a,task.taskId);expect(l3.version).toBeGreaterThanOrEqual(returned.version);
 const report2=await submit(a,l3,'第二轮合成报告：全部补测试通过。');
 await command(c1,task.taskId,report2.version,'next','下一条指令：复核上线入口',{reportId:report2.reportId,executorSub:a.sub});
 const l4=await claim(a,task.taskId);
 const report3=await submit(a,l4,'第三轮合成报告：上线入口核验完成。');
 const done=await command(c1,task.taskId,report3.version,'accept','合成裁决：任务通过',{reportId:report3.reportId});
 expect(done.state).toBe('done');
 const ownReceipts=(await next(a,false)).recentAcceptances??[];
 expect(ownReceipts.some((row:any)=>row.taskId===task.taskId && row.reportId===report3.reportId && row.message==='合成裁决：任务通过')).toBe(true);
 expect(JSON.stringify((await next(b,false)).recentAcceptances??[])).not.toContain(report3.reportId);
 const full=await audit({taskId:task.taskId});
 expect(full.length).toBeGreaterThan(prefix.length);
 for(const event of prefix)expect(full.some(x=>JSON.stringify(x)===JSON.stringify(event))).toBe(true);
 for(const snippet of ['第一轮独立实施','合成阻塞','补齐合成物料','第一轮合成报告','补足缺失的证据','第二轮合成报告','下一条指令','第三轮合成报告','合成裁决：任务通过'])expect(JSON.stringify(full)).toContain(snippet);
},60000);

run('指定执行者会话租约释放不波及其他会话，旧租约不可写，可重新认领',async()=>{
 const t1=await open(c1,'alpha','revoke-one');
 const t2=await open(c2,'alpha','keep-other');
 await command(c1,t1.taskId,t1.version,'dispatch','第一会话指令',{executorSub:a.sub,lane:'red'});
 await command(c2,t2.taskId,t2.version,'dispatch','旁路会话指令',{executorSub:d.sub,lane:'red'});
 const l1=await claim(a,t1.taskId),l2=await claim(d,t2.taskId);
 await releaseDualLeases(db,{kind:'session',id:a.sessionId,sub:a.sub});
 await expect(submit(a,l1,'合成撤销旧租约不得提交报告')).rejects.toThrow();
 const report2=await submit(d,l2,'旁路合成报告：未受另一会话撤销影响。');
 expect(report2.state).toBe('awaiting_reply');
 await command(c2,t2.taskId,report2.version,'accept','旁路报告通过',{reportId:report2.reportId});
 const fresh={...a,sessionId:a.sessionId+'-new'};
 const l3=await claim(fresh,t1.taskId);expect(l3.leaseId).not.toBe(l1.leaseId);
 const report3=await submit(fresh,l3,'重认领合成报告：新会话新租约有效。');
 expect(report3.state).toBe('awaiting_reply');
 await command(c1,t1.taskId,report3.version,'accept','新租约报告通过',{reportId:report3.reportId});
},60000);

run('独立连接模拟真实租约过期后再领取，早先持有者和旧代次均不能交卷',async()=>{
 const t=await open(c1,'alpha','expired-lease');
 await command(c1,t.taskId,t.version,'dispatch','合成可回收指令',{lane:'red'});
 const first=await claim(a,t.taskId);
 // Modify only the specific synthetic row in a fresh local test DB.
 const row=new RecordId('company_meta','dual:task:'+t.taskId);
 await second.query('UPDATE ONLY $row SET lease.expiresAt=1;',{row});
 await expect(submit(a,first,'合成过期租约不能完成迟到交卷。')).rejects.toThrow();
 const secondLease=await claim(b,t.taskId);
 expect(secondLease.leaseId).not.toBe(first.leaseId);
 expect(secondLease.version).toBeGreaterThan(first.version);
 await expect(submit(a,first,'合成过期的旧代次不能写入新投递。')).rejects.toThrow();
 const report=await submit(b,secondLease,'合成新代次报告：过期后可安全接管。');
 await command(c1,t.taskId,report.version,'accept','过期接管报告通过',{reportId:report.reportId});
 expect(JSON.stringify(await audit({taskId:t.taskId}))).toContain('合成新代次报告');
},60000);

run('同主体两个老板登记逻辑会话独立：默认云会话与 Paseo、单 OAuth 会话回收与全主体回收',async()=>{
 const tenant='fixture-company',native='paseo:'+crypto.randomUUID(),cloud='cloud:'+a.sub;
 const owner={kind:'owner',sub:'fixture-owner',tenantId:tenant};
 await ownerSessionRoster(db,'mcp.session_roster.register',{sessionId:native,runnerId:'fixture-runner',executorSub:a.sub,projects:['alpha'],scopes:[scope],enabled:true},owner,async()=>[]);
 const [registered]=await registeredPaseoSessions(db,'fixture-runner');
 expect(registered?.sessionId).toBe(native);
 await observePaseoSession(db,'fixture-runner',registered!,{status:'ready',online:true,archived:false,pendingCount:0});
 const team=(action:'add'|'remove',sessionId:string)=>coordinationTeam(db,c1,{action,coordinatorId:'caller-fixture',sessionId});
 await team('add',cloud);await team('add',native);
 const t1=await open(c1,'alpha','session-target-one');
 const t2=await open(c1,'alpha','session-target-two');
 await command(c1,t1.taskId,t1.version,'dispatch','第一会话待处理',{executorSub:a.sub,executorSessionId:cloud,lane:'red'});
 const firstLease=await claim(a,t1.taskId);
 await command(c1,t2.taskId,t2.version,'dispatch','同主体另一个会话待处理',{executorSub:a.sub,executorSessionId:native,lane:'red'});
 const sibling={...a,sessionId:a.sessionId+'-sibling'};
 const siblingResult=await call(sibling,'work_next',{claim:true,executorSessionId:native});
 expect(siblingResult.status).toBe('claimed');expect(siblingResult.next.taskId).toBe(t2.taskId);
 const siblingLease=siblingResult.next;
 expect(firstLease.executorSessionId).toBe(cloud);expect(siblingLease.executorSessionId).toBe(native);
 expect((await next(sibling,true)).status).toBe('busy'); // same subject but not another cloud execution slot
 await releaseDualLeases(db,{kind:'session',id:a.sessionId,sub:a.sub});
 await expect(submit(a,firstLease,'合成指定会话已回收，不可交卷')).rejects.toThrow();
 const kept=await call(sibling,'work_next',{claim:true,executorSessionId:native});
 expect(kept.next.taskId).toBe(t2.taskId);expect(kept.next.leaseId).toBe(siblingLease.leaseId);
 await releaseDualLeases(db,{kind:'sub',id:a.sub,sub:a.sub});
 await expect(submit(sibling,siblingLease,'合成全主体回收，其他会话租约不可交卷')).rejects.toThrow();
 const fresh={...a,sessionId:a.sessionId+'-fresh'};
 const claimed=await next(fresh,true);
 expect(claimed.status).toBe('claimed');expect(claimed.next.taskId).toBe(t1.taskId);expect(claimed.next.leaseId).not.toBe(firstLease.leaseId);
 const firstReport=await submit(fresh,claimed.next,'合成回收后激活新会话，完成一条报告。');
 await command(c1,claimed.next.taskId,firstReport.version,'accept','合成一条报告通过',{reportId:firstReport.reportId});
 const remaining=await call(fresh,'work_next',{claim:true,executorSessionId:native});
 expect(remaining.status).toBe('claimed');expect(remaining.next.taskId).toBe(t2.taskId);expect(remaining.next.leaseId).not.toBe(siblingLease.leaseId);
 const m=await submit(fresh,remaining.next,'合成回收后激活新会话，完成剩余报告。');
 await command(c1,remaining.next.taskId,m.version,'accept','合成剩余报告通过',{reportId:m.reportId});
 await team('remove',cloud);await team('remove',native);
 await ownerSessionRoster(db,'mcp.session_roster.register',{sessionId:native,enabled:false},owner,async()=>[]);
},60000);

run('到期周期回收不依赖后续领取；连续清扫只产生一个过期事件',async()=>{
 const t=await open(c1,'alpha','periodic-expire');
 await command(c1,t.taskId,t.version,'dispatch','等待自动过期的合成指令',{executorSub:a.sub,lane:'red'});
 const original=await claim(a,t.taskId);
 const record=new RecordId('company_meta','dual:task:'+t.taskId);
 await second.query('UPDATE ONLY $record SET lease.expiresAt=1;',{record});
 await expireDualLeases(db);
 const released=await db.select<{state:string;lease?:unknown;version:number}>(record);
 expect(released?.state).toBe('queued');expect(released?.lease).toBeUndefined();
 expect(released?.version).toBeGreaterThan(original.version);
 await expireDualLeases(second);
 expect((await audit({taskId:t.taskId})).filter(x=>x.action==='lease_expired')).toHaveLength(1);
 await expect(submit(a,original,'周期处理旧租约不能再交卷')).rejects.toThrow();
 const freshLease=await claim(a,t.taskId);
 expect(freshLease.leaseId).not.toBe(original.leaseId);
 const report=await submit(a,freshLease,'合成报告：自动回收后可以重新执行。');
 await command(c1,t.taskId,report.version,'accept','周期回收验证完成',{reportId:report.reportId});
},60000);

run('同主体同会话不同项目及泳道的并发认领不产生两个活动租约',async()=>{
 const t1=await open(c1,'alpha','same-session-alpha');
 const t2=await open(c3,'beta','same-session-beta');
 await command(c1,t1.taskId,t1.version,'dispatch','跨队列竞争指令：alpha/red',{executorSub:g.sub,lane:'red'});
 await command(c3,t2.taskId,t2.version,'dispatch','跨队列竞争指令：beta/blue',{executorSub:g.sub,lane:'blue'});
 const [one,two]=await Promise.allSettled([
  call(g,'work_next',{claim:true,project:'alpha',lane:'red'},db),
  call(g,'work_next',{claim:true,project:'beta',lane:'blue'},second),
 ]);
 const claimed=[one,two].flatMap(x=>x.status==='fulfilled' && x.value.status==='claimed'?[x.value.next]:[]);
 expect(claimed.length).toBeGreaterThanOrEqual(1);
 // Idempotent same-session calls may return the same existing lease rather than a second claim.
 expect(new Set(claimed.map(x=>x.leaseId)).size).toBe(1);
 const [rows]=await db.query<[Array<{taskId:string;lease:{id:string}}>]>(
  "SELECT taskId,lease FROM company_meta WHERE kind='dual_task' AND state='claimed' AND lease.sub=$sub AND lease.sid=$sid;",
  {sub:g.sub,sid:g.sessionId});
 expect(rows).toHaveLength(1);expect(rows[0]!.lease.id).toBe(claimed[0].leaseId);
 const winning=claimed[0], owner=winning.taskId===t1.taskId?c1:c3;
 const completed=await submit(g,winning,'合成报告：同时只允许一条活动租约。');
 await command(owner,winning.taskId,completed.version,'accept','第一条并发指令完成',{reportId:completed.reportId});
 const other=await next(g,true);
 expect(other.status).toBe('claimed');expect(other.next.taskId).not.toBe(winning.taskId);
 expect(other.next.leaseId).not.toBe(winning.leaseId);
 const done=await submit(g,other.next,'合成报告：第二条仅在第一条完成后领取。');
 await command(other.next.taskId===t1.taskId?c1:c3,other.next.taskId,done.version,'accept','第二条指令完成',{reportId:done.reportId});
},60000);

run('多场景执行者只认领当前场景；owner open 与定向派工均写授权屏障；收缩泳道拒旧租约和回执',async()=>{
 const [savedRows]=await db.query<[Array<{principals:any[]}>]>('SELECT principals FROM $row;',{row:MCP_PRINCIPALS_RECORD});
 const saved=savedRows[0]!.principals;
 const altCoord={...c3,scope:'product.ops' as const};
 const altExec={...g,scope:'product.ops' as const};
 const grant=(subject:string)=>db.select<{dualFence?:number}>(coordinationRecord('grant',subject));
 const set=(principals:any[])=>db.query('UPDATE ONLY $row SET principals=$principals;',{row:MCP_PRINCIPALS_RECORD,principals});
 const expanded=saved.map(p=>p.sub===g.sub?{...p,cloudAgent:{...p.cloudAgent,defaultScope:scope,allowedScopes:[scope,'product.ops']}}:
   p.sub===c3.sub?{...p,cloudAgent:{...p.cloudAgent,scope:'product.ops'}}:p);
 try{
   await set(expanded);
   await coordinationSeat(db,altCoord,{action:'open',scope:altCoord.scope,projects:altCoord.projects,coordinatorId:'alternate-fixture',requestKey:'second-scene'});
   const beforeOpen=Number((await grant(c3.sub))?.dualFence??0);
   const t=await legacyOwnerOpen(db,{coordinatorSub:c3.sub,coordinatorId:'alternate-fixture',project:'beta',scope:'product.ops',title:'multi scene',message:'isolated scene',requestKey:key()},'fixture-owner') as any;
   expect((await grant(c3.sub))?.dualFence).toBe(beforeOpen+1);
   const beforeTarget=Number((await grant(g.sub))?.dualFence??0);
   await command(altCoord,t.taskId,t.version,'dispatch','fixture-only alt scene',{coordinatorId:'alternate-fixture',executorSub:g.sub,lane:'blue'});
   expect((await grant(g.sub))?.dualFence).toBe(beforeTarget+1);
   expect((await call(g,'work_next',{claim:true,project:'beta'})).status).toBe('idle');
   const lease=await claim(altExec,t.taskId);
   const ref=new RecordId('company_meta','dual:task:'+t.taskId);
   await second.query('UPDATE ONLY $ref SET lease.expiresAt=time::unix(time::now())+40;',{ref});
   const original=(await second.select<any>(ref))!.lease.expiresAt;
   expect(await renewDualLease(second,g)).toBeUndefined();
   expect((await second.select<any>(ref))!.lease.expiresAt).toBe(original);

   await set(expanded.map(p=>p.sub===g.sub?{...p,cloudAgent:{...p.cloudAgent,lanes:['red']}}:p));
   expect((await next(altExec,true)).status).not.toBe('claimed');
   await expect(call(altExec,'work_next',{progressTaskId:t.taskId,leaseId:lease.leaseId,progressNote:'已收缩泳道，拒绝上报'})).rejects.toMatchObject({code:'lease_expired'});
   expect((await second.select<any>(ref))!.lease.expiresAt).toBe(original);
   await expect(submit(altExec,lease,'unauthorized old lease')).rejects.toMatchObject({code:'forbidden'});
   await set(expanded);
   expect((await renewDualLease(second,altExec))?.leaseId).toBe(lease.leaseId);
   expect((await second.select<any>(ref))!.lease.expiresAt).toBeGreaterThan(original+7100);
   const final=await submit(altExec,lease,'authorized fixture report');
   await command(altCoord,t.taskId,final.version,'accept','fixture acceptance',{coordinatorId:'alternate-fixture',reportId:final.reportId});
   await set(expanded.map(p=>p.sub===g.sub?{...p,cloudAgent:{...p.cloudAgent,lanes:['red']}}:p));
   expect(JSON.stringify(await next(altExec,false))).not.toContain('fixture acceptance');
 }finally{await set(saved);}
},60000);

run('自然续租与会话撤销竞争后必须释放，旧代次永远不能写入或续活',async()=>{
 const who={...a,sessionId:key()},t=await open(c1,'alpha','renew-revoke-race');
 await command(c1,t.taskId,t.version,'dispatch','合成撤销续租竞态',{executorSub:a.sub,lane:'red'});
 const lease=await claim(who,t.taskId),record=new RecordId('company_meta','dual:task:'+t.taskId);
 const fence=new RecordId('company_meta','mcp_agent_revoke:session:'+who.sessionId);
 try{
  const revocation=async()=>{
   await second.query("CREATE ONLY $f CONTENT {kind:'fixture_revoke',subject:$sub,state:'confirmed'};",{f:fence,sub:who.sub});
   await releaseDualLeases(second,{kind:'session',id:who.sessionId,sub:who.sub});
  };
  const results=await Promise.allSettled([renewDualLease(db,who),revocation()]);
  expect(results[1]!.status).toBe('fulfilled');
  const released=await db.select<any>(record);
  expect(released!.state).toBe('queued');expect(released!.lease).toBeUndefined();
  await expect(renewDualLease(db,who)).rejects.toMatchObject({code:'forbidden'});
  await expect(call(who,'work_next',{progressTaskId:t.taskId,leaseId:lease.leaseId,progressNote:'撤销后旧会话不得上报'})).rejects.toMatchObject({code:'forbidden'});
  const fresh={...a,sessionId:key()},newLease=await claim(fresh,t.taskId);
  expect(newLease.leaseId).not.toBe(lease.leaseId);
  const before=await db.select<any>(record);
  await expect(renewDualLease(db,who)).rejects.toMatchObject({code:'forbidden'});
  expect((await db.select<any>(record))!.lease).toEqual(before!.lease);
  const report=await submit(fresh,newLease,'合成竞态验收报告；撤销后仅新会话有权交卷。');
  await command(c1,t.taskId,report.version,'accept','合成竞态验收通过',{reportId:report.reportId});
 }finally{await db.delete(fence);}
},60000);

run('Stage2：新老板工单首派强绑定、团队快照团外拒绝、成员迁移不泄露与实际亲和度',async()=>{
 const A='cloud:'+a.sub,B='cloud:'+b.sub,tenant='fixture-company';
 const team=(who:DualActor,action:string,sessionId?:string)=>coordinationTeam(db,who,{action,coordinatorId:'caller-fixture',...(sessionId?{sessionId}:{})});
 const fresh=await ownerOpen(db,{coordinatorSub:c1.sub,coordinatorId:'caller-fixture',project:'alpha',title:'新的老板任务',message:'真实合成派工团队校验',requestKey:key()},'fixture-owner') as any;
 const ref=new RecordId('company_meta','dual:task:'+fresh.taskId);
 expect(await db.select<any>(ref)).toMatchObject({teamBindingRequired:true,state:'open',version:1});
 await expect(command(c1,fresh.taskId,1,'dispatch','默认团队空的任务')).rejects.toMatchObject({code:'forbidden'});
 await expect(command(c1,fresh.taskId,1,'dispatch','团外目标',{executorSessionId:A})).rejects.toMatchObject({code:'forbidden'});
 await expect(call(c1,'coordination_create',{project:'alpha',title:'团外不得加入',message:'非成员',participantSessions:[A],requestKey:key()})).rejects.toMatchObject({code:'forbidden'});
 expect(await db.select<any>(ref)).toMatchObject({state:'open',version:1});
 await team(c1,'add',A);await team(c1,'add',B);
 const subset=await call(c1,'coordination_create',{project:'alpha',title:'严格子集任务',message:'共享工作台',participantSessions:[A],requestKey:key()});
 expect(subset.participantSessions).toEqual([A]);
 await expect(command(c1,subset.taskId,subset.version,'dispatch','本席成员不在该任务快照',{executorSessionId:B})).rejects.toMatchObject({code:'forbidden'});
 const set=await command(c1,fresh.taskId,1,'dispatch','排队中的项目任务，不泄露任务正文 canary-185-stage2',{modules:['src/runner'],taskType:'bugfix'});
 expect(set.participantSessions).toEqual([A,B].sort());
 await team(c1,'remove',B);await team(c2,'add',B);
 expect((await next(b,true)).status).toBe('idle');
 const lease=await claim(a,fresh.taskId);expect(lease.executorSessionId).toBe(A);
 const report=await call(a,'task_submit',{taskId:lease.taskId,leaseId:lease.leaseId,reportMarkdown:'合成可核验测试报告',touchedModules:['src/runner/native.ts'],requestKey:key()});
 const reworked=await command(c1,fresh.taskId,report.version,'rework','补一处测试说明',{reportId:report.reportId,modules:['src/runner'],taskType:'bugfix'});
 expect(reworked.executorSessionId).toBe(A);
 const retry=await claim(a,fresh.taskId);
 const final=await submit(a,retry,'合成返工通过报告');
 await command(c1,fresh.taskId,final.version,'accept','合成任务验收通过',{reportId:final.reportId});
 const stored=(await db.select<any>(ref))!;expect(stored.affinity).toMatchObject({reworkCount:1,modules:['src/runner'],touchedModules:['src/runner/native.ts']});
 expect(stored.affinity.startedAt).toBeTruthy();expect(stored.affinity.completedAt).toBeTruthy();
 expect(JSON.stringify(stored.affinity)).not.toContain('canary-185-stage2');
 const recommended=await coordinationTeam(db,c1,{action:'recommend',coordinatorId:'caller-fixture',project:'alpha',modules:['src/runner'],taskType:'bugfix'});
 expect(recommended.sessions).toHaveLength(1);expect((recommended.sessions as any[])[0].sessionId).toBe(A);
 expect(JSON.stringify(recommended)).not.toContain('canary-185-stage2');
 const dispatch=await command(c1,subset.taskId,subset.version,'dispatch','严格子集接着验证',{executorSessionId:A});
 expect(dispatch.executorSessionId).toBe(A);const last=await claim(a,subset.taskId);const submitted=await submit(a,last,'验收子集任务完成');
 await command(c1,subset.taskId,submitted.version,'accept','子集完成',{reportId:submitted.reportId});
 await team(c1,'remove',A);await team(c2,'remove',B);
},60000);
