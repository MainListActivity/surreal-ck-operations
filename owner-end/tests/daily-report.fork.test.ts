/** Real company fork, domain facts/revisions and authenticated HTTP owner/MCP routes.
 * Every identity, event, secret marker and credential here is synthetic. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,type Surreal} from 'surrealdb';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {dailyReport,dailyReportHint,ownerDailyReport,requestDailyReport} from '../../src/daily-report.ts';
import {sha256Hex} from '../../src/sha256.ts';
import {dualSeatRecord} from '../../src/dual-seats.ts';
import {dualCall,type DualActor} from '../../src/dual-queue.ts';
import worker from '../src/worker.ts';
import type {Env} from '../src/env.ts';

const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
const tenant='daily-report-fixture', ns='daily_report_fixture',scope='product.iterate' as const;
const issuer='https://daily-report-idp.fixture.invalid/t/company';
const coordinator: DualActor={identity:'coordinator',coordinatorId:'thread_alpha',sub:'daily-coordinator-alpha-sub',sessionId:'coord-alpha-sid',projects:['alpha'],scope};
const other: DualActor={identity:'coordinator',coordinatorId:'session_beta',sub:'daily-coordinator-beta-sub',sessionId:'coord-beta-sid',projects:['beta','alpha'],scope};
const executor: DualActor={identity:'executor',sub:'daily-executor-alpha-sub',sessionId:'executor-alpha-sid',projects:['alpha'],scope};
let company:CompanyDatabase, proc:ReturnType<typeof Bun.spawn>,dir:string,origin:string,jwks:ReturnType<typeof Bun.serve>,server:ReturnType<typeof Bun.serve>,priv:CryptoKey;
const password='daily-fork-synthetic-root-only';
const sessions=new Map<string,string>();
let originalFetch:typeof fetch;
async function seedSeat(a:DualActor){
  const coordinatorId=a.coordinatorId!,at=new Date().toISOString();
  await company.db.query('CREATE ONLY $r CONTENT $s;', {r:dualSeatRecord(tenant,a.sub,coordinatorId),s:{
    kind:'dual_seat',tenantId:tenant,coordinatorSub:a.sub,coordinatorId,projects:a.projects,scope:a.scope,state:'active',createdAt:at,updatedAt:at,revision:1}});
}

async function credentials(sub:string,owner=false,sid?:string,scopes:readonly string[]=[scope]){
  const auth=await new SignJWT({sub,scope:owner?'openid':['openid',...scopes].join(' '),ac:owner?'owner':'agent',rl:owner?['Owner']:[],ns,db:'main',client_id:'fixture-daily'})
    .setIssuer(issuer).setAudience(owner?'company':origin+'/api/mcp').setProtectedHeader({alg:'RS256',kid:'daily-fixture-key'})
    .setIssuedAt().setExpirationTime('15m').setJti(crypto.randomUUID()).sign(priv);
  if(sid)sessions.set(auth,sid);return auth;
}
beforeAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 installNodeHost();dir=mkdtempSync(join(tmpdir(),'daily-report-fork-'));
 const reservation=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});const port=reservation.port!;reservation.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break}}catch{}await Bun.sleep(40);}
 if(!ready)throw Error('fixture fork unavailable');
 const dburl='ws://127.0.0.1:'+port+'/rpc';
 company=new CompanyDatabase({url:dburl,rootUser:'root',rootPassword:password,namespace:ns,database:'main'});
 await company.connect();await company.db.use({namespace:ns,database:'main'});await company.bootstrap();
 for(const actor of [coordinator,other,executor])await company.db.query('CREATE ONLY $r CONTENT $g;',{r:coordinationRecord('grant',actor.sub),g:{subject:actor.sub,enabled:true,projects:actor.projects,tasks:[],roles:['engineering'],codeProjects:actor.projects}});
 await company.db.query('UPSERT ONLY $r SET principals=$ps;',{r:MCP_PRINCIPALS_RECORD,ps:[coordinator,other,executor].map((actor,i)=>({sub:actor.sub,label:['协调甲','协调乙','执行甲'][i],providers:[actor.identity==='coordinator'?'company-coordinator':'cloud-agent'],enabled:true,cloudAgent:{identityKey:'person-'+i,tenantId:tenant,scope,identity:actor.identity}}))});
 await seedSeat(coordinator);await seedSeat(other);
 const kp=await generateKeyPair('RS256',{extractable:true});priv=kp.privateKey;
 jwks=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async()=>Response.json({keys:[{...await exportJWK(kp.publicKey),kid:'daily-fixture-key',alg:'RS256',use:'sig'}]})});
 originalFetch=globalThis.fetch;globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const req=new Request(input,init),url=new URL(req.url);
  if(url.hostname!=='daily-report-idp.fixture.invalid')return originalFetch(input,init);
  if(url.pathname.endsWith('/introspect')){
    const sid=sessions.get(String((await req.formData()).get('token')));
    return Response.json(sid?{active:true,session_id:sid}:{active:false});
  }
  return Response.json({error:'fixture only'},{status:404});
 }) as typeof fetch;
 const env={ASSETS:{fetch:async()=>new Response('asset')},IDP_ISSUER:issuer,IDP_JWKS_URL:'http://127.0.0.1:'+jwks.port+'/jwks.json',IDP_TENANT_ID:tenant,
  CONSOLE_CLIENT_ID:'fixture-console',GATEWAY_CLIENT_ID:'daily-fixture-gateway',GATEWAY_CLIENT_SECRET:'daily-fixture-only',COMPANY_DB_URL:dburl,COMPANY_NS:ns,COMPANY_DB:'main',
  DEV_DB_ROOT_USER:'root',DEV_DB_ROOT_PASS:password,OWNER_SUBJECTS:'daily-owner'} as Env;
 server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:req=>worker.fetch(req,env)});origin='http://127.0.0.1:'+server.port;
 for(const project of ['alpha','beta'])await company.db.query("UPSERT ONLY $p CONTENT {name:$name,repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',project),name:project});
},90000);
afterAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 if(originalFetch)globalThis.fetch=originalFetch;
 server?.stop(true);jwks?.stop(true);await company?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
 if(dir)rmSync(dir,{recursive:true,force:true});
});
async function cloud(input:unknown,subject='daily-owner',command='mcp.daily_report.list'){
  const headers:Record<string,string>={'content-type':'application/json'};
  if(subject)headers.authorization='Bearer '+await credentials(subject,true);
  const response=await fetch(origin+'/api/cmd',{method:'POST',headers,body:JSON.stringify({command,input})});
  return {status:response.status,body:await response.json() as any,type:response.headers.get('content-type')};
}
async function rpc(actor:DualActor,method:string,params?:any){
  if(method==='tools/call'&&actor.identity==='coordinator'&&['daily_report','coordination_dispatch','coordination_task','coordination_progress','coordination_create','work_next'].includes(params?.name))
    params={...params,arguments:{coordinatorId:actor.coordinatorId,...params.arguments}};
  const response=await fetch(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+await credentials(actor.sub,false,actor.sessionId,actor.seatScopes??[actor.scope]),
    'content-type':'application/json',accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  return {status:response.status,body:await response.json() as any};
}
const d=async(actor:DualActor,args:Record<string,unknown>)=>await dailyReport(company.db,actor,{coordinatorId:actor.coordinatorId,...args}) as any;
const event=async(actor:DualActor,tid:string,v:number,action:string,at:string)=>{
  const key=tid+':'+String(v).padStart(10,'0'),r=new RecordId('audit','dual:'+key);
  await company.db.query('CREATE ONLY $r CONTENT $row;', {r,row:{kind:'dual_event',eventKey:key,taskId:tid,version:v,action,at,project:actor.projects[0],coordinatorSub:actor.sub,coordinatorId:actor.coordinatorId,scope:actor.scope,tenantId:tenant,message:'历史原文不能进入事实摘要'}});
};
const task=async(actor:DualActor,tid:string,state:string,v:number,additional:Record<string,unknown>={})=>{
 await company.db.query('CREATE ONLY $r CONTENT $body; UPDATE ONLY $r SET updatedAt=time::now(),stateEnteredAt=time::now()-3h;',{
  r:new RecordId('company_meta','dual:task:'+tid),body:{kind:'dual_task',taskId:tid,title:'任务 '+tid,project:actor.projects[0],coordinatorSub:actor.sub,coordinatorId:actor.coordinatorId,scope:actor.scope,tenantId:tenant,
    state,version:v,...additional}});
};

run('真实公司 fork：当日报真实动作与当前状态、时区夏令时、跨身份拒绝、进度摘要且正文和凭证不外流',async()=>{
 const tid='daily-boundary-main',active='daily-heartbeat-case',foreign='daily-beta-hidden';
 await task(coordinator,tid,'queued',6,{lastExecutor:executor.sub});
 await task(coordinator,active,'claimed',2,{lease:{id:'private-lease-marker',sid:executor.sessionId,sub:executor.sub,expiresAt:Math.floor(Date.now()/1000)+7200}});
 await company.db.query('CREATE ONLY $r CONTENT $body;',{r:new RecordId('company_meta','dual:activity:'+active),body:{kind:'dual_activity',taskId:active,leaseId:'private-lease-marker',executorSub:executor.sub,lastHeartbeatAt:'2026-03-08T08:00:00.000Z',progressNote:'CI 进行中'}});
 await event(coordinator,tid,1,'owner_open','2026-03-08T04:59:59.999Z');
 await event(coordinator,tid,2,'coordinator_open','2026-03-08T05:00:00.000Z');
 await event(coordinator,tid,3,'dispatch','2026-03-08T06:00:00.000Z');
 await event(coordinator,tid,4,'block','2026-03-09T03:59:59.999Z');
 await event(coordinator,tid,5,'lease_expired','2026-03-09T03:59:59.999Z');
 await event(coordinator,tid,6,'accept','2026-03-09T04:00:00.000Z');
 await event(coordinator,active,1,'owner_open','2026-03-08T08:00:00.000Z');
 await event(coordinator,active,2,'claim','2026-03-08T08:00:00.000Z');
 await task(other,foreign,'blocked',1);await event(other,foreign,1,'block','2026-03-08T07:00:00.000Z');
 const legacy='daily-old-queue',unknown='daily-no-queue-time';
 await task(coordinator,legacy,'queued',1);await task(coordinator,unknown,'queued',1);
 for(const taskId of [legacy,unknown])await company.db.query('UPDATE ONLY $r UNSET stateEnteredAt;',{r:new RecordId('company_meta','dual:task:'+taskId)});
 await event(coordinator,legacy,1,'dispatch','2026-01-08T07:00:00.000Z');
 const facts=await d(coordinator,{action:'collect',date:'2026-03-08',windowMode:'calendar_day',timezone:'America/New_York',project:'alpha'});
 expect(facts.start).toBe('2026-03-08T05:00:00.000Z');expect(facts.end).toBe('2026-03-09T04:00:00.000Z');
 expect(facts.stats).toMatchObject({created:2,dispatched:1,claimed:1,blocked:1,done:0,lease_expired:1,stale_queued:2});
 expect(facts.stateCounts).toMatchObject({queued:3,claimed:1});expect(facts.staleQueuedUnknown).toBe(1);
 expect(facts.tasks.find((t:any)=>t.taskId===tid)).toMatchObject({state:'queued',version:6,blockCount:1,latestAction:'accept'});
 expect(facts.tasks.find((t:any)=>t.taskId===tid).queuedSeconds).toBeGreaterThan(7200);
 expect(facts.tasks.find((t:any)=>t.taskId===active)).toMatchObject({lastHeartbeatAt:'2026-03-08T08:00:00.000Z',progressNote:'CI 进行中',executor:{label:'执行甲'}});
 expect(JSON.stringify(facts)).not.toContain('历史原文不能进入事实摘要');expect(JSON.stringify(facts)).not.toContain(foreign);
 expect(JSON.stringify(facts)).not.toContain('private-lease-marker');expect(JSON.stringify(facts)).not.toContain(executor.sub);
 const sh=await d(coordinator,{action:'collect',date:'2026-03-08',windowMode:'calendar_day'});
 expect(sh.timezone).toBe('Asia/Shanghai');expect(sh.start).toBe('2026-03-07T16:00:00.000Z');
 const rollReq=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'collect',asOf:'2026-03-09T04:00:00.000Z'}});
 expect(rollReq.status).toBe(200);expect(rollReq.body.result.isError).not.toBe(true);const roll=rollReq.body.result.structuredContent;
 expect(roll).toMatchObject({windowStart:'2026-03-08T04:00:00.000Z',windowEnd:'2026-03-09T04:00:00.000Z',windowHours:24,generatedAt:'2026-03-09T04:00:00.000Z',asOf:'2026-03-09T04:00:00.000Z',windowMode:'rolling_24h',timezone:'UTC'});
 expect(roll.stats).toMatchObject({created:3,dispatched:1,claimed:1,blocked:1,done:1,lease_expired:1});
 expect(roll.semantics.actionCounts).toContain('报告生成时间前 24 小时');
 await expect(d(coordinator,{action:'collect',asOf:new Date(Date.now()+360000).toISOString()})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',asOf:'2026-02-30T00:00:00Z'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',date:'2026-02-30'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',date:'2026-03-08',timezone:'invalid/tz'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',date:'2026-03-08',project:'beta'})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(executor,{action:'collect',date:'2026-03-08'})).rejects.toMatchObject({code:'forbidden'});
 const list=await rpc(coordinator,'tools/list');expect(list.status).toBe(200);expect(list.body.result.tools.map((x:any)=>x.name)).toContain('daily_report');
 const execList=await rpc(executor,'tools/list');expect(execList.status).toBe(200);expect(execList.body.result.tools.map((x:any)=>x.name)).not.toContain('daily_report');
 const actual=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'collect',date:'2026-03-08',windowMode:'calendar_day',timezone:'America/New_York',project:'alpha'}});
 expect(actual.status).toBe(200);expect(actual.body.result.isError).not.toBe(true);expect(actual.body.result.structuredContent.stats).toEqual(facts.stats);
 const forbidden=await rpc(executor,'tools/call',{name:'daily_report',arguments:{action:'collect',date:'2026-03-08'}});
 expect(forbidden.status).toBe(200);expect(forbidden.body.result.isError).toBe(true);expect(forbidden.body.result.structuredContent.error.code).toBe('forbidden');
},30000);

run('真实公司 fork：协调者起稿、幂等修订、CAS、不可变历史、权限失效及老板真HTTP只读分页',async()=>{
 const linked=await dualCall(company.db,coordinator,'coordination_create',{coordinatorId:coordinator.coordinatorId,project:'alpha',title:'实际域创建任务',message:'验收日报事实',requestKey:'daily-linked-task'}) as any;
 const date='2026-03-08',base={action:'publish',date,project:'alpha',title:'甲日报',reportMarkdown:'## 实测\n真实正文 v1\n<script>alert(1)</script>',taskIds:[linked.taskId],stats:{created:0,claimed:1},requestKey:'report-one'};
 const result=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:base});
 expect(result.status).toBe(200);expect(result.body.result.isError).not.toBe(true);
 const first=result.body.result.structuredContent;expect(first.version).toBe(1);expect(first.generatedAt).toBe(first.windowEnd);expect(first.windowHours).toBe(24);
 expect(Date.parse(first.windowEnd)-Date.parse(first.windowStart)).toBe(86400000);
 expect((await d(coordinator,base))).toEqual(first);
 await expect(d(coordinator,{...base,windowStart:'2026-03-08T05:00:00Z',windowEnd:'2026-03-09T04:00:00Z',requestKey:'bad-window'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{...base,title:'不同标题'})).rejects.toMatchObject({code:'conflict'});
 await expect(d(coordinator,{...base,requestKey:'report-stale'})).rejects.toMatchObject({code:'conflict'});
 for(const [i,body] of ['https://auth.maplayer.top/api/agent-login?code=synthetic-private-link','password: synthetic-private-pw','![图](/api/agent-login?code=private-relative)','https://r2.invalid/obj?X-Amz-Signature=synthetic-signature','https://r2.invalid/obj?%63ode=synthetic-private-encoded'].entries()){
   await expect(d(coordinator,{...base,reportMarkdown:body,requestKey:'invalid-secret-'+i,expectedVersion:1})).rejects.toMatchObject({code:'invalid'});
 }
 await expect(d(coordinator,{...base,project:'beta',requestKey:'cross-project'})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(other,{...base,project:'beta',requestKey:'cross-task'})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(other,{action:'get',reportId:first.reportId})).rejects.toMatchObject({code:'forbidden'});
 const both=await Promise.allSettled([
   d(coordinator,{...base,reportMarkdown:'甲日报 v2-A',requestKey:'report-two-a',expectedVersion:1}),
   d(coordinator,{...base,reportMarkdown:'甲日报 v2-B',requestKey:'report-two-b',expectedVersion:1})
 ]);
 expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(both.filter(r=>r.status==='rejected')).toHaveLength(1);
 expect(both.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'conflict'}});
 expect(await d(coordinator,base)).toEqual(first); // replay remains revision 1 after revision 2
 const old=await d(coordinator,{action:'get',reportId:first.reportId,version:1,limit:1});
 expect(old.report.reportMarkdown).toBe(base.reportMarkdown);expect(old.report.stats).toEqual(base.stats);expect(old.report.windowStart).toBe(first.windowStart);expect(old.report.windowEnd).toBe(first.windowEnd);expect(old.revisions[0].windowHours).toBe(24);
 expect(old.revisions.map((v:any)=>v.version)).toEqual([2]);expect(old.report.tasks[0].taskId).toBe(linked.taskId);
 const history=await d(coordinator,{action:'get',reportId:first.reportId,after:old.nextCursor,limit:1});
 expect(history.revisions.map((v:any)=>v.version)).toEqual([1]);expect(history.nextCursor).toBeUndefined();
 const second=await d(other,{action:'publish',date,project:'beta',title:'乙日报',reportMarkdown:'乙独立正文',requestKey:'report-other'});
 expect(second.reportId).not.toBe(first.reportId);
 const peer=await d(other,{action:'publish',date,project:'alpha',title:'乙同项目独立日报',reportMarkdown:'同项目不共享协调者权限',requestKey:'report-peer'});
 expect(peer.reportId).not.toBe(first.reportId);await expect(d(coordinator,{action:'get',reportId:peer.reportId})).rejects.toMatchObject({code:'forbidden'});
 const separate=await d(coordinator,{...base,project:undefined,requestKey:'report-all'});expect(separate.reportId).not.toBe(first.reportId);
 const mine=await d(coordinator,{action:'list',limit:1});expect(mine.reports).toHaveLength(1);expect(mine.nextCursor).toBeDefined();
 const mine2=await d(coordinator,{action:'list',after:mine.nextCursor,limit:1});expect(mine2.reports).toHaveLength(1);
 expect(new Set([...mine.reports,...mine2.reports].map(r=>r.reportId))).toEqual(new Set([first.reportId,separate.reportId]));
 expect(JSON.stringify(mine)).not.toContain('真实正文 v1');expect(JSON.stringify(mine)).not.toContain('乙独立正文');
 const owner=await cloud({action:'list',dateFrom:date,dateTo:date,limit:1});expect(owner.status).toBe(200);expect(owner.body.result.reports).toHaveLength(1);expect(owner.body.result.nextCursor).toBeDefined();
 const next=await cloud({action:'list',dateFrom:date,dateTo:date,after:owner.body.result.nextCursor,limit:1});
 const last=await cloud({action:'list',dateFrom:date,dateTo:date,after:next.body.result.nextCursor,limit:1});
 const final=await cloud({action:'list',dateFrom:date,dateTo:date,after:last.body.result.nextCursor,limit:1});
 expect(new Set([owner,next,last,final].map(r=>r.body.result.reports[0].reportId))).toEqual(new Set([first.reportId,second.reportId,separate.reportId,peer.reportId]));
 expect(final.body.result.nextCursor).toBeUndefined();
 const coordApi=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'get',reportId:first.reportId,version:1}});
 expect(coordApi.body.result.structuredContent.report.reportMarkdown).toBe(base.reportMarkdown);
 const coordList=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'list',project:'alpha'}});
 expect(coordList.body.result.structuredContent.reports.map((r:any)=>r.reportId)).toEqual([first.reportId]);
 const byName=await cloud({action:'list',coordinatorSub:'协调甲',project:'alpha',keyword:'甲日报'});
 expect(byName.body.result.reports.map((r:any)=>r.reportId)).toEqual([first.reportId]);
 const detail=await cloud({action:'get',reportId:first.reportId,version:1});
 expect(detail.status).toBe(200);expect(detail.type).toContain('application/json');expect(detail.body.result.report.reportMarkdown).toBe(base.reportMarkdown);
 expect((await cloud({action:'list'},'not-owner')).status).toBe(403);expect((await cloud({action:'list'},'')).status).toBe(401);
 expect((await cloud({...base})).status).toBe(400);expect((await cloud({action:'list',limit:51})).status).toBe(400);
 await company.db.query('UPDATE ONLY $r SET enabled=false;',{r:coordinationRecord('grant',coordinator.sub)});
 await expect(d(coordinator,{action:'list'})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(coordinator,{...base})).rejects.toMatchObject({code:'forbidden'});
 const [stored]=await company.db.query<[unknown[]]>("SELECT * FROM company_meta WHERE kind INSIDE ['dual_daily_report','dual_daily_receipt'];");
 const [journal]=await company.db.query<[any[]]>("SELECT * FROM audit WHERE kind='dual_daily_revision';");
 expect(journal.filter(r=>r.reportId===first.reportId).map(r=>r.version).sort()).toEqual([1,2]);
 const disk=JSON.stringify([stored,journal]);expect(disk).not.toContain('synthetic-private');expect(disk).not.toContain('private-relative');expect(disk).not.toContain('synthetic-signature');
},30000);

run('真公司 fork：滚动24小时、结案/阻塞新活动立即触发，隔离他人事件',async()=>{
 // Restore this wholly synthetic fixture grant after the preceding independent revocation regression.
 await company.db.query('UPDATE ONLY $r SET enabled=true;',{r:coordinationRecord('grant',coordinator.sub)});
 const before=new Date('2027-05-04T12:59:59.999Z'),cutoff=new Date('2027-05-04T13:00:00.000Z');
 const hint=(at:Date=before)=>dailyReportHint(company.db,coordinator,at);
 const today='2027-05-04',yesterday='2027-05-03';
 expect(await hint()).toMatchObject({due:false,date:today,currentVersion:0,reason:'up_to_date',windowHours:24});
 const tid='hint-fixed-clock-alpha';
 await task(coordinator,tid,'open',5);
 await event(coordinator,tid,1,'owner_open','2027-05-04T09:00:00.000Z');
 expect((await hint()).reason).toBe('rolling_24h_unpublished');
 expect(await hint(cutoff)).toMatchObject({due:true,date:today,currentVersion:0,reason:'rolling_24h_unpublished'});
 await event(coordinator,tid,2,'dispatch','2027-05-03T09:00:00.000Z');
 expect(await hint(cutoff)).toMatchObject({due:true,date:today,reason:'rolling_24h_unpublished'});
 // Fixed-clock synthetic historical report heads (not a production or auto-generated report).
 // Actual publish/revision/receipt behavior is tested via the real MCP below.
 const seedReport=async(date:string,at:string,version:number)=>{
   const id=sha256Hex(JSON.stringify([date,tenant,coordinator.sub,coordinator.coordinatorId,scope,null]));
   await company.db.query('CREATE ONLY $r CONTENT $body;',{r:new RecordId('company_meta','dual:daily:'+id),body:{
     kind:'dual_daily_report',reportId:id,date,coordinatorSub:coordinator.sub,coordinatorId:coordinator.coordinatorId,tenantId:tenant,scope,projects:['alpha'],
     version,title:'固定时钟合成日报',reportMarkdown:'合成既有正文',stats:{},taskIds:[],createdAt:at,updatedAt:at}});
 };
 await seedReport(yesterday,'2027-05-03T10:00:00.000Z',1);
 expect((await hint(cutoff)).reason).toBe('rolling_24h_unpublished');
 await seedReport(today,'2027-05-04T10:00:00.000Z',7);
 expect(await hint(cutoff)).toMatchObject({due:false,currentVersion:7,reason:'up_to_date'});
 await event(other,'hint-foreign-beta',1,'accept','2027-05-04T11:00:00.000Z');
 expect((await hint(cutoff)).reason).toBe('up_to_date');
 await event(coordinator,tid,3,'block','2027-05-04T11:00:00.000Z');
 expect((await hint()).reason).toBe('new_activity_since_last_publish');
 expect(await hint(cutoff)).toMatchObject({due:true,date:today,currentVersion:7,reason:'new_activity_since_last_publish'});
 await event(coordinator,tid,4,'accept','2027-05-04T11:30:00.000Z');
 expect((await hint()).reason).toBe('new_activity_since_last_publish'); // completion can prompt an immediate revision
 // Future-stamped facts never make a signal before they actually happened.
 expect((await hint(new Date('2027-05-04T10:30:00.000Z'))).reason).toBe('up_to_date');
 await expect(dailyReportHint(company.db,executor,before)).rejects.toMatchObject({code:'forbidden'});
 await company.db.query('UPDATE ONLY $r SET projects=[];',{r:coordinationRecord('grant',coordinator.sub)});
 await expect(hint(cutoff)).rejects.toMatchObject({code:'forbidden'}); // named seat fails closed if any seat project loses authorization
 await expect(d(coordinator,{action:'list'})).rejects.toMatchObject({code:'forbidden'});
 await company.db.query('UPDATE ONLY $r SET projects=["alpha"];',{r:coordinationRecord('grant',coordinator.sub)});
},30000);

run('真HTTP：全体催报按主体独立满足，三处MCP回执只读提示、老板403/401与幂等审计、旧交卷不清新请求',async()=>{
 const request=(input:unknown,subject='daily-owner')=>cloud(input,subject,'mcp.daily_report.request');
 const date='2027-07-01',body={date,note:'请用真实进展更新本日纪要',requestKey:'owner-request-all-fixture'};
 expect((await request(body,'not-owner')).status).toBe(403);
 expect((await request(body,'')).status).toBe(401);
 expect((await request({...body,coordinatorSub:executor.sub,requestKey:'executor-target'})).status).toBe(403);
 expect((await request({...body,note:'https://auth.maplayer.top/api/agent-login?code=synthetic-private-reminder',requestKey:'unsafe-note'})).status).toBe(400);
 const req=await request(body);expect(req.status).toBe(200);const first=req.body.result;
 expect(first).toMatchObject({date,targetCount:2});
 expect((await request(body)).body.result).toEqual(first);
 expect((await request({...body,note:'另一备注'})).status).toBe(409);
 const page1=await cloud({action:'requests',limit:1});
 expect(page1.status).toBe(200);expect(page1.body.result.pendingCount).toBe(2);expect(page1.body.result.pendingRequests).toHaveLength(1);
 expect(page1.body.result.coordinators.map((x:any)=>x.sub).sort()).toEqual([coordinator.sub,other.sub].sort());
 const page2=await cloud({action:'requests',limit:1,after:page1.body.result.nextCursor});
 expect(page2.body.result.pendingRequests).toHaveLength(1);
 expect(new Set([...page1.body.result.pendingRequests,...page2.body.result.pendingRequests].map((r:any)=>r.coordinatorSub))).toEqual(new Set([coordinator.sub,other.sub]));
 expect(page2.body.result.nextCursor).toBeUndefined();
 const ownerList=await cloud({action:'list',date});
 expect(ownerList.body.result.reports).toEqual([]);expect(ownerList.body.result.pendingCount).toBe(2);
 expect(ownerList.body.result.pendingRequests.every((r:any)=>r.note===body.note)).toBe(true);
 const h=(a:DualActor)=>dailyReportHint(company.db,a,new Date('2027-05-04T13:00:00.000Z'));
 expect(await h(coordinator)).toMatchObject({due:true,date,reason:'owner_requested',requestedAt:first.requestedAt,note:body.note});
 expect((await h(other)).reason).toBe('owner_requested');
 const tool=async(actor:DualActor,name:string,args:unknown)=>{
   const call=await rpc(actor,'tools/call',{name,arguments:args});
   expect(call.status).toBe(200);expect(call.body.result.isError).not.toBe(true);
   return call.body.result.structuredContent as any;
 };
 // Create a synthetic isolated executor lane so existing test queue rows cannot be claimed.
 const lane='daily-hint-fixture-lane';
 const execHint:DualActor={identity:'executor',sub:'daily-hint-exec-sub',sessionId:'daily-hint-exec-sid',scope,projects:['alpha'],lanes:[lane]};
 await company.db.query('UPDATE ONLY $r SET principals += [$p]; CREATE ONLY $g CONTENT $grant;',{
   r:MCP_PRINCIPALS_RECORD,p:{sub:execHint.sub,label:'提示夹具执行者',providers:['cloud-agent'],enabled:true,cloudAgent:{identityKey:'hint-executor',coordinatorSub:coordinator.sub,tenantId:tenant,scope,identity:'executor',lanes:[lane]}},
   g:coordinationRecord('grant',execHint.sub),grant:{subject:execHint.sub,enabled:true,projects:['alpha'],tasks:[],roles:['engineering'],codeProjects:['alpha']}});
 await tool(coordinator,'coordination_team',{action:'add',coordinatorId:coordinator.coordinatorId,sessionId:'cloud:hint-executor'});
 const open=await dualCall(company.db,coordinator,'coordination_create',{coordinatorId:coordinator.coordinatorId,project:'alpha',title:'日报提示回执实测',message:'完成真实隔离验收',requestKey:'hint-task-key'}) as any;
 await tool(coordinator,'coordination_dispatch',{taskId:open.taskId,action:'dispatch',message:'验证任务队列优先级',expectedVersion:open.version,requestKey:'hint-dispatch',executorSub:execHint.sub,lane});
 const claim=await tool(execHint,'work_next',{claim:true,project:'alpha',lane});
 expect(claim.next.taskId).toBe(open.taskId);expect(claim.dailyReportHint).toBeUndefined();
 const submitted=await tool(execHint,'task_submit',{taskId:open.taskId,leaseId:claim.next.leaseId,requestKey:'hint-submit',reportMarkdown:'隔离真库回执'});
 const ready=await tool(coordinator,'work_next',{project:'alpha'});
 expect(ready.dailyReportHint).toMatchObject({reason:'owner_requested',date,due:true});
 expect(ready.next).toMatchObject({taskId:open.taskId,state:'awaiting_reply'}); // never displaced by reminder
 const progress=await tool(coordinator,'coordination_progress',{project:'alpha',includeDone:true});
 expect(progress.dailyReportHint).toMatchObject({reason:'owner_requested',date});
 const acceptArgs={coordinatorId:coordinator.coordinatorId,taskId:open.taskId,action:'accept',message:'实际隔离验收完成',reportId:submitted.reportId,expectedVersion:submitted.version,requestKey:'hint-accept'};
 const hintReadFailure=new Proxy(company.db,{
   get(target,prop,receiver){
     if(prop==='query')return (sql:string,vars?:Record<string,unknown>)=>{
       if(sql.includes('LET $requested=(SELECT markerId'))throw Error('synthetic supplementary hint unavailable');
       return target.query(sql,vars);
     };
     const value=Reflect.get(target,prop,receiver);return typeof value==='function'?value.bind(target):value;
   },
 }) as Surreal;
 const accepted=await dualCall(hintReadFailure,coordinator,'coordination_dispatch',acceptArgs) as any;
 expect(accepted.state).toBe('done');expect(accepted.dailyReportHintUnavailable).toBe(true);
 expect(accepted.dailyReportHint).toBeUndefined();expect(accepted.dailyReportHintRetry).toContain('原操作回执有效');
 const acceptedAgain=await tool(coordinator,'coordination_dispatch',acceptArgs);
 expect(acceptedAgain.version).toBe(accepted.version);
 expect(acceptedAgain.dailyReportHint).toMatchObject({reason:'owner_requested',date});
 const [mainEvents]=await company.db.query<[any[]]>("SELECT action FROM audit WHERE kind='dual_event' AND taskId=$t AND action='accept';",{t:open.taskId});
 expect(mainEvents).toHaveLength(1);
 const report={action:'publish',date,title:'甲协调者真实更新',reportMarkdown:'真实隔离日报文字',requestKey:'hint-publish',project:'alpha'};
 const published=await tool(coordinator,'daily_report',report);
 expect(published.version).toBe(1);
 const remaining=await cloud({action:'requests'});
 expect(remaining.body.result.pendingCount).toBe(1);expect(remaining.body.result.pendingRequests[0].coordinatorSub).toBe(other.sub);
 expect((await h(other)).reason).toBe('owner_requested');
 expect((await h(coordinator)).reason).not.toBe('owner_requested');
 // Owner's later request is a new target generation: replay of old publication cannot fulfil it.
 const again=await request({date,coordinatorSub:coordinator.sub,note:'请再补一次',requestKey:'owner-request-alpha-2'});
 expect(again.status).toBe(200);expect(again.body.result.targetCount).toBe(1);
 expect((await tool(coordinator,'daily_report',report))).toEqual(published);
 expect((await h(coordinator)).reason).toBe('owner_requested');
 const revised=await tool(coordinator,'daily_report',{...report,reportMarkdown:'第二版真实文字',requestKey:'hint-revise',expectedVersion:1});
 expect(revised.version).toBe(2);
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(1);
 const secondDate=await request({date:'2027-07-04',coordinatorSub:other.sub,requestKey:'owner-request-beta-next-date'});
 expect(secondDate.status).toBe(200);expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(2);
 // Different date key no longer prevents fulfilment; narrowing project grants
 // still hides the stale scoped marker and cannot clear unauthorized requests.
 await company.db.query('UPDATE ONLY $r SET projects=["beta"];',{r:coordinationRecord('grant',other.sub)});
 await expect(h(other)).rejects.toMatchObject({code:'forbidden'});
 await expect(d(other,{...report,date:'2027-07-02',project:'beta',requestKey:'beta-narrowed'})).rejects.toMatchObject({code:'forbidden'});
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(2);
 await company.db.query('UPDATE ONLY $r SET projects=["beta","alpha"];',{r:coordinationRecord('grant',other.sub)});
 expect((await h(other)).reason).toBe('owner_requested');
 await tool(other,'daily_report',{...report,date:'2027-07-03',project:'beta',requestKey:'beta-other-date'});
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(0);
 const [auditRows]=await company.db.query<[any[]]>("SELECT kind,action,coordinatorSub,requestId FROM audit WHERE kind='dual_daily_request_event';");
 expect(auditRows.filter(r=>r.action==='requested')).toHaveLength(3);
 const fulfilled=auditRows.filter(r=>r.action==='fulfilled');
 expect(fulfilled).toHaveLength(4);
 const key=(id:string,sub:string)=>JSON.stringify([id,sub]);
 expect(fulfilled.map(r=>key(r.requestId,r.coordinatorSub)).sort()).toEqual([
   key(first.requestId,coordinator.sub),key(first.requestId,other.sub),
   key(again.body.result.requestId,coordinator.sub),key(secondDate.body.result.requestId,other.sub),
 ].sort());
 const [rows]=await company.db.query<[unknown[]]>("SELECT * FROM company_meta WHERE kind='dual_daily_request' OR kind='dual_daily_request_receipt';");
 expect(JSON.stringify([rows,auditRows])).not.toContain('synthetic-private-reminder');
},30000);

run('真库并发：未发过日报的协调者可定向催报，默认UTC日期键，写与发布按实际时序满足',async()=>{
 const fresh:DualActor={identity:'coordinator',coordinatorId:'fresh-01',sub:'daily-fresh-coord-sub',sessionId:'daily-fresh-coord-sid',scope,projects:['alpha']};
 await company.db.query('UPDATE ONLY $r SET principals += [$p]; CREATE ONLY $g CONTENT $grant;',{
   r:MCP_PRINCIPALS_RECORD,p:{sub:fresh.sub,label:'尚未发布的协调者',providers:['company-coordinator'],enabled:true,cloudAgent:{identityKey:'fresh-fixture',tenantId:tenant,scope,identity:'coordinator'}},
   g:coordinationRecord('grant',fresh.sub),grant:{subject:fresh.sub,enabled:true,projects:['alpha'],tasks:[],roles:['engineering'],codeProjects:['alpha']}});
 await seedSeat(fresh);
 const options=await cloud({action:'requests'});
 expect(options.body.result.coordinators.some((x:any)=>x.sub===fresh.sub)).toBe(true);
 const request=(input:unknown)=>cloud(input,'daily-owner','mcp.daily_report.request');
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(0);
 const initial=await request({coordinatorSub:fresh.sub,requestKey:'owner-default-today'});
 expect(initial.status).toBe(200);
 const date=initial.body.result.date;
 const localParts=new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(initial.body.result.requestedAt));
 expect(date).toBe(['year','month','day'].map(k=>localParts.find(p=>p.type===k)?.value).join('-'));
 const nextBody={date,coordinatorSub:fresh.sub,requestKey:'owner-concurrent-next'};
 const publish={action:'publish',date,title:'并发催报合成日报',reportMarkdown:'真实隔离并发验证',requestKey:'fresh-concurrent-publish'};
 const [next,report]=await Promise.all([request(nextBody),d(fresh,publish)]);
 let second=next;
 if(second.status===409)second=await request(nextBody); // legitimate transaction retry, same request key
 expect(second.status).toBe(200);
 expect((await request(nextBody)).body.result).toEqual(second.body.result);
 const [publishAfterRequest]=await company.db.query<[boolean]>(
   'RETURN <datetime>$publish > <datetime>$request;',{publish:report.updatedAt,request:second.body.result.requestedAt});
 const [markers]=await company.db.query<[any[]]>("SELECT state,requestId,reportId FROM company_meta WHERE kind='dual_daily_request' AND coordinatorSub=$subject AND date=$date;",
   {subject:fresh.sub,date});
 expect(markers).toHaveLength(1);expect(markers[0].requestId).toBe(second.body.result.requestId);
 expect(markers[0].state).toBe(publishAfterRequest?'fulfilled':'pending');
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(publishAfterRequest?0:1);
 if(!publishAfterRequest){
   const latest=await d(fresh,{...publish,reportMarkdown:'请求之后真实更新',requestKey:'fresh-concurrent-revise',expectedVersion:1});
   expect(latest.version).toBe(2);
 }
 expect((await cloud({action:'requests'})).body.result.pendingCount).toBe(0);
},30000);

run('真库：可省略日期、精确窗口元数据、默认窗口日期一致、重放幂等、历史无字段兼容',async()=>{
 const end='2026-03-09T16:00:01.000Z',start='2026-03-08T16:00:01.000Z';
 const args={action:'publish',project:'alpha',title:'滚动窗口',reportMarkdown:'真实滚动窗口合成文本',requestKey:'window-optional-date',windowStart:start,windowEnd:end};
 const resultCall=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:args});
 expect(resultCall.status).toBe(200);expect(resultCall.body.result.isError).not.toBe(true);const result=resultCall.body.result.structuredContent;
 expect(result).toMatchObject({date:'2026-03-09',version:1,windowStart:start,windowEnd:end,generatedAt:end,windowHours:24});
 expect(await d(coordinator,args)).toEqual(result);
 const detail=await d(coordinator,{action:'get',reportId:result.reportId});
 expect(detail.report).toMatchObject({windowStart:start,windowEnd:end,generatedAt:end,windowHours:24});
 expect(detail.revisions[0]).toMatchObject({windowStart:start,windowEnd:end,generatedAt:end,windowHours:24});
 const listed=await d(coordinator,{action:'list',date:result.date,project:'alpha'});
 expect(listed.reports[0]).toMatchObject({reportId:result.reportId,windowStart:start,windowEnd:end,generatedAt:end,windowHours:24});
 const late=new Date(Date.now()+360000);await expect(d(coordinator,{...args,requestKey:'future-window',windowStart:new Date(late.getTime()-86400000).toISOString(),windowEnd:late.toISOString()})).rejects.toMatchObject({code:'invalid'});
 const omitted={action:'publish',title:'默认窗口',reportMarkdown:'无日期无窗口合成报告',requestKey:'window-auto-clock',project:'alpha'};
 const delayedWrites=new Proxy(company.db,{
   get(target,prop,receiver){
     if(prop==='query')return async(sql:string,vars?:Record<string,unknown>)=>{
       if(sql.includes('LET $window_end='))await Bun.sleep(250);
       return target.query(sql,vars);
     };
     const value=Reflect.get(target,prop,receiver);return typeof value==='function'?value.bind(target):value;
   },
 }) as Surreal;
 const auto=await dailyReport(delayedWrites,coordinator,{coordinatorId:coordinator.coordinatorId,...omitted}) as any;
 expect(auto.updatedAt).toBe(auto.windowEnd);expect(auto.generatedAt).toBe(auto.updatedAt);
 expect(Date.parse(auto.windowEnd)-Date.parse(auto.windowStart)).toBe(86400000);
 expect(auto.generatedAt).toBe(auto.windowEnd);expect(await d(coordinator,omitted)).toEqual(auto);
 // Return the actual transaction clock (including DB nanoseconds) verbatim to
 // the same report's revision through the real MCP HTTP server, not a mock.
 const revise=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{...omitted,date:auto.date,requestKey:'window-auto-roundtrip-v2',expectedVersion:1,windowStart:auto.windowStart,windowEnd:auto.windowEnd}});
 expect(revise.status).toBe(200);expect(revise.body.result.isError).not.toBe(true);
 expect(revise.body.result.structuredContent).toMatchObject({reportId:auto.reportId,version:2,windowStart:auto.windowStart,windowEnd:auto.windowEnd,generatedAt:auto.generatedAt,windowHours:24});
 // A single nanosecond over 24 hours must not be rounded to milliseconds.
 const bad=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{...args,requestKey:'over-window-nanosecond',windowStart:'2026-03-08T16:00:01.123456789Z',windowEnd:'2026-03-09T16:00:01.123456790Z'}});
 expect(bad.status).toBe(200);expect(bad.body.result.isError).toBe(true);expect(bad.body.result.structuredContent.error.code).toBe('invalid');
 const nanoCollect=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'collect',asOf:'2026-03-09T16:00:01.123456789Z'}});
 expect(nanoCollect.body.result.isError).not.toBe(true);expect(nanoCollect.body.result.structuredContent).toMatchObject({windowStart:'2026-03-08T16:00:01.123456789Z',windowEnd:'2026-03-09T16:00:01.123456789Z',windowHours:24});
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(auto.windowEnd));
 expect(auto.date).toBe(['year','month','day'].map(k=>parts.find(p=>p.type===k)?.value).join('-'));
 // Simulate the client UTC date crossing midnight in flight without changing the
 // real DB clock: only the first transaction's estimated date is one day stale.
 let rolled=0,rolledBack=false;
 const crossing=new Proxy(company.db,{
   get(target,prop,receiver){
     if(prop==='query')return async(sql:string,vars?:Record<string,unknown>)=>{
       if(sql.includes('LET $window_end=')&&vars?.deriveDate&&rolled++===0){
         try{return await target.query(sql,{...vars,date:'1900-01-01'});}
         catch(e){rolledBack=String(e).includes('daily date rollover');throw e;}
       }
       return target.query(sql,vars);
     };
     const value=Reflect.get(target,prop,receiver);return typeof value==='function'?value.bind(target):value;
   },
 }) as Surreal;
 const crossed=await dailyReport(crossing,coordinator,{coordinatorId:coordinator.coordinatorId,action:'publish',title:'跨零点',reportMarkdown:'迟到事务重算',requestKey:'window-midnight'}) as any;
 expect(rolledBack).toBe(true);expect(rolled).toBe(2);expect(crossed.windowEnd).toBe(crossed.updatedAt);
 expect(crossed.date).toBe(crossed.windowEnd.slice(0,10));
 const legacy=sha256Hex(JSON.stringify(['2027-05-03',coordinator.sub,null]));
 await company.db.query('CREATE ONLY $r CONTENT $body;',{r:new RecordId('company_meta','dual:daily:'+legacy),body:{
   kind:'dual_daily_report',reportId:legacy,date:'2027-05-03',coordinatorSub:coordinator.sub,tenantId:tenant,scope,projects:['alpha'],version:1,
   title:'无席位历史日报',reportMarkdown:'这是历史而非新席位的报告',stats:{},taskIds:[],createdAt:start,updatedAt:end}});
 await expect(d(coordinator,{action:'get',reportId:legacy})).rejects.toMatchObject({code:'forbidden'});
 const old=await d({...coordinator,coordinatorId:'default'},{action:'get',reportId:legacy});expect(old.report.coordinatorId).toBe('default');expect(old.report.windowStart).toBeUndefined();expect(old.report.windowEnd).toBeUndefined();
},30000);

run('席位日报：同主体相同项目/日期/请求键下事实、归档、版本、游标、提示和定向催报独立；历史仅 default 只读',async()=>{
 const a=coordinator,b:DualActor={...a,coordinatorId:'codex:daily-sibling'},legacy:DualActor={...a,coordinatorId:'default'};
 await seedSeat(b);
 const onlyA='alpha-seat-only-a',onlyB='alpha-seat-only-b',historical='alpha-old-before-seats';
 const fixtureDate='2026-08-05',at=fixtureDate+'T12:00:00.000Z';
 for(const [actor,tid] of [[a,onlyA],[b,onlyB],[{...a,coordinatorId:undefined},historical]] as const){
   await task(actor,tid,'open',1);await event(actor,tid,1,'coordinator_open',at);
 }
 const collectArgs={action:'collect',date:fixtureDate,windowMode:'calendar_day',timezone:'UTC'};
 for(const [actor,included,others] of [[a,onlyA,[onlyB,historical]],[b,onlyB,[onlyA,historical]],[legacy,historical,[onlyA,onlyB]]] as const){
   const facts=await d(actor,collectArgs);
   expect(facts).toMatchObject({coordinatorId:actor.coordinatorId,scope,stats:{created:1}});
   expect(facts.tasks.map((t:any)=>t.taskId)).toContain(included);
   for(const other of others)expect(JSON.stringify(facts)).not.toContain(other);
 }
 // Every direct/MCP call must opt into its seat; no inferred default and no cross-seat ID substitution.
 await expect(dailyReport(company.db,a,{action:'collect'})).rejects.toMatchObject({code:'invalid'});
 await expect(dailyReport(company.db,a,{coordinatorId:b.coordinatorId,action:'collect'})).rejects.toMatchObject({code:'forbidden'});
 const missing=await rpc(a,'tools/call',{name:'daily_report',arguments:{coordinatorId:undefined,action:'list'}});
 expect(missing.body.result?.isError??!!missing.body.error).toBe(true);
 const report={action:'publish',date:fixtureDate,requestKey:'same-key-across-seats',title:'同日各席日报',reportMarkdown:'甲席交付事实',project:'alpha'};
 await expect(d(legacy,report)).rejects.toMatchObject({code:'forbidden'});
 await expect(d(a,{...report,taskIds:[onlyB]})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(b,{...report,taskIds:[historical]})).rejects.toMatchObject({code:'forbidden'});
 const aReport=await d(a,{...report,taskIds:[onlyA]}),bBody={...report,taskIds:[onlyB],reportMarkdown:'乙席交付事实'},bReport=await d(b,bBody);
 expect(aReport.reportId).not.toBe(bReport.reportId);
 expect(await d(b,bBody)).toEqual(bReport);
 expect((await d(a,{action:'get',reportId:aReport.reportId})).report.tasks.map((r:any)=>r.taskId)).toEqual([onlyA]);
 await expect(d(a,{action:'get',reportId:bReport.reportId})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(legacy,{action:'get',reportId:bReport.reportId})).rejects.toMatchObject({code:'forbidden'});
 const aPage=await d(a,{action:'list',limit:1});expect(aPage.nextCursor).toBeDefined();
 await expect(d(b,{action:'list',limit:1,after:aPage.nextCursor})).rejects.toMatchObject({code:'invalid'});
 expect((await d(b,{action:'list',date:fixtureDate})).reports.map((r:any)=>r.reportId)).toEqual([bReport.reportId]);
 const ownerRows=await cloud({action:'list',date:fixtureDate,coordinatorId:b.coordinatorId});
 expect(ownerRows.status).toBe(200);expect(ownerRows.body.result.reports).toHaveLength(1);
 expect(ownerRows.body.result.reports[0]).toMatchObject({coordinatorSub:a.sub,coordinatorId:b.coordinatorId,scope,reportId:bReport.reportId});
 const reminder={coordinatorSub:a.sub,coordinatorId:a.coordinatorId,requestKey:'single-seat-boss-reminder',note:'只通知发起席'};
 const requested=await cloud(reminder,'daily-owner','mcp.daily_report.request');expect(requested.status).toBe(200);expect(requested.body.result.targetCount).toBe(1);
 expect(await dailyReportHint(company.db,a)).toMatchObject({reason:'owner_requested',coordinatorId:a.coordinatorId});
 expect((await dailyReportHint(company.db,b)).reason).not.toBe('owner_requested');
 await d(b,{...bBody,requestKey:'same-2',expectedVersion:1});
 expect((await dailyReportHint(company.db,a)).reason).toBe('owner_requested');
 await d(a,{...report,taskIds:[onlyA],requestKey:'same-2',expectedVersion:1});
 expect((await dailyReportHint(company.db,a)).reason).not.toBe('owner_requested');
 const fresh={...report,date:'2026-08-06',requestKey:'daily-postclose-receipt',taskIds:[]};
 // Instrument the grant/seat boundary: a verified request is closed immediately before the
 // actual fork write transaction. There must be neither a report nor a persisted old receipt.
 const closedAtWrite=new Proxy(company.db,{
   get(target,prop,receiver){
     if(prop==='query')return async(sql:string,vars?:Record<string,unknown>)=>{
       if(sql.includes('LET $window_end='))await company.db.query("UPDATE ONLY $r SET state='closed',revision+=1;",{r:dualSeatRecord(tenant,b.sub,b.coordinatorId!)});
       return target.query(sql,vars);
     };
     const val=Reflect.get(target,prop,receiver);return typeof val==='function'?val.bind(target):val;
   },
 }) as Surreal;
 await expect(dailyReport(closedAtWrite,b,{...fresh,coordinatorId:b.coordinatorId})).rejects.toMatchObject({code:'forbidden'});
 const [survived]=await company.db.query<[number[]]>("SELECT VALUE version FROM company_meta WHERE kind='dual_daily_report' AND date=$d AND coordinatorId=$s;",{s:b.coordinatorId,d:fresh.date});
 expect(survived).toEqual([]);
 await expect(dailyReportHint(company.db,b)).rejects.toMatchObject({code:'forbidden'});
 await expect(d(b,bBody)).rejects.toMatchObject({code:'forbidden'}); // no receipt replay after close
},45000);

run('真 MCP canonical：一份多场景授权下跨客户端日报归属、老板双席催报、令牌单场景边界',async()=>{
 const subject='daily-multi-scene-coordinator',all=['company.self_upgrade','product.iterate'] as const,
  x:DualActor={identity:'coordinator',sub:subject,sessionId:'daily-multi-one-session',scope:all[0],seatScopes:all,projects:['alpha'],coordinatorId:'thread_multi_01'},
  y:DualActor={...x,scope:all[1],projects:['beta'],coordinatorId:'session_multi_02'};
 await company.db.query('UPDATE ONLY $r SET principals+=[$p]; CREATE ONLY $g CONTENT $body;',{
   r:MCP_PRINCIPALS_RECORD,p:{sub:subject,label:'真实多席夹具',enabled:true,providers:['company-coordinator'],cloudAgent:{
     identity:'coordinator',identityKey:'daily-multi-scene',scope:x.scope,defaultScope:x.scope,allowedScopes:all,tenantId:tenant}},
   g:coordinationRecord('grant',subject),body:{enabled:true,subject,projects:['alpha','beta'],tasks:[],roles:['engineering'],codeProjects:[]}});
 await seedSeat(x);await seedSeat(y);
 for(const a of [x,y]){
   await task(a,'fact-'+a.coordinatorId,'open',1);
   await event(a,'fact-'+a.coordinatorId,1,'coordinator_open','2026-08-06T12:00:00.000Z');
 }
 const auth=await credentials(subject,false,x.sessionId,all);
 const call=async(args:Record<string,unknown>,bearer=auth)=>{
  const response=await fetch(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json',accept:'application/json,text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:12,method:'tools/call',params:{name:'daily_report',arguments:args}})});
  return {status:response.status,data:await response.json() as any};
 };
 for(const a of [x,y]){
   const response=await call({action:'collect',coordinatorId:a.coordinatorId,windowMode:'calendar_day',date:'2026-08-06',timezone:'UTC'});
   expect(response.status).toBe(200);expect(response.data.result?.isError).not.toBe(true);
   expect(response.data.result?.structuredContent).toMatchObject({coordinatorId:a.coordinatorId,scope:a.scope,stats:{created:1}});
   expect(response.data.result.structuredContent.tasks.map((t:any)=>t.taskId)).toEqual(['fact-'+a.coordinatorId]);
 }
 const resp=await cloud({coordinatorSub:subject,requestKey:'both-real-seats'},'daily-owner','mcp.daily_report.request');
 expect(resp.status).toBe(200);expect(resp.body.result.targetCount).toBe(2);
 expect(await dailyReportHint(company.db,x)).toMatchObject({coordinatorId:x.coordinatorId,scope:x.scope,reason:'owner_requested'});
 expect(await dailyReportHint(company.db,y)).toMatchObject({coordinatorId:y.coordinatorId,scope:y.scope,reason:'owner_requested'});
 const report={action:'publish',date:'2026-08-06',title:'两场景同键',reportMarkdown:'按席独立日报',requestKey:'both-scenes-report'};
 const first=await call({...report,coordinatorId:x.coordinatorId}),second=await call({...report,coordinatorId:y.coordinatorId});
 for(const [result,a] of [[first,x],[second,y]] as const){
   expect(result.status).toBe(200);expect(result.data.result?.isError).not.toBe(true);
   expect(result.data.result.structuredContent).toMatchObject({coordinatorId:a.coordinatorId,scope:a.scope,version:1});
   expect((await dailyReportHint(company.db,a)).reason).not.toBe('owner_requested');
 }
 expect(first.data.result.structuredContent.reportId).not.toBe(second.data.result.structuredContent.reportId);
 const wrong=await call({action:'get',coordinatorId:y.coordinatorId,reportId:first.data.result.structuredContent.reportId});
 expect(wrong.data.result.isError).toBe(true);expect(wrong.data.result.structuredContent.error.code).toBe('forbidden');
 const limited=await call({action:'list',coordinatorId:y.coordinatorId},await credentials(subject,false,x.sessionId,[x.scope]));
 expect(limited.data.result?.structuredContent?.error?.code??String(limited.status)).toMatch(/forbidden|401|403/);
},45000);

run('真老板 HTTP：当前公司租户只读投影、指定报告与催报查租户；缺失可信租户拒绝',async()=>{
 const foreign='foreign-daily-tenant-fixture',date='2026-08-07',id=sha256Hex(date+foreign),marker=sha256Hex('foreign-daily-marker'),at=date+'T09:00:00Z';
 await company.db.query('CREATE ONLY $head CONTENT $report; CREATE ONLY $marker CONTENT $request;',{
   head:new RecordId('company_meta','dual:daily:'+id),report:{kind:'dual_daily_report',reportId:id,date,coordinatorSub:coordinator.sub,coordinatorId:coordinator.coordinatorId,
    tenantId:foreign,scope,project:'alpha',projects:['alpha'],version:1,title:'跨租户不可见',reportMarkdown:'合成外部租户内容',taskIds:[],stats:{},updatedAt:at,createdAt:at},
   marker:new RecordId('company_meta','dual:daily-request:'+marker),request:{kind:'dual_daily_request',date,coordinatorSub:coordinator.sub,coordinatorId:coordinator.coordinatorId,
    requestId:marker,markerId:marker,tenantId:foreign,scope,projects:['alpha'],state:'pending',requestedAt:at,note:'合成外部租户催报'}
 });
 const detail=await cloud({action:'get',reportId:id});expect(detail.status).toBe(403);
 const list=await cloud({action:'list',date});expect(list.status).toBe(200);expect(list.body.result.reports).toEqual([]);expect(JSON.stringify(list.body.result)).not.toContain(marker);
 const pending=await cloud({action:'requests'});expect(pending.status).toBe(200);expect(JSON.stringify(pending.body.result.pendingRequests)).not.toContain(marker);
 expect((await cloud({action:'list',tenantId:foreign})).status).toBe(400);
 expect((await cloud({date,tenantId:foreign,requestKey:'do-not-accept-tenant-from-input'},'daily-owner','mcp.daily_report.request')).status).toBe(400);
 await expect(ownerDailyReport(company.db,{action:'list'})).rejects.toMatchObject({code:'not_configured'});
 await expect(requestDailyReport(company.db,{requestKey:'missing-tenant'},'fixture-owner')).rejects.toMatchObject({code:'not_configured'});
},30000);
