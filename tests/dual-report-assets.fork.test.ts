import { coordinationSeat } from '../src/dual-seats.ts';
/**
 * Phase one: exercise the actual company SurrealDB fork, including independent connections.
 * Nothing connects to production; all identities, projects, messages and lease proofs are synthetic.
 * RUN_COORDINATION_FORK_TESTS=1 SCK_TEST_SURREAL_BIN=<fork> bun test tests/dual-queue.fork.test.ts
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
import { reserveReportAssets,prepareReportAssets,sweepReportAssets,renderReportAssets } from '../src/dual-report-assets.ts';
import type {ReportStore} from '../src/r2-report-store.ts';
import { dualCall, ownerOpen, ownerAudit, releaseDualLeases, expireDualLeases, type DualActor } from '../src/dual-queue.ts';

const enabled = process.env.RUN_COORDINATION_FORK_TESTS === '1';
const run = test.skipIf(!enabled);
const rootPass = 'dual-queue-fork-fixture-only';
const NS = 'dual_asset_fixture';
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
const open=async(who:DualActor, project:string, title:string)=>{
 const result=await ownerOpen(db,{coordinatorSub:who.sub,coordinatorId:'caller-fixture',project,title,message:'合成老板要求：'+title,requestKey:key()},'fixture-owner') as any;
 // Model pre-Stage2 in-flight report tasks, retaining their legacy caller and
 // pool flow so existing report/lease assertions are not weakened or rewritten.
 await db.query('UPDATE ONLY $ref UNSET teamBindingRequired;',{ref:new RecordId('company_meta','dual:task:'+result.taskId)});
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


const objects=new Map<string,{sizeBytes:number;contentType:string}>();
const removed:string[]=[];
const store:ReportStore={maxBytes:8*1048576,async preparePut(k){return {uploadUrl:'https://fixture.invalid/'+k,headers:{}}},async head(k){return objects.get(k)??null},async remove(k){objects.delete(k);removed.push(k)},async getUrl(k){return 'https://fixture.invalid/download/'+k}};
const spec={filename:'proof.png',contentType:'image/png',sizeBytes:1024,sha256:'1'.repeat(64)};
run('真实公司 fork：并发预留、lease 隔离、幂等、HEAD 失败与报告激活、LRU 正文保留',async()=>{
 const task=await open(c1,'alpha','R2'); await command(c1,task.taskId,task.version,'dispatch','图文合成验收',{executorSub:a.sub});
 const lease=await claim(a,task.taskId);
 const actor={...a,tenantId:'fixture-company'}, other={...b,tenantId:'fixture-company'};
 const input={taskId:lease.taskId,leaseId:lease.leaseId,requestKey:key(),files:[spec]};
 await expect(reserveReportAssets(db,other,input,store)).rejects.toThrow();
 const r=await reserveReportAssets(db,actor,input,store);
 expect(r.assets.length).toBe(1);
 const id=r.assets[0]!.assetId,object='reports/v1/'+task.taskId+'/'+id;
 const same=await reserveReportAssets(second,actor,input,store);
 expect(same.assets[0]!.assetId).toBe(id);
 const md='原文 ![合成](asset://'+id+')';
 const params={reportMarkdown:md,assetIds:[id]};
 const submitArgs={...params,taskId:task.taskId,leaseId:lease.leaseId,requestKey:key()};
 await expect(dualCall(db,a,'task_submit',submitArgs,store)).rejects.toThrow();
 expect((await db.select<any>(new RecordId('company_meta','dual:task:'+task.taskId)))?.state).toBe('claimed');
 objects.set(object,{sizeBytes:1024,contentType:'image/png'});
 const submitted=await dualCall(db,a,'task_submit',submitArgs,store);
 const reportId=submitted.reportId as string;expect(submitted.state).toBe('awaiting_reply');
 expect(await dualCall(db,a,'task_submit',submitArgs,store)).toEqual(submitted);
 const index=new RecordId('company_meta','dual:asset:'+id);
 expect((await db.select<any>(index))?.state).toBe('active');
 const original={action:'report',taskId:task.taskId,reportId,message:md,assetIds:[id]};
 const rendered=(await ownerAudit(db,{taskId:task.taskId},store)).events.filter(x=>x.action==='report');
 const [raw]=await db.query<[any[]]>("SELECT message FROM audit WHERE kind='dual_event' AND action='report' AND taskId=$task",{task:task.taskId});
 expect(raw[0]?.message).toBe(md);
 expect(rendered[0]!.message).toContain('https://fixture.invalid/download/');
 expect(original.message).toBe(md);
 await db.query('UPDATE ONLY $i SET uploadUntil=1,readUntil=1;',{i:index});
 const protectedSweep=await sweepReportAssets(db,store,1,true);
 expect(protectedSweep.evicted).toBe(0);
 expect((await command(c1,task.taskId,Number(submitted.version),'accept','合成通过',{reportId})).state).toBe('done');
 const swept=await sweepReportAssets(db,store,1,true);
 expect(swept.evicted).toBe(1);
 expect(removed).toContain(object);
 expect((await renderReportAssets(db,[original],store))[0]!.message).toContain('图片已淘汰');
 expect(original.message).toBe(md);
},30000);

run('并发分批与累计配额、未过期 pending 安全、上游删除失败保留容量',async()=>{
 const task=await open(c1,'alpha','capacity');await command(c1,task.taskId,task.version,'dispatch','容量测试',{executorSub:a.sub});const lease=await claim(a,task.taskId);
 const actor={...a,tenantId:'fixture-company'}, batch=Array.from({length:6},(_,i)=>({...spec,filename:'image'+i+'.png',sizeBytes:1048576}));
 const input={taskId:task.taskId,leaseId:lease.leaseId,files:batch};
 const moreStore={...store,maxBytes:12*1048576};
 const r=await Promise.allSettled([reserveReportAssets(db,actor,{...input,requestKey:key()},moreStore),reserveReportAssets(second,actor,{...input,requestKey:key()},moreStore)]);
 const successes=r.filter(x=>x.status==='fulfilled');expect(successes.length).toBe(1);
 const ok=successes[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveReportAssets>>>;
 const [pendingRows]=await db.query<[any[]]>("SELECT * FROM company_meta:⟨dual:asset:⟩..⟨dual:asset;⟩ WHERE kind='dual_asset' AND taskId=$tid AND state='pending';",{tid:task.taskId});
 expect(pendingRows.length).toBe(6);
 await expect(reserveReportAssets(db,actor,{...input,requestKey:key()},moreStore)).rejects.toThrow();
 const before=removed.length;expect((await sweepReportAssets(db,moreStore,1,true)).pending).toBe(0);expect(removed.length).toBe(before);
 for(const x of ok.value.assets)await db.query('UPDATE ONLY $i SET uploadUntil=1;',{i:new RecordId('company_meta','dual:asset:'+x.assetId)});
 const failed=await sweepReportAssets(db,{...moreStore,remove:async()=>{throw Error('synthetic delete failed')}},1,true);
 expect(failed.bytes).toBe(6*1048576);expect(failed.pending).toBe(0);expect(failed.protectedOrFailed).toBe(true);
 const successful=await sweepReportAssets(db,moreStore,1,true);expect(successful.bytes).toBe(0);expect(successful.pending).toBe(6);
},30000);
run('LRU 顺序、读取保护窗口与容量压力的持续标记',async()=>{
 const ids:string[]=[],taskIds:string[]=[],keys:string[]=[];const actor={...b,tenantId:'fixture-company'};
 for(let n=0;n<3;n++){
 const t=await open(c1,'alpha','LRU '+n);await command(c1,t.taskId,t.version,'dispatch','图文',{executorSub:b.sub});const l=await claim(b,t.taskId);
 const reservation=await reserveReportAssets(db,actor,{taskId:t.taskId,leaseId:l.leaseId,requestKey:key(),files:[spec]},store);
 const id=reservation.assets[0]!.assetId,k='reports/v1/'+t.taskId+'/'+id;ids.push(id);keys.push(k);taskIds.push(t.taskId);objects.set(k,{sizeBytes:1024,contentType:'image/png'});
 const report=await dualCall(db,b,'task_submit',{taskId:t.taskId,leaseId:l.leaseId,requestKey:key(),reportMarkdown:'证明 ![图](asset://'+id+')',assetIds:[id]},store);
 await command(c1,t.taskId,Number(report.version),'accept','通过',{reportId:report.reportId});
 await db.query('UPDATE ONLY $id SET uploadUntil=1,lastAccessedAt=$at,readUntil=1;',{id:new RecordId('company_meta','dual:asset:'+id),at:100+n});
 }
 await ownerAudit(db,{taskId:taskIds[1]},store); // protects the middle image and refreshes its access moment
 const begin=removed.length;const pressure=await sweepReportAssets(db,store,2500,true);
 expect(pressure.evicted).toBe(2);expect(removed.slice(begin)).toEqual([keys[0],keys[2]]);
 expect((await db.select<any>(new RecordId('company_meta','dual:asset:'+ids[1])))?.state).toBe('active');
 const noSpace=await sweepReportAssets(db,store,1200,true);expect(noSpace.protectedOrFailed).toBe(true);expect(noSpace.bytes).toBe(1024);
 const locked=await db.select<any>(new RecordId('company_meta','dual:asset-lock'));expect(locked?.reclaimRequested).toBe(true);
 await db.query('UPDATE ONLY $r SET readUntil=1;',{r:new RecordId('company_meta','dual:asset:'+ids[1])});
 const resume=await sweepReportAssets(db,store,1200,false);expect(resume.evicted).toBe(1);expect(resume.bytes).toBe(0);
 expect((await db.select<any>(new RecordId('company_meta','dual:asset-lock')))?.reclaimRequested).toBe(false);
},30000);
run('正常 prepare 在有效自有租约内自动清理过期 pending，未过期和无权请求安全',async()=>{
 const t=await open(c1,'alpha','request cleanup');await command(c1,t.taskId,t.version,'dispatch','请求时清理',{executorSub:b.sub});const l=await claim(b,t.taskId);
 const actor={...b,tenantId:'fixture-company'},input={taskId:t.taskId,leaseId:l.leaseId,files:[spec,spec],requestKey:key()};
 const first=await reserveReportAssets(db,actor,input,store);const expired=first.assets[0]!.assetId,live=first.assets[1]!.assetId;
 const expiredKey='reports/v1/'+t.taskId+'/'+expired;
 objects.set(expiredKey,{sizeBytes:1024,contentType:'image/png'});
 await db.query('UPDATE ONLY $r SET uploadUntil=1;',{r:new RecordId('company_meta','dual:asset:'+expired)});
 const before=removed.length;
 await expect(reserveReportAssets(db,{...a,tenantId:'fixture-company'},{...input,requestKey:key()},store)).rejects.toThrow();
 expect(removed.length).toBe(before);
 const third=await reserveReportAssets(db,actor,{...input,files:[spec],requestKey:key()},store);
 expect(removed.slice(before)).toEqual([expiredKey]);
 expect((await db.select<any>(new RecordId('company_meta','dual:asset:'+live)))?.state).toBe('pending');
 expect((await db.select<any>(new RecordId('company_meta','dual:asset:'+expired)))?.state).toBe('evicted');
 expect(third.assets).toHaveLength(1);
 await expect(reserveReportAssets(db,actor,input,store)).rejects.toThrow();
 await db.query('UPDATE ONLY $r SET uploadUntil=1;',{r:new RecordId('company_meta','dual:asset:'+live)});
 await db.query('UPDATE ONLY $r SET uploadUntil=1;',{r:new RecordId('company_meta','dual:asset:'+third.assets[0]!.assetId)});
 // Leave the task without pictures, a later authorized prepare will continue cleanup.
 const report=await dualCall(db,b,'task_submit',{taskId:t.taskId,leaseId:l.leaseId,requestKey:key(),reportMarkdown:'文字报告仍然可以提交'},store);
 expect(report.state).toBe('awaiting_reply');await command(c1,t.taskId,Number(report.version),'accept','通过',{reportId:report.reportId});
},30000);
run('正常 submit 触发低水位回收，保护图造成不足仍保留文字，后续 prepare 自动继续',async()=>{
 const actor={...b,tenantId:'fixture-company'}, tiny={...store,maxBytes:2048};
 const prepare=async(title:string)=>{
 const t=await open(c1,'alpha',title);await command(c1,t.taskId,t.version,'dispatch','回收验收',{executorSub:b.sub});const l=await claim(b,t.taskId);
 const rr=await reserveReportAssets(db,actor,{taskId:t.taskId,leaseId:l.leaseId,files:[spec],requestKey:key()},tiny);
 const id=rr.assets[0]!.assetId,k='reports/v1/'+t.taskId+'/'+id;objects.set(k,{sizeBytes:1024,contentType:'image/png'});
 return {t,l,id,k};};
 const submitOne=async(r:Awaited<ReturnType<typeof prepare>>)=>dualCall(db,b,'task_submit',{taskId:r.t.taskId,leaseId:r.l.leaseId,requestKey:key(),reportMarkdown:'证明 ![图](asset://'+r.id+')',assetIds:[r.id]},tiny);
 const old=await prepare('老图'),first=await submitOne(old);await command(c1,old.t.taskId,Number(first.version),'accept','通过',{reportId:first.reportId});
 const fresh=await prepare('新图');const before=removed.length;const second=await submitOne(fresh);
 expect(second.state).toBe('awaiting_reply');expect(removed.length).toBe(before); // old upload window, new report unreviewed
 expect((await db.select<any>(new RecordId('company_meta','dual:asset-lock')))?.reclaimRequested).toBe(true);
 const [raw]=await db.query<[any[]]>("SELECT message FROM audit WHERE kind='dual_event' AND action='report' AND taskId=$task",{task:fresh.t.taskId});expect(raw[0]?.message).toContain('asset://'+fresh.id);
 await db.query('UPDATE ONLY $r SET uploadUntil=1;',{r:new RecordId('company_meta','dual:asset:'+old.id)});
 const third=await prepare('后续请求');expect(removed.slice(before)).toEqual([old.k]);
 expect((await db.select<any>(new RecordId('company_meta','dual:asset:'+fresh.id)))?.state).toBe('active');expect(third.id).not.toBe(old.id);
 await command(c1,fresh.t.taskId,Number(second.version),'accept','通过',{reportId:second.reportId});
 await db.query('UPDATE ONLY $r SET uploadUntil=1;',{r:new RecordId('company_meta','dual:asset:'+fresh.id)});
 const beforeSubmit=removed.length;const thirdReport=await submitOne(third);
 expect(thirdReport.state).toBe('awaiting_reply');expect(removed.slice(beforeSubmit)).toEqual([fresh.k]);
 expect((await db.select<any>(new RecordId('company_meta','dual:asset-lock')))?.reclaimRequested).toBe(false);
},30000);
