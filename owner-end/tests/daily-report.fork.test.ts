/** Real company fork, domain facts/revisions and authenticated HTTP owner/MCP routes.
 * Every identity, event, secret marker and credential here is synthetic. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId} from 'surrealdb';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {dailyReport} from '../../src/daily-report.ts';
import {ownerOpen,dualCall,type DualActor} from '../../src/dual-queue.ts';
import worker from '../src/worker.ts';
import type {Env} from '../src/env.ts';

const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
const tenant='daily-report-fixture', ns='daily_report_fixture',scope='product.iterate' as const;
const issuer='https://daily-report-idp.fixture.invalid/t/company';
const coordinator: DualActor={identity:'coordinator',sub:'daily-coordinator-alpha-sub',sessionId:'coord-alpha-sid',projects:['alpha'],scope};
const other: DualActor={identity:'coordinator',sub:'daily-coordinator-beta-sub',sessionId:'coord-beta-sid',projects:['beta','alpha'],scope};
const executor: DualActor={identity:'executor',sub:'daily-executor-alpha-sub',sessionId:'executor-alpha-sid',projects:['alpha'],scope};
let company:CompanyDatabase, proc:ReturnType<typeof Bun.spawn>,dir:string,origin:string,jwks:ReturnType<typeof Bun.serve>,server:ReturnType<typeof Bun.serve>,priv:CryptoKey;
const password='daily-fork-synthetic-root-only';
const sessions=new Map<string,string>();
let originalFetch:typeof fetch;
async function credentials(sub:string,owner=false,sid?:string){
  const auth=await new SignJWT({sub,scope:owner?'openid':'openid product.iterate',ac:owner?'owner':'agent',rl:owner?['Owner']:[],ns,db:'main',client_id:'fixture-daily'})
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
async function cloud(input:unknown,subject='daily-owner'){
  const headers:Record<string,string>={'content-type':'application/json'};
  if(subject)headers.authorization='Bearer '+await credentials(subject,true);
  const response=await fetch(origin+'/api/cmd',{method:'POST',headers,body:JSON.stringify({command:'mcp.daily_report.list',input})});
  return {status:response.status,body:await response.json() as any,type:response.headers.get('content-type')};
}
async function rpc(actor:DualActor,method:string,params?:unknown){
  const response=await fetch(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+await credentials(actor.sub,false,actor.sessionId),
    'content-type':'application/json',accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  return {status:response.status,body:await response.json() as any};
}
const d=async(actor:DualActor,args:Record<string,unknown>)=>await dailyReport(company.db,actor,args) as any;
const event=async(actor:DualActor,tid:string,v:number,action:string,at:string)=>{
  const key=tid+':'+String(v).padStart(10,'0'),r=new RecordId('audit','dual:'+key);
  await company.db.query('CREATE ONLY $r CONTENT $row;', {r,row:{kind:'dual_event',eventKey:key,taskId:tid,version:v,action,at,project:actor.projects[0],coordinatorSub:actor.sub,scope,tenantId:tenant,message:'历史原文不能进入事实摘要'}});
};
const task=async(actor:DualActor,tid:string,state:string,v:number,additional:Record<string,unknown>={})=>{
 await company.db.query('CREATE ONLY $r CONTENT $body; UPDATE ONLY $r SET updatedAt=time::now(),stateEnteredAt=time::now()-3h;',{
  r:new RecordId('company_meta','dual:task:'+tid),body:{kind:'dual_task',taskId:tid,title:'任务 '+tid,project:actor.projects[0],coordinatorSub:actor.sub,scope,tenantId:tenant,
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
 const facts=await d(coordinator,{action:'collect',date:'2026-03-08',timezone:'America/New_York',project:'alpha'});
 expect(facts.start).toBe('2026-03-08T05:00:00.000Z');expect(facts.end).toBe('2026-03-09T04:00:00.000Z');
 expect(facts.stats).toMatchObject({created:2,dispatched:1,claimed:1,blocked:1,done:0,lease_expired:1,stale_queued:2});
 expect(facts.stateCounts).toMatchObject({queued:3,claimed:1});expect(facts.staleQueuedUnknown).toBe(1);
 expect(facts.tasks.find((t:any)=>t.taskId===tid)).toMatchObject({state:'queued',version:6,blockCount:1,latestAction:'accept'});
 expect(facts.tasks.find((t:any)=>t.taskId===tid).queuedSeconds).toBeGreaterThan(7200);
 expect(facts.tasks.find((t:any)=>t.taskId===active)).toMatchObject({lastHeartbeatAt:'2026-03-08T08:00:00.000Z',progressNote:'CI 进行中',executor:{label:'执行甲'}});
 expect(JSON.stringify(facts)).not.toContain('历史原文不能进入事实摘要');expect(JSON.stringify(facts)).not.toContain(foreign);
 expect(JSON.stringify(facts)).not.toContain('private-lease-marker');expect(JSON.stringify(facts)).not.toContain(executor.sub);
 const sh=await d(coordinator,{action:'collect',date:'2026-03-08'});
 expect(sh.timezone).toBe('Asia/Shanghai');expect(sh.start).toBe('2026-03-07T16:00:00.000Z');
 await expect(d(coordinator,{action:'collect',date:'2026-02-30'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',date:'2026-03-08',timezone:'invalid/tz'})).rejects.toMatchObject({code:'invalid'});
 await expect(d(coordinator,{action:'collect',date:'2026-03-08',project:'beta'})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(executor,{action:'collect',date:'2026-03-08'})).rejects.toMatchObject({code:'forbidden'});
 const list=await rpc(coordinator,'tools/list');expect(list.status).toBe(200);expect(list.body.result.tools.map((x:any)=>x.name)).toContain('daily_report');
 const execList=await rpc(executor,'tools/list');expect(execList.status).toBe(200);expect(execList.body.result.tools.map((x:any)=>x.name)).not.toContain('daily_report');
 const actual=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:{action:'collect',date:'2026-03-08',timezone:'America/New_York',project:'alpha'}});
 expect(actual.status).toBe(200);expect(actual.body.result.isError).not.toBe(true);expect(actual.body.result.structuredContent.stats).toEqual(facts.stats);
 const forbidden=await rpc(executor,'tools/call',{name:'daily_report',arguments:{action:'collect',date:'2026-03-08'}});
 expect(forbidden.status).toBe(200);expect(forbidden.body.result.isError).toBe(true);expect(forbidden.body.result.structuredContent.error.code).toBe('forbidden');
},30000);

run('真实公司 fork：协调者起稿、幂等修订、CAS、不可变历史、权限失效及老板真HTTP只读分页',async()=>{
 const linked=await ownerOpen(company.db,{coordinatorSub:coordinator.sub,project:'alpha',title:'实际域创建任务',message:'验收日报事实',requestKey:'daily-linked-task'},'fixture-owner') as any;
 const date='2026-03-08',base={action:'publish',date,project:'alpha',title:'甲日报',reportMarkdown:'## 实测\n真实正文 v1\n<script>alert(1)</script>',taskIds:[linked.taskId],stats:{created:0,claimed:1},requestKey:'report-one'};
 const result=await rpc(coordinator,'tools/call',{name:'daily_report',arguments:base});
 expect(result.status).toBe(200);expect(result.body.result.isError).not.toBe(true);
 const first=result.body.result.structuredContent;expect(first.version).toBe(1);expect((await d(coordinator,base))).toEqual(first);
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
 expect(old.report.reportMarkdown).toBe(base.reportMarkdown);expect(old.report.stats).toEqual(base.stats);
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
