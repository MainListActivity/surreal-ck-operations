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
import {dailyReport,ownerDailyReport} from '../../src/daily-report.ts';
import {sha256Hex} from '../../src/sha256.ts';
import {dualSeatRecord} from '../../src/dual-seats.ts';
import {requestTenantDailyReport} from '../../src/daily-report-schedule.ts';
import {dailyJournalRef,dailyDbNow,dailyReportWindow} from '../../src/daily-report-clock.ts';
import {tenantHasDailyActivity} from '../../src/tenant-daily-report.ts';
import {ownerDailyReporterConfig} from '../../src/daily-reporter.ts';
import {dualCall,type DualActor} from '../../src/dual-queue.ts';
import worker from '../src/worker.ts';
import type {Env} from '../src/env.ts';

const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
const tenant='daily-report-fixture', ns='daily_report_fixture',scope='product.iterate' as const;
const issuer='https://daily-report-idp.fixture.invalid/t/company';
const coordinator: DualActor={identity:'coordinator',coordinatorId:'thread_alpha',sub:'daily-coordinator-alpha-sub',sessionId:'coord-alpha-sid',projects:['alpha'],scope};
const other: DualActor={identity:'coordinator',coordinatorId:'session_beta',sub:'daily-coordinator-beta-sub',sessionId:'coord-beta-sid',projects:['beta','alpha'],scope};
const executor: DualActor={identity:'executor',sub:'daily-executor-alpha-sub',sessionId:'executor-alpha-sid',projects:['sck_company'],tenantId:tenant,scope};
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
 const fork=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
 if(!Bun.spawnSync([fork,'version']).stdout.toString().includes('native-quota'))throw new Error('only company fork permitted');
 proc=Bun.spawn([fork,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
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
 for(const project of ['alpha','beta','sck_company'])await company.db.query("UPSERT ONLY $p CONTENT {name:$name,repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',project),name:project});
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

type I=Record<string,unknown>;
const callReport=(a:DualActor,body:I)=>dailyReport(company.db,a,body) as Promise<any>;
const setReporter=(args:I)=>ownerDailyReporterConfig(company.db,'mcp.daily_report.config.set',args,tenant,'daily-owner');
const scene=(a:DualActor,fields:I)=>({coordinatorId:a.coordinatorId,...fields});
const pref='daily-tenant-';
let eventKey:string, body:I, savedReport:string, dayKey:string;
run('全公司真库：跨项目、跨席位固定窗口，静默日及边界无重复、快照与事件计数分开',async()=>{
 const now=await dailyDbNow(company.db),manual=dailyReportWindow(now,0,'manual');
 await setReporter({reporterSub:executor.sub,expectedRevision:0,requestKey:'owner-fixture-enable'});
 const quiet='nudge-only',ledger=async(a:DualActor,id:string,v:number,act:string,ms:number)=>event(a,id,v,act,new Date(now.getTime()+ms).toISOString());
 await task(coordinator,quiet,'queued',3);await ledger(coordinator,quiet,1,'nudge',-1000);await ledger(coordinator,quiet,2,'heartbeat',-900);
 const foreignA={...other,projects:['beta']};
 const seedOther=async()=>{
  const foreign={...other,tenantId:'wrong-tenant',projects:['elsewhere']},id='foreign-secret-task',v=1;
  await company.db.query('CREATE ONLY $r CONTENT $e;',{r:new RecordId('audit','dual:'+id+':0000000001'),e:{
   kind:'dual_event',taskId:id,version:v,action:'accept',at:new Date(now.getTime()-400).toISOString(),project:foreign.projects[0],tenantId:foreign.tenantId}});
 };
 await seedOther();expect(await tenantHasDailyActivity(company.db,tenant,manual.windowStart,manual.windowEnd)).toBe(false);
 const previews=await callReport(executor,{action:'collect'});expect(previews.quiet).toBe(true);expect(previews.taskIds).toEqual([]);
 const ids=['accepted','submitted','claimed','blocked','cancelled'].map(k=>pref+k);
 await task(coordinator,ids[0]!,'done',2);await ledger(coordinator,ids[0]!,1,'coordinator_open',-86400000);await ledger(coordinator,ids[0]!,2,'accept',-2000);
 await task(coordinator,ids[1]!,'awaiting_reply',2);await ledger(coordinator,ids[1]!,1,'dispatch',-5600);await ledger(coordinator,ids[1]!,2,'report',-1200);
 await task(foreignA,ids[2]!,'claimed',1);await ledger(foreignA,ids[2]!,1,'claim',-4000);
 await task(foreignA,ids[3]!,'blocked',1);await ledger(foreignA,ids[3]!,1,'block',-3000);
 await task(foreignA,ids[4]!,'done',1,{resolution:'cancelled'});await ledger(foreignA,ids[4]!,1,'owner_cancel',-500);
 const edge=pref+'edge';await task(coordinator,edge,'open',1);await ledger(coordinator,edge,1,'owner_open',0);
 expect(await tenantHasDailyActivity(company.db,tenant,manual.windowStart,manual.windowEnd)).toBe(true);
 // A synthetic scheduler marker stabilizes the exact millisecond window for this domain test.
 // The scheduler suite separately proves the real generation, verification and delivery path.
 eventKey='event-fixture';dayKey=manual.date;
 await company.db.query('CREATE ONLY $r CONTENT $record;',{
  r:dailyJournalRef(tenant),record:{kind:'daily_event_log',tenantId:tenant,seq:1,entries:[{seq:1,name:'daily_report.due',key:eventKey,recipient:executor.sub,bindingRevision:1,expiresAt:manual.expiresAt,
   data:{...manual,mode:'manual',idempotencyKey:eventKey,project:'sck_company',eventKind:'daily_report.due'}}]}});
 const facts=await callReport(executor,{action:'collect',idempotencyKey:eventKey});
 expect(facts.taskIds).toEqual([...ids].sort());expect(facts.date).toBe(manual.date);
 expect(facts.stats).toMatchObject({done:1,owner_cancel:1,blocked:1,claimed:1,awaiting_reply:1,created:1,dispatched:1,reworked:0});
 expect(facts.stateCounts).toEqual({done:1,cancelled:1,awaiting_reply:1,blocked:1,claimed:1});expect(facts.byProject.map((p:any)=>p.project)).toEqual(['alpha','beta']);
 expect(facts.byProject[0].stats).toMatchObject({done:1,awaiting_reply:1,owner_cancel:0});expect(facts.byProject[1].stats).toMatchObject({done:0,owner_cancel:1});
 expect(facts.tasks.every((t:any)=>typeof t.latestAt==='string'&&t.latestAt.endsWith('Z'))).toBe(true);
 expect(JSON.stringify(facts)).not.toContain('历史原文不能进入事实摘要');expect(JSON.stringify(facts)).not.toContain('foreign-secret-task');
 expect(facts.version).toBe(0);expect(facts.reportKind).toBe('tenant');
 await expect(callReport(executor,{action:'collect',idempotencyKey:'fake'})).rejects.toMatchObject({code:'forbidden'});
 await expect(callReport(executor,{action:'collect',idempotencyKey:eventKey,date:'2001-01-01'})).rejects.toMatchObject({code:'invalid'});
 await expect(callReport(executor,{action:'collect',tenantId:'wrong-tenant'})).rejects.toMatchObject({code:'invalid'});
 body={action:'publish',title:'全公司日报',reportMarkdown:'## alpha\n真实验收\n## beta\n待回复与取消须单列。',idempotencyKey:eventKey,requestKey:'first',expectedVersion:0,
    date:facts.date,windowStart:facts.windowStart,windowEnd:facts.windowEnd,stats:facts.stats,taskIds:facts.taskIds};
 // Never alter a task or consume a coding lease during collect/publish/rejections.
 const [before]=await company.db.query<[unknown[]]>("SELECT * FROM company_meta WHERE kind='dual_task' ORDER BY taskId;");
 await expect(callReport(executor,{...body,taskIds:[]})).rejects.toMatchObject({code:'conflict'});
 await expect(callReport(executor,{...body,stats:{...facts.stats,done:12}})).rejects.toMatchObject({code:'conflict'});
 await expect(callReport(executor,{...body,expectedVersion:1})).rejects.toMatchObject({code:'conflict'});
 for(const text of ['password: synthetic-private-pw','https://r2.invalid/x?X-Amz-Signature=synthetic-signature','https://example.invalid/?%63ode=secret'])await expect(callReport(executor,{...body,reportMarkdown:text})).rejects.toMatchObject({code:'invalid'});
 const first=await callReport(executor,body);expect(first).toMatchObject({version:1,date:dayKey,reportId:facts.reportId});savedReport=first.reportId;
 expect(await callReport(executor,body)).toEqual(first);
 const [after]=await company.db.query<[unknown[]]>("SELECT * FROM company_meta WHERE kind='dual_task' ORDER BY taskId;");
 expect(after).toEqual(before);
 const dueFact=await company.db.select<{entries:{key:string;archivedVersion:number;archivedAt:string}[]}>(dailyJournalRef(tenant));
 expect(dueFact?.entries[0]).toMatchObject({key:eventKey,archivedVersion:1});
 expect(Date.parse(dueFact!.entries[0]!.archivedAt)).toBeGreaterThan(0);
},45000);

run('真库归档：同报告 CAS 单赢家、不可变修订与快照；旧权限撤回和凭据不进入归档',async()=>{
 await expect(callReport(executor,{...body,requestKey:'duplicate-due-new-key',expectedVersion:1})).rejects.toMatchObject({code:'conflict'});
 const second=await requestTenantDailyReport(company.db,tenant,undefined,'new-owner-request');
 const fresh=await callReport(executor,{action:'collect',idempotencyKey:second.idempotencyKey});
 const next={...body,stats:fresh.stats,taskIds:fresh.taskIds,date:fresh.date,windowStart:fresh.windowStart,windowEnd:fresh.windowEnd,
   idempotencyKey:second.idempotencyKey,expectedVersion:1};
 const racy=new Proxy(company.db,{get(target,prop,receiver){
   if(prop==='query')return async(sql:string,vars?:I)=>{
     if(sql.includes('LET $matched='))await target.query('UPDATE ONLY $r SET version+=1;', {r:new RecordId('company_meta','dual:task:'+pref+'accepted')});
     return target.query(sql,vars);
   };
   const v=Reflect.get(target,prop,receiver);return typeof v==='function'?v.bind(target):v;
 }}) as Surreal;
 // A task changed after the server compared caller counts/IDs but before archive start.
 await expect(dailyReport(racy,executor,{...next,requestKey:'isolated-race'})).rejects.toMatchObject({code:'conflict'});
 expect((await ownerDailyReport(company.db,{action:'get',reportId:savedReport},tenant) as any).report.version).toBe(1);
 const both=await Promise.allSettled(['a','b'].map(i=>callReport(executor,{...next,requestKey:'second-'+i,reportMarkdown:'二版 '+i})));
 expect(both.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 expect(both.filter(x=>x.status==='rejected')).toHaveLength(1);
 const win=both.find(x=>x.status==='fulfilled')! as PromiseFulfilledResult<any>;expect(win.value).toMatchObject({version:2,reportId:savedReport});
 expect(await callReport(executor,body)).toMatchObject({version:1,reportId:savedReport});
 await expect(callReport(executor,{...body,title:'不同內容'})).rejects.toMatchObject({code:'conflict'});
 for(const a of [coordinator,other])await expect(callReport(a,{...body,coordinatorId:a.coordinatorId})).rejects.toMatchObject({code:'forbidden'});
 const historical=await callReport(executor,{action:'get',reportId:savedReport,version:1,limit:1});
 expect(historical.report.reportMarkdown).toBe(body.reportMarkdown);expect(historical.report.byProject).toHaveLength(2);
 expect(historical.revisions[0].version).toBe(2);
 expect((await callReport(executor,{action:'get',reportId:savedReport,after:historical.nextCursor,limit:1})).revisions.map((r:any)=>r.version)).toEqual([1]);
 let list=await ownerDailyReport(company.db,{action:'list',date:dayKey,project:'beta'},tenant) as any;
 expect(list.reports.filter((r:any)=>r.reportKind==='tenant')).toHaveLength(1);
 await expect(callReport(coordinator,scene(coordinator,{action:'get',reportId:savedReport}))).rejects.toMatchObject({code:'forbidden'});
 const [journal]=await company.db.query<[any[]]>("SELECT * FROM audit WHERE kind='dual_daily_revision';");
 expect(journal.filter(r=>r.reportId===savedReport).map(r=>r.version).sort()).toEqual([1,2]);
 const material=JSON.stringify(journal);expect(material).not.toContain('synthetic-private-pw');expect(material).not.toContain('synthetic-signature');
 await company.db.query('UPDATE ONLY $r SET state="open";',{r:new RecordId('company_meta','dual:task:'+pref+'blocked')});
 const latest=await ownerDailyReport(company.db,{action:'get',reportId:savedReport},tenant) as any;
 expect(latest.report.tasks.find((t:any)=>t.taskId===pref+'blocked').state).toBe('blocked'); // frozen at publication
},45000);

run('历史同日两席只读保留；老板 get/list 真 HTTP、分页/租户/投影及授权边界',async()=>{
 const oldDate='2026-12-31',foreign='different-private-tenant',now=new Date().toISOString();
 const historic=async(a:DualActor,tag:string,t=tenant)=>{
  const id=sha256Hex(tag);await company.db.query('CREATE ONLY $h CONTENT $r;',{
   h:new RecordId('company_meta','dual:daily:'+id),r:{kind:'dual_daily_report',reportId:id,date:oldDate,coordinatorSub:a.sub,coordinatorId:a.coordinatorId,tenantId:t,scope,
   project:'alpha',projects:['alpha'],version:1,title:'历史 '+tag,reportMarkdown:'历史不改 '+tag,taskIds:[],stats:{created:2},updatedAt:now,createdAt:now}});
  return id;
 };
 const h1=await historic(coordinator,'history-a'),h2=await historic(other,'history-b'),outsider=await historic(coordinator,'foreign',foreign);
 const page=await cloud({action:'list',date:oldDate,limit:1});
 expect(page.status).toBe(200);expect(page.body.result.reports).toHaveLength(1);expect(page.body.result.reports[0].reportKind).toBe('legacy');
 await expect(callReport(executor,{action:'get',reportId:h1})).rejects.toMatchObject({code:'forbidden'});
 expect((await callReport(executor,{action:'list',date:oldDate})).reports).toEqual([]);
 const page2=await cloud({action:'list',date:oldDate,limit:1,after:page.body.result.nextCursor});
 expect(new Set([...page.body.result.reports,...page2.body.result.reports].map(r=>r.reportId))).toEqual(new Set([h1,h2]));
 expect(page2.body.result.nextCursor).toBeUndefined();
 expect((await cloud({action:'get',reportId:h1})).body.result.report.reportMarkdown).toBe('历史不改 history-a');
 expect((await cloud({action:'get',reportId:outsider})).status).toBe(403);
 expect((await cloud({action:'list'},'')).status).toBe(401);expect((await cloud({action:'list'},'untrusted')).status).toBe(403);
 expect((await cloud({action:'list',tenantId:foreign})).status).toBe(400);expect((await cloud({action:'list',limit:100})).status).toBe(400);
 await expect(ownerDailyReport(company.db,{action:'list'})).rejects.toMatchObject({code:'not_configured'});
 expect((await d(coordinator,{action:'list',date:oldDate})).reports.map((r:any)=>r.reportId)).toEqual([h1]);
 await expect(d(coordinator,{action:'get',reportId:h2})).rejects.toMatchObject({code:'forbidden'});
 await expect(d(coordinator,{...body,date:oldDate,requestKey:'legacy-no-write'})).rejects.toMatchObject({code:'forbidden'});
},45000);

run('真 HTTP 主笔只多 daily_report，未知主体不提升、撤销后拒绝、CAS 之前权限与 session 再核验',async()=>{
 // Privilege comes only from the owner toggle, not an employee/project claim in the body.
 const list=await rpc(executor,'tools/list');
 expect(list.status).toBe(200);const names=list.body.result.tools.map((t:any)=>t.name);
 expect(names).toContain('daily_report');for(const n of ['coordination_dispatch','coordination_create','coordination_team','coordination_seat'])expect(names).not.toContain(n);
 const deny=await rpc(executor,'tools/call',{name:'coordination_dispatch',arguments:{action:'accept'}});
 expect(deny.status).toBe(403);
 const actual=await rpc(executor,'tools/call',{name:'daily_report',arguments:{action:'collect'}});
 expect(actual.status).toBe(200);expect(actual.body.result?.structuredContent?.reportId).toBe(savedReport);
 await setReporter({reporterSub:null,expectedRevision:1,requestKey:'remove-reporter'});
 const offList=await rpc(executor,'tools/list');expect(offList.status).toBe(200);expect(offList.body.result.tools.map((t:any)=>t.name)).toEqual(names.filter((n:string)=>n!=='daily_report'));
 expect((await rpc(executor,'tools/call',{name:'daily_report',arguments:{action:'list'}})).status).toBe(403);
 await expect(callReport(executor,body)).rejects.toMatchObject({code:'forbidden'});
 await setReporter({reporterSub:executor.sub,expectedRevision:2,requestKey:'restore-reporter'});
 await expect(callReport(executor,{action:'collect',idempotencyKey:eventKey})).rejects.toMatchObject({code:'forbidden'}); // grant generation changed
},45000);

run('生产路径隔离真 HTTP：老板手动刷新 → 当前主笔 collect → publish → Owner 精确复查；旧事件重放不产生重复修订',async()=>{
 const call=async(args:I)=>rpc(executor,'tools/call',{name:'daily_report',arguments:args});
 const ref={action:'collect',idempotencyKey:'not-an-event'};
 expect((await call(ref)).body.result.structuredContent.error.code).toBe('forbidden');
 const request=await cloud({requestKey:'owner-real-window'},'daily-owner','mcp.daily_report.request');
 expect(request.status).toBe(200);expect(request.body.result.status).toBe('pending');
 const due=request.body.result.idempotencyKey;expect(typeof due).toBe('string');
 expect((await cloud({requestKey:'owner-real-window'},'daily-owner','mcp.daily_report.request')).body.result.idempotencyKey).toBe(due);
 const facts=(await call({action:'collect',idempotencyKey:due})).body.result.structuredContent;
 expect(facts.reportId).toBe(savedReport);expect(facts.version).toBe(2);
 const args={action:'publish',idempotencyKey:due,requestKey:'third',expectedVersion:facts.version,stats:facts.stats,taskIds:facts.taskIds,title:'真实 HTTP 到达',reportMarkdown:'合成：按项目列出真实窗口。'};
 const saved=await call(args);
 expect(saved.status).toBe(200);expect(saved.body.result.structuredContent).toMatchObject({version:3,reportId:savedReport});
 const again=await call(args);expect(again.body.result.structuredContent).toEqual(saved.body.result.structuredContent);
 const detail=await cloud({action:'get',reportId:savedReport,version:3});
 expect(detail.status).toBe(200);expect(detail.body.result.report).toMatchObject({reportKind:'tenant',version:3,statsSource:'database',reportMarkdown:args.reportMarkdown,taskIds:facts.taskIds});
 expect(detail.body.result.report.byProject).toEqual(facts.byProject);
 const listing=await cloud({action:'list',date:dayKey});expect(listing.body.result.reports.filter((r:any)=>r.reportKind==='tenant')).toHaveLength(1);
 const narrowed=await cloud({action:'list',date:dayKey,project:'beta'});expect(narrowed.body.result.reports[0].reportId).toBe(savedReport);
 // Receipt replay still works after the window expires, but a new request cannot publish using it.
 await company.db.query(`UPDATE ONLY $r SET entries=entries.map(|$e| IF $e.key=$k {object::extend($e,{expiresAt:'2001-01-02T08:00:00.000Z'})} ELSE {$e});`,{r:dailyJournalRef(tenant),k:due});
 expect((await call(args)).body.result.structuredContent).toEqual(saved.body.result.structuredContent);
 expect((await call({...args,requestKey:'expired-new',expectedVersion:3})).body.result.structuredContent.error.code).toBe('forbidden');
 expect((await cloud({action:'get',reportId:savedReport})).body.result.report.version).toBe(3);
},45000);
