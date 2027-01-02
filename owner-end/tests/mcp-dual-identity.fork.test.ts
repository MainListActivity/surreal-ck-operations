import {legacyOwnerTask} from './fixtures/legacy-owner-task.ts';
/** The real HTTP MCP SDK entrypoint with fresh company fork and synthetic enrolled principals. */
import { afterAll,beforeAll,expect,test } from 'bun:test';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId,Surreal } from 'surrealdb';
import { CompanyDatabase } from '../../src/database.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { coordinationRecord } from '../../src/coordination.ts';
import { MCP_PRINCIPALS_RECORD } from '../../src/mcp-principals.ts';
import { ownerOpen, expireDualLeases } from '../../src/dual-queue.ts';
import { installLandscapeSource } from '../../src/landscape.ts';
import { keyFixture,signToken,testConfig,type KeyFixture } from './_support.ts';
import { runOwnerCommandOn } from '../src/commands.ts';
import { installMcpRunners } from '../src/mcp-runner-host.ts';
import { handleCompanyMcp,type McpDeps } from '../src/mcp.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1';
const run=test.skipIf(!enabled);
const origin='https://dual-http.fixture.invalid', tenant='fixture-company', ns='dual_http_fixture', scope='product.iterate';
const password='dual-http-fork-fixture-only';
const coordinator='coord-http',executor='exec-http',outsider='outsider-http';
let reportStore:import('../../src/r2-report-store.ts').ReportStore|undefined;
let company:CompanyDatabase, proc:ReturnType<typeof Bun.spawn>,dir:string,url:string,key:KeyFixture;
const sessions=new Map<string,string>();
const keyOf=()=>crypto.randomUUID();
const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-only'});
async function connect(){
 const db=new Surreal();await db.connect(url);await db.signin({username:'root',password});
 await db.use({namespace:ns,database:'main'});return db;
}
beforeAll(async()=>{
 if(!enabled)return;
 installNodeHost();dir=mkdtempSync(join(tmpdir(),'sck-dual-http-'));
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});
 const port=probe.port!;probe.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break}}catch{}await Bun.sleep(40);}
 if(!ready)throw new Error('company fixture fork unavailable');
 url='ws://127.0.0.1:'+port+'/rpc';
 company=new CompanyDatabase({url,rootUser:'root',rootPassword:password,namespace:ns,database:'main'});
 await company.connect();await company.db.use({namespace:ns,database:'main'});await company.bootstrap();
 for(const project of ['alpha','beta'])await company.db.query("UPSERT ONLY $p CONTENT {name:$name,repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',project),name:project});
 const actors=[{sub:coordinator,identity:'coordinator',project:'alpha'},{sub:executor,identity:'executor',project:'alpha'},{sub:outsider,identity:'executor',project:'beta'}];
 await company.db.query('UPSERT ONLY $row SET principals=$principals;',{row:MCP_PRINCIPALS_RECORD,principals:actors.map(a=>({
  sub:a.sub,label:a.sub,providers:[a.identity==='coordinator'?'company-coordinator':'cloud-agent'],enabled:true,
  cloudAgent:{identityKey:a.sub,tenantId:tenant,scope,identity:a.identity}
 }))});
 for(const a of actors)await company.db.query('CREATE ONLY $row CONTENT $grant;',{row:coordinationRecord('grant',a.sub),
  grant:{subject:a.sub,enabled:true,projects:[a.project],tasks:[],roles:['engineering'],codeProjects:[a.project]}});
 key=await keyFixture();
 ok(await call(coordinator,'coordination_seat',{action:'open',coordinatorId:'thread_fixture',scope,projects:['alpha'],requestKey:'http-seat'}));
},90000);
afterAll(async()=>{
 if(!enabled)return;
 await company?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
 if(dir)rmSync(dir,{recursive:true,force:true});
});
async function rpc(subject:string,method:string,params:unknown,sessionId=subject+'-sid',overrides:Partial<McpDeps>={},access?:string,path='/api/mcp'){
 const auth=access??await signToken(key,{sub:subject,ac:'agent',scope,identity:'untrusted',sessionId:'untrusted-session'}, {audience:origin+'/api/mcp'});
 sessions.set(auth,sessionId);
 const introspect=async(input:RequestInfo|URL,init?:RequestInit)=>{
  const request=new Request(input,init),raw=await request.formData();
  const sid=sessions.get(String(raw.get('token')));
  return Response.json(sid?{active:true,session_id:sid}:{active:false});
 };
 const deps:McpDeps={cfg,reportStore,keys:key.keys,sessions:{gateway:connect,owner:connect,automation:connect,viewer:connect},fetch:introspect as unknown as typeof fetch,...overrides};
 const response=await handleCompanyMcp(new Request(origin+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json',accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),deps);
 return {status:response.status,body:await response.json() as any};
}
async function call(subject:string,name:string,args:unknown,overrides:Partial<McpDeps>={}){
 const scoped=subject===coordinator&&['coordination_task','coordination_progress','coordination_dispatch','coordination_create','daily_report','work_next'].includes(name);
 const r=await rpc(subject,'tools/call',{name,arguments:scoped?{coordinatorId:'thread_fixture',...args as object}:args},undefined,overrides);
 expect(r.status).toBe(200);
 return r.body;
}
function ok(body:any){expect(body.error).toBeUndefined();expect(body.result.isError).not.toBe(true);return body.result.structuredContent;}
function denied(body:any){expect(body.error!==undefined||body.result?.isError===true).toBe(true);}

run('会话已发指令：跨席位、实际领取、历史快照、游标、全文、推荐与拒绝均走真实 MCP/公司库',async()=>{
 const slot='cloud:'+executor,seat='thread_fixture',paseo='paseo:11111111-1111-4111-8111-111111111111';
 const heads:Record<string,string>={};
 async function put(task:string,v:number,op:string,data:Record<string,unknown>={}){
   const eventKey=task+':'+String(v).padStart(10,'0');
   await company.db.query('CREATE ONLY $id CONTENT $body;', {id:new RecordId('audit','dual:'+eventKey),
      body:{kind:'dual_event',eventKey,taskId:task,version:v,at:'2027-01-01T00:00:00.000Z',project:'alpha',scope,tenantId:tenant,
        coordinatorSub:'historical-coord',coordinatorId:'historical-seat',action:op,actor:'historical-coord',message:'公司已发指令 '+task,state:'queued',...data}});
   return eventKey;
 }
 const fixture='history-real-entry';
 await company.db.query("CREATE ONLY $id CONTENT $body;",{id:new RecordId('company_meta','dual:task:'+fixture),
   body:{kind:'dual_task',taskId:fixture,project:'alpha',tenantId:tenant,scope,title:'合成会话审计',affinity:{modules:['runner'],taskType:'test'}}});
 const harmless='查'.repeat(170)+'\n禁止 /api/agent-login 进入模板。\n    热更新与抗压缩感知：\n    保持原有上下文和缩进。';
 const examples='historical\n占位示例：scheme://user:pass@、ghp_、eyJ...\n  第二节：这一整段照常展示。';
 const safeHeaders=examples+'\nCookie: [redacted]\nAuthorization: [redacted]';
 heads.direct=await put(fixture,1,'dispatch',{executorSessionId:slot,message:harmless});
 heads.secret=await put(fixture,2,'nudge',{executorSessionId:slot,message:examples+'\nCookie: id=fake-a; sid=fake-b\nAuthorization: Basic fake-c'});
 await put(fixture,3,'report',{executorSessionId:slot,message:'不应出现在已发指令中的内部报告'});
 heads.pool=await put(fixture,4,'next',{recipientSessions:[slot,paseo]});
 await put(fixture,5,'claim',{actor:executor,executorSub:executor,executorSessionId:slot});
 await put(fixture,6,'supplement',{recipientSessions:[slot,paseo],message:'已换另一执行者的池内下一指令'});
 await put(fixture,7,'claim',{actor:executor,executorSub:executor,executorSessionId:paseo});
 await put(fixture,8,'block',{actor:executor,executorSub:executor,executorSessionId:paseo});
 heads.legacy=await put(fixture,9,'rework',{recipientSub:executor});
 await put(fixture,10,'owner_message',{executorSessionId:slot});
 await put(fixture,11,'reply_owner',{executorSessionId:slot});
 await put('history-real-unclaimed',1,'dispatch',{recipientSessions:[slot]});
 for(const data of [{tenantId:'other-tenant'},{project:'beta'},{scope:'product.ops'},{actor:'not-the-coordinator'}]){
   await put('history-real-out-'+keyOf(),1,'dispatch',{executorSessionId:slot,...data,message:'outside-projection-never-display'});
 }
 const hist=async(input:Record<string,unknown>)=>call(coordinator,'coordination_team',{action:'history',coordinatorId:seat,executorSessionId:slot,...input});
 const first=ok(await hist({limit:2}));expect(first.events.map((x:any)=>x.eventKey)).toEqual([heads.legacy,heads.pool]);
 expect(first.events[0].taskTitle).toBe('合成会话审计');expect(first.events[1].modules).toEqual(['runner']);
 expect(first.events[0]).not.toHaveProperty('message');expect(first.nextCursor).toBeTruthy();
 const second=ok(await hist({limit:2,cursor:first.nextCursor}));expect(second.events.map((x:any)=>x.eventKey)).toEqual([heads.secret,heads.direct]);
 expect(second.nextCursor).toBeNull();expect(second.events[0].messagePreview).toBe(safeHeaders);expect(second.events[0].messageLength).toBe([...safeHeaders].length);
 expect(second.events[1].messageLength).toBe([...harmless].length);expect(Array.from(second.events[1].messagePreview)).toHaveLength(144);
 expect(ok(await hist({eventKey:heads.direct})).event.message).toBe(harmless);
 expect(ok(await hist({eventKey:heads.secret})).event.message).toBe(safeHeaders);
 expect(ok(await hist({executorSessionId:paseo})).events.map((x:any)=>x.eventKey)).toEqual([fixture+':0000000006']);
 denied(await hist({executorSessionId:paseo,eventKey:heads.direct}));
 denied(await hist({cursor:first.nextCursor,project:'alpha'}));denied(await hist({project:'beta'}));
 denied(await call(executor,'coordination_team',{action:'history',coordinatorId:seat,executorSessionId:slot}));
 const filtered=ok(await hist({eventAction:'nudge'}));expect(filtered.events.map((x:any)=>x.eventKey)).toEqual([heads.secret]);
 const cli=await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.session_roster.history',{sessionId:slot,project:'alpha',eventAction:'nudge'})as any;
 expect(cli.events).toEqual(filtered.events);
 ok(await call(coordinator,'coordination_team',{action:'add',coordinatorId:seat,sessionId:slot}));
 try{
  const recommend=ok(await call(coordinator,'coordination_team',{action:'recommend',coordinatorId:seat,project:'alpha',sessionId:slot}));
  const refs=recommend.sessions[0].recentEvidence;
  expect(refs.map((x:any)=>x.eventKey)).toEqual([heads.legacy,heads.pool,heads.secret]);
  expect(Object.keys(refs[0]).sort()).toEqual(['action','at','eventKey','messagePreview','project','taskId']);
  expect(JSON.stringify(refs)).not.toMatch(/fake-a|fake-b|fake-c|outside-projection|不应出现在/);
 }finally{ok(await call(coordinator,'coordination_team',{action:'remove',coordinatorId:seat,sessionId:slot}));}
},90000);

run('HTTP MCP owner open → coordinator dispatch → executor atomic claim → report → paginated reply and done, with scoped helpers',async()=>{
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',title:'HTTP fixture',message:'老板合成任务说明',requestKey:keyOf()},'fixture-owner') as any;
 await legacyOwnerTask(company.db,task.taskId);
 const statement='synthetic-unique-instruction-981';
 const dispatched=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:statement,requestKey:keyOf(),executorSub:executor}));
 const outsiderClaim=ok(await call(outsider,'work_next',{claim:true}));
 expect(outsiderClaim.status).toBe('idle');expect(JSON.stringify(outsiderClaim)).not.toContain(statement);
 const preview=ok(await call(executor,'work_next',{claim:false}));expect(JSON.stringify(preview)).not.toContain(statement);
 const claimed=ok(await call(executor,'work_next',{claim:true}));
 expect(claimed.status).toBe('claimed');expect(claimed.next.taskId).toBe(task.taskId);
 expect(claimed.next.version).toBeGreaterThan(dispatched.version);
 expect(claimed.playbook.markdown).toContain('touchedModules');
 const same=ok(await call(executor,'work_next',{claim:true,knownPlaybookHash:claimed.playbook.hash}));
 expect(same.playbook).toEqual({version:claimed.playbook.version,hash:claimed.playbook.hash});
 expect(same.next.leaseId).toBe(claimed.next.leaseId);
 expect(preview.playbook).toBeUndefined();expect(outsiderClaim.playbook).toBeUndefined();
 await expect(runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.cancel',{taskId:task.taskId,expectedVersion:claimed.next.version,requestKey:keyOf(),reason:'合成在途保护'})).rejects.toMatchObject({code:'conflict'});
 denied(await call(executor,'mcp.coordination.cancel',{taskId:task.taskId}));
 expect(JSON.stringify(claimed)).toContain(statement);
 // Same input copied to a different subject cannot consume the first subject's lease.
 const reportMarkdown='合成 HTTP SDK 真实测试报告：指令只由对应执行者读取并交卷，结果可核验。';
 const submit={taskId:task.taskId,leaseId:claimed.next.leaseId,requestKey:keyOf(),reportMarkdown};
 denied(await call(outsider,'task_submit',submit));
 denied(await call(executor,'coordination_dispatch',{taskId:task.taskId,expectedVersion:claimed.next.version,action:'accept',message:'invalid',requestKey:keyOf()}));
 const result=ok(await call(executor,'task_submit',submit));
 expect(result.state).toBe('awaiting_reply');
 const replay=ok(await call(executor,'task_submit',submit));expect(replay).toEqual(result);
 const detail=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));expect(JSON.stringify(detail)).toContain(reportMarkdown);
 const page=ok(await call(coordinator,'coordination_task',{taskId:task.taskId,limit:1}));
 expect(page.events).toHaveLength(1);expect(page.nextCursor).toBeDefined();
 const page2=ok(await call(coordinator,'coordination_task',{taskId:task.taskId,after:page.nextCursor,limit:1}));
 expect(page2.events).toHaveLength(1);expect(page2.events[0].eventKey).not.toBe(page.events[0].eventKey);
 const noRepository=await call(executor,'repo_access',{project:'beta'});denied(noRepository);
 expect(noRepository.result.structuredContent.error.code).toBe('forbidden');
 expect(JSON.stringify(noRepository)).not.toContain(statement);
 const note=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:result.version,action:'reply_owner',message:'给老板：报告已到，正在核对，不是验收裁决。',requestKey:keyOf()}));
 expect(note.state).toBe('awaiting_reply');expect(note.reportId).toBe(result.reportId);
 const near=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
 expect(near.lastCoordinatorReply).toContain('给老板：');
 expect(JSON.stringify(ok(await call(executor,'work_next',{claim:false})))).not.toContain('给老板：');
 denied(await call(executor,'coordination_dispatch',{taskId:task.taskId,expectedVersion:note.version,action:'reply_owner',message:'不能假冒协调者',requestKey:keyOf()}));
 const ownerFollow=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',taskId:task.taskId,message:'老板再次确认，需正式裁决。',requestKey:keyOf()},'fixture-owner');
 expect(ownerFollow.lastCoordinatorReply).toContain('给老板：');expect(ownerFollow.state).toBe('awaiting_reply');
 const done=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:ownerFollow.version,action:'accept',message:'协调者确认报告通过',reportId:result.reportId,requestKey:keyOf()}));
 expect(done.state).toBe('done');
 expect((ok(await call(coordinator,'coordination_task',{taskId:task.taskId}))).state).toBe('done');
},90000);

run('HTTP MCP report upload metadata, HEAD, signed report lookup and owner plaintext audit isolation',async()=>{
 const objects=new Map<string,{sizeBytes:number;contentType:string}>();
 const marker='fixture-in-memory-only';
 reportStore={maxBytes:10*1024*1024,preparePut:async(key,file)=>({uploadUrl:'https://fixture.invalid/'+key+'?signature='+marker,headers:{'content-type':file.contentType}}),
 getUrl:async key=>'https://fixture.invalid/'+key+'?signature='+marker,
 head:async key=>objects.get(key)??null,
 remove:async key=>{objects.delete(key);}};
 try{
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',title:'Image report fixture',message:'合成截图验收',requestKey:keyOf()},'fixture-owner') as any;
 await legacyOwnerTask(company.db,task.taskId);
 ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:'上传一张截图',requestKey:keyOf(),executorSub:executor}));
 const claim=ok(await call(executor,'work_next',{claim:true})).next;
 const file={filename:'test.png',contentType:'image/png',sizeBytes:3,sha256:'0'.repeat(64)};
 const ask={taskId:task.taskId,leaseId:claim.leaseId,requestKey:keyOf(),files:[file]};
 denied(await call(outsider,'report_assets_prepare',ask));denied(await call(coordinator,'report_assets_prepare',ask));
 const leaseRef=new RecordId('company_meta','dual:task:'+task.taskId);
 await company.db.query('UPDATE ONLY $r SET lease.expiresAt=time::unix(time::now())+30;',{r:leaseRef});
 const shortExpiry=(await company.db.select<any>(leaseRef))!.lease.expiresAt;
 const assets=ok(await call(executor,'report_assets_prepare',ask)).assets;
 const renewed=(await company.db.select<any>(leaseRef))!;
 expect(renewed.lease.id).toBe(claim.leaseId);expect(renewed.lease.expiresAt).toBeGreaterThan(shortExpiry+7000);
 expect(renewed.version).toBe(claim.version);
 const activityRef=new RecordId('company_meta','dual:activity:'+task.taskId);
 const beforeSubmit=(await company.db.select<any>(activityRef))!;
 expect(beforeSubmit.recentActivity.map((r:any)=>r.tool)).toEqual(['work_next','report_assets_prepare']);
 expect(JSON.stringify(beforeSubmit.recentActivity)).not.toContain(marker);
 expect(assets).toHaveLength(1);expect(assets[0].uploadUrl).toContain(marker);
 const id=assets[0].assetId,key='reports/v1/'+task.taskId+'/'+id;
 const submit={taskId:task.taskId,leaseId:claim.leaseId,requestKey:keyOf(),reportMarkdown:'![合成截图](asset://'+id+')',assetIds:[id],localHint:{hostId:'fixture',path:'/tmp/report.png'}};
 denied(await call(executor,'task_submit',submit));objects.set(key,file);
 const report=ok(await call(executor,'task_submit',submit));expect(report.state).toBe('awaiting_reply');
 expect((await company.db.select<any>(activityRef))!.recentActivity.map((r:any)=>r.tool)).toEqual(['work_next','report_assets_prepare','task_submit']);
 const rendered=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
 expect(rendered.events.find((event:any)=>event.action==='report').reportMarkdown).toContain(marker);
 expect(rendered.events.find((event:any)=>event.action==='report').assets[0].localHint.path).toBe('/tmp/report.png');
 installMcpRunners({reportStore});
 const ownerResult=await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.audit',{taskId:task.taskId});
 expect(JSON.stringify(ownerResult)).toContain(marker);
 const [opsAudits]=await company.db.query<[Array<unknown>]>("SELECT * FROM ops_audit;");
 expect(JSON.stringify(opsAudits)).not.toContain(marker);
 const [audits]=await company.db.query<[Array<unknown>]>("SELECT * FROM audit WHERE taskId=$id;",{id:task.taskId});
 expect(JSON.stringify(audits)).not.toContain(marker);
 expect(JSON.stringify(audits)).toContain('asset://'+id);
 denied(await call(executor,'coordination_task',{taskId:task.taskId}));denied(await call(outsider,'coordination_task',{taskId:task.taskId}));
 }finally{reportStore=undefined;installMcpRunners({});}
},90000);

run('老板协调任务列表：真库六态统计、按身份与关键词过滤、复合游标、历史交卷且不泄露租约或秘密', async()=>{
 const fixtures=['open','queued','claimed','blocked','awaiting_reply','done'] as const;
 const group='board-fixture', cid='board-coord', eid='board-exec';
 await company.db.query('UPDATE ONLY $dir SET principals += $people;',{
  dir:MCP_PRINCIPALS_RECORD,people:[{sub:cid,label:'合成协调者甲',providers:['company-coordinator'],enabled:true,cloudAgent:{identity:'coordinator',identityKey:'board-coord-id',tenantId:tenant,scope}},
    {sub:eid,label:'合成执行者乙',providers:['cloud-agent'],enabled:true,cloudAgent:{identity:'executor',identityKey:'board-exec-id',tenantId:tenant,scope}}]});
 await company.db.query("UPSERT ONLY $p CONTENT {name:'合成项目',repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',group)});
 for(const [i,state] of fixtures.entries()){
  const tid='board-'+i;
  const event=(v:number)=>new RecordId('audit','dual:'+tid+':'+String(v).padStart(10,'0'));
  const latest=['owner_open','dispatch','claim','block','report','accept'][i];
  await company.db.query(`
    CREATE ONLY $row CONTENT $body;
    UPDATE ONLY $row SET updatedAt=d'2026-01-01T00:00:00.123456789Z';
    CREATE ONLY $event CONTENT $entry;
    IF $has_old {CREATE ONLY $older CONTENT $past;};
  `,{row:new RecordId('company_meta','dual:task:'+tid),body:{kind:'dual_task',taskId:tid,version:3,state,title:'Board fixture '+i,project:group,scope,
    tenantId:tenant,coordinatorSub:cid,...(i>0?{target:eid}:{}),participants:i>1?[eid]:[],lastExecutor:i>2?eid:undefined,
    ...(state==='claimed'?{lease:{id:'lease-private-fixture-should-never-escape',sid:'sid-private-fixture',sub:eid,expiresAt:9999999999}}:{}),
    ...(state==='awaiting_reply'||state==='done'?{reportId:'report-'+i}:{})},
    event:event(3),entry:{kind:'dual_event',tenantId:tenant,eventKey:tid+':0000000003',taskId:tid,state,version:3,project:group,coordinatorSub:cid,action:latest,actor:i>1?eid:cid,
      at:'2026-01-01T00:00:00.000Z',message:'受限历史文字 https://auth.maplayer.top/api/agent-login?code=synthetic-private-123；随后继续。'},
    has_old:state==='queued',older:event(1),past:{kind:'dual_event',tenantId:tenant,eventKey:tid+':0000000001',taskId:tid,version:1,project:group,action:'report',actor:eid,message:'只在详情展示的合成测试报告。'}});
 }
 // A similarly named legacy record, and a non-task in the prefix, must never appear.
 await company.db.query("CREATE ONLY company_meta:⟨dual:task:other⟩ CONTENT {kind:'not_a_dual_task',project:$g,state:'claimed',title:'wrong'};",{g:group});
 const list=async(input:Record<string,unknown>={})=>await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.list',input) as any;
 // Even a boss using this tenant's authenticated API cannot override tenant context in the body.
 await company.db.query(`CREATE ONLY $foreign CONTENT {kind:'dual_task',taskId:'board-foreign',tenantId:'foreign-org',version:1,state:'open',
     title:'foreign board marker',project:$project,coordinatorSub:$sub,scope:$scope,updatedAt:time::now()};
   CREATE ONLY $foreign_event CONTENT {kind:'dual_event',tenantId:'foreign-org',coordinatorSub:$sub,project:$project,
     taskId:'board-foreign',version:1,eventKey:'board-foreign:0000000001',action:'owner_open',message:'foreign audit marker'};`,
   {foreign:new RecordId('company_meta','dual:task:board-foreign'),foreign_event:new RecordId('audit','dual:board-foreign:0000000001'),sub:cid,project:group,scope});
 expect((await list({taskId:'board-foreign',tenantId:'foreign-org'})).tasks).toEqual([]);
 const foreignAudit=await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.audit',{taskId:'board-foreign',tenantId:'foreign-org'}) as any;
 expect(foreignAudit.events).toEqual([]);
 const foreignCfg=testConfig({IDP_TENANT_ID:'foreign-org'});
 await expect(runOwnerCommandOn({cfg:foreignCfg},company.db,'fixture-owner','mcp.coordination.open',
   {coordinatorSub:coordinator,project:'alpha',requestKey:'foreign-create',title:'test',message:'test',tenantId:tenant})).rejects.toMatchObject({code:'forbidden'});

 const filter={project:group,coordinatorSub:'合成协调者甲',keyword:'BoArD'};
 const p1=await list({...filter,limit:2});
 expect(p1.counts).toEqual({all:6,open:1,queued:1,claimed:1,blocked:1,awaiting_reply:1,done:1});
 expect(p1.tasks.map((r:any)=>r.taskId)).toEqual(['board-0','board-1']);
 expect(typeof p1.nextCursor).toBe('string');expect(p1.nextCursor).not.toContain('board-1');
 const p2=await list({...filter,after:p1.nextCursor,limit:2}),p3=await list({...filter,after:p2.nextCursor,limit:2});
 expect([...p1.tasks,...p2.tasks,...p3.tasks].map(r=>r.taskId)).toEqual(fixtures.map((_,i)=>'board-'+i));
 expect(p3.nextCursor).toBeUndefined();
 expect(p1.tasks[1]).toMatchObject({hasReport:true,coordinatorIdentityKey:'board-coord-id',coordinatorLabel:'合成协调者甲',executorLabel:'合成执行者乙',projectLabel:'合成项目',latestAction:{action:'dispatch'}});
 expect(p1.tasks[0].hasReport).toBe(false);
 expect(p2.tasks[0].updatedAt).toBe('2026-01-01T00:00:00.123456789Z');
 expect(JSON.stringify(p2)).not.toContain('private-fixture');
 expect(JSON.stringify(p2)).not.toContain('synthetic-private');
 expect(JSON.stringify(p1)).not.toContain('只在详情展示');
 expect(JSON.stringify(p1)).not.toContain('受限历史文字');expect(JSON.stringify(p2)).not.toContain('api/agent-login');
 const byExec=await list({project:group,executorSub:'board-exec-id',state:'blocked'});
 expect(byExec.tasks.map((r:any)=>r.taskId)).toEqual(['board-3']);expect(byExec.counts.all).toBe(5);expect(byExec.counts.open).toBe(0);
 expect((await list({project:group,keyword:'board-2'})).counts.all).toBe(1);
 expect((await list({taskId:'board-5'})).tasks[0].hasReport).toBe(true);
 expect((await list({project:'outside-fixture',keyword:'board'})).counts.all).toBe(0);
 // Count a bounded six-key projection even with more than the maximum page size.
 const bulk=Array.from({length:53},(_,i)=>'bulk-'+String(i).padStart(2,'0'));
 await company.db.query(`FOR $tid IN $tids {CREATE ONLY type::record('company_meta', 'dual:task:'+$tid)
   SET kind='dual_task',taskId=$tid,title='boundary',state='done',version=3,project='bulk',tenantId=$tenant_id,scope=$sc,coordinatorSub=$coord,reportId='past',updatedAt=time::now();};`,{tids:bulk,sc:scope,coord:cid,tenant_id:tenant});
 const wide=await list({project:'bulk',limit:50}),tail=await list({project:'bulk',limit:50,after:wide.nextCursor});
 expect(wide.tasks).toHaveLength(50);expect(wide.counts.done).toBe(53);expect(tail.tasks).toHaveLength(3);expect(tail.nextCursor).toBeUndefined();
 expect(new Set([...wide.tasks,...tail.tasks].map(r=>r.taskId)).size).toBe(53);
 const detail=await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.audit',{taskId:'board-1',limit:10}) as any;
 expect(detail.events.map((e:any)=>e.version)).toEqual([1,3]);
 expect(JSON.stringify(detail)).toContain('只在详情展示');expect(JSON.stringify(detail)).not.toContain('synthetic-private');
 for(const bad of [{limit:0},{limit:51},{state:'doing'},{after:'invalid'},{...filter,state:'done',after:p1.nextCursor}]){
   await expect(list(bad)).rejects.toMatchObject({code:'invalid'});
 }
},30000);

run('HTTP双身份7200秒续租、自然节点历史、拒绝/失权/过期不续、历史时间窗游标及日报工具隔离',async()=>{
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',title:'renewal fixture',message:'合成心跳测试任务',requestKey:keyOf()},'fixture-owner') as any;
 await legacyOwnerTask(company.db,task.taskId);
 const ref=new RecordId('company_meta','dual:task:'+task.taskId), activity=new RecordId('company_meta','dual:activity:'+task.taskId);
 const row=()=>company.db.select<any>(ref);
 const heartbeat=()=>company.db.select<any>(activity);
 const [clock]=await company.db.query<[number]>('RETURN time::unix(time::now());');
 const issued=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:'执行续租测试',requestKey:keyOf(),executorSub:executor}));
 await company.db.query('UPDATE ONLY $ref SET stateEnteredAt=time::now()-31s;',{ref});
 const queued=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
 expect(queued.queuedSeconds).toBeGreaterThanOrEqual(30);
 const lease=ok(await call(executor,'work_next',{claim:true,project:'alpha'})).next;
 expect(lease.taskId).toBe(task.taskId);expect(lease.expiresAt-Number(clock)).toBeGreaterThanOrEqual(7200);
 expect(lease.expiresAt-Number(clock)).toBeLessThan(7210);
 const priorVersion=lease.version;
 const reduce=async()=>{await company.db.query('UPDATE ONLY $ref SET lease.expiresAt=time::unix(time::now())+30;',{ref});return (await row())!.lease.expiresAt as number;};
 let shortened=await reduce();
 const marker='synthetic-note-private-value-123456';
 const bad=await call(executor,'work_next',{project:'alpha',progressTaskId:task.taskId,leaseId:'wrong-lease',progressNote:'不应写入'});
 denied(bad);expect((await row())!.lease.expiresAt).toBe(shortened);
 const partial=await call(executor,'work_next',{progressNote:'缺少租约'});denied(partial);expect((await row())!.lease.expiresAt).toBe(shortened);
 const sibling=await rpc(executor,'tools/call',{name:'work_next',arguments:{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'别的会话无权'}},'executor-other-sid');
 denied(sibling.body);expect((await row())!.lease.expiresAt).toBe(shortened);
 denied(await call(outsider,'work_next',{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'别的主体无权'}));
 expect((await row())!.lease.expiresAt).toBe(shortened);
 denied(await call(executor,'repo_access',{project:'beta'}));expect((await row())!.lease.expiresAt).toBe(shortened);
 // Both an explicit progress note and a general authorized utility renew the SAME lease.
 const note=ok(await call(executor,'work_next',{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'CI 运行中 https://fixture.invalid/a?X-Amz-Signature='+marker}));
 expect(note.next.leaseId).toBe(lease.leaseId);expect(note.next.expiresAt).toBeGreaterThan(shortened+7000);
 expect(note.next.expiresAt).toBe((await row())!.lease.expiresAt);
 expect((await row())!.version).toBe(priorVersion);
 expect(JSON.stringify(await heartbeat())).not.toContain(marker);
 const d1=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
 expect(d1.lastHeartbeatAt).toMatch(/^\d{4}-\d\d-/);expect(d1.progressNote).toContain('CI 运行中 [redacted]');
 expect(d1.claimedSeconds).toBeGreaterThanOrEqual(0);expect(d1.leaseExpiresAt).toBe(note.next.expiresAt);
 expect(JSON.stringify(d1)).not.toContain(lease.leaseId);expect(d1.events.at(-1).action).toBe('claim');
 installLandscapeSource(()=>({version:1,updatedAt:'synthetic',rules:[],
  hosts:[{id:'fixture-host',kind:'vps',baselineUnits:[]}],
  repos:[{id:'fixture-repo',project:'alpha',github:'https://example.invalid/fixture',purpose:'fixture',status:'active'}],
  services:[{id:'fixture-service',repo:'fixture-repo',host:'fixture-host',kind:'systemd',unit:'fixture',deploy:'fixture',rollback:'fixture',status:'active',verified:true}]}));
 try{
  shortened=await reduce();
  const utility=ok(await call(executor,'company_landscape',{}));expect(utility.scope.projects).toEqual(['alpha']);
  expect((await row())!.lease.expiresAt).toBeGreaterThan(shortened+7000);
  expect((await row())!.lease.id).toBe(lease.leaseId);
  expect((await row())!.version).toBe(priorVersion);
  for(let i=0;i<22;i++)ok(await call(executor,'work_next',{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'真实合成节点 '+i}));
  const progress=ok(await call(coordinator,'coordination_progress',{project:'alpha',states:['claimed'],limit:10}));
  const item=progress.tasks.find((t:any)=>t.taskId===task.taskId);
  expect(item.progressNote).toBe('真实合成节点 21');expect(item.recentProgress).toHaveLength(20);expect(item.recentProgress.every((p:any)=>p.currentLease)).toBe(true);
  expect(JSON.stringify(item)).not.toContain(lease.leaseId);expect(item.version).toBe(priorVersion);
  const ownerMsg=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',taskId:task.taskId,message:'老板继续核对验收',requestKey:keyOf()},'fixture-owner');
  const current=await row();expect(current!.version).toBe(priorVersion+1);expect(current!.lease.id).toBe(lease.leaseId);
  // Security: legitimate utility may still be called after timeout but cannot revive the lease.
  await company.db.query('UPDATE ONLY $ref SET lease.expiresAt=1;',{ref});
  denied(await call(executor,'work_next',{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'已过期'}));
  ok(await call(executor,'company_landscape',{}));expect((await row())!.lease.expiresAt).toBe(1);
  expect(await expireDualLeases(company.db)).toBeGreaterThanOrEqual(1);
  const replacement=ok(await call(executor,'work_next',{claim:true,project:'alpha'})).next;
  expect(replacement.taskId).toBe(task.taskId);expect(replacement.leaseId).not.toBe(lease.leaseId);
  denied(await call(executor,'work_next',{progressTaskId:task.taskId,leaseId:lease.leaseId,progressNote:'旧代次不续'}));
  const replacementDetail=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
  expect(replacementDetail.progressNote).toBeUndefined();expect(replacementDetail.recentProgress.every((p:any)=>!p.currentLease)).toBe(true);
  const report=ok(await call(executor,'task_submit',{taskId:task.taskId,leaseId:replacement.leaseId,requestKey:keyOf(),reportMarkdown:'隔离真库与HTTP续租实测报告'}));
  expect((await row())!.lease).toBeUndefined();
  const done=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:report.version,action:'accept',reportId:report.reportId,message:'完成测试',requestKey:keyOf()}));
  expect(done.state).toBe('done');
  const legacy=ok(await call(coordinator,'coordination_progress',{project:'alpha'}));expect(legacy.tasks.some((t:any)=>t.taskId===task.taskId)).toBe(false);
  const historyArgs={project:'alpha',includeDone:true,states:['done'],limit:1};
  let cursor:string|undefined;const ids:string[]=[];
  for(let i=0;i<30;i++){
    const page=ok(await call(coordinator,'coordination_progress',{...historyArgs,...(cursor?{cursor}:{})}));
    ids.push(...page.tasks.map((t:any)=>t.taskId));cursor=page.nextCursor;if(!cursor)break;
  }
  expect(new Set(ids).size).toBe(ids.length);expect(ids).toContain(task.taskId);
  const since=ok(await call(coordinator,'coordination_progress',{...historyArgs,since:'2099-01-01T00:00:00Z'}));expect(since.tasks).toHaveLength(0);
  denied(await call(coordinator,'coordination_progress',{since:'bad-date'}));
  denied(await call(coordinator,'coordination_progress',{project:'beta'}));
  denied(await call(coordinator,'coordination_progress',{cursor:'invalid',limit:1}));
 }finally{installLandscapeSource(undefined);}
 const coordinatorTools=(await rpc(coordinator,'tools/list',{})).body.result.tools.map((t:any)=>t.name);
 const executorTools=(await rpc(executor,'tools/list',{})).body.result.tools.map((t:any)=>t.name);
 expect(coordinatorTools).toContain('daily_report');expect(executorTools).not.toContain('daily_report');
 const deniedDaily=await call(executor,'daily_report',{action:'collect',date:'2026-12-30'});
 expect(deniedDaily.result.structuredContent.error.code).toBe('forbidden');
},90000);

run('阶段3B HTTP 真库：九种现有工具按成功归属；文档仍拒绝；跨项目、跨代、空轮询、终态幂等与完整 SHA',async()=>{
 // Adapter boundaries only are synthetic: the HTTP SDK, authorization, lease and both coordinator queries use the actual fork.
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,coordinatorId:'thread_fixture',project:'alpha',title:'工具活动矩阵',message:'合成工单',requestKey:keyOf()},'fixture-owner') as any;
 await legacyOwnerTask(company.db,task.taskId);
 const r=new RecordId('company_meta','dual:task:'+task.taskId),ar=new RecordId('company_meta','dual:activity:'+task.taskId),gr=coordinationRecord('grant',executor);
 const read=async()=>(await company.db.select<any>(ar))!;
 const stored=async()=>(await company.db.select<any>(r))!;
 const beforeGrant=(await company.db.select<any>(gr))!;
 const write=(row:RecordId,body:object)=>company.db.query('UPSERT ONLY $row CONTENT $body;',{row,body});
 const marker='fixture-only-never-in-activity-or-release',sha='13ab'.repeat(10),sha256='ad'.repeat(32),nodeId=crypto.randomUUID(),runner='native:mac-native',
  now=Math.floor(Date.now()/1000),at=new Date(now*1000).toISOString(),wk={at,kind:'runner_web_bridge',status:'busy_generating'};
 const records=[new RecordId('company_meta','github_app_config'),new RecordId('company_meta','mcp_verify_auth'),new RecordId('company_meta','device_verify_config')];
 const file=join(dir,'fixture-only-signing-input');writeFileSync(file,'not-a-key; never sent to GitHub',{mode:0o600});
 const deps:Partial<McpDeps>={
  githubApp:{async createInstallationToken(i){return {token:marker,expiresAt:new Date(Date.now()+3600000).toISOString(),appId:i.appId,installationId:i.installationId,repositories:i.repositories,permissions:{...i.permissions}};}},
  verifyAuthTicket:{async issue(){return {env:'test',username:'synthetic-agent',expiresAt:new Date(Date.now()+50000).toISOString(),ticket:marker};}},
  deviceVerify:{async run(i){return {env:'test',status:'verified',evidence:{observedVersion:i.release.version,observedSha256:i.release.sha256,uiNote:marker}};}},
 };
 installLandscapeSource(()=>({version:1,updatedAt:at,rules:[],
  hosts:[{id:'mac-node',kind:'mac',baselineUnits:[],compute:{assetId:'mac-native',label:'合成 Mac',kind:'local-runner',nodeId:'mac-native',projects:['alpha'],scopes:[scope]}}],
  repos:[{id:'alpha-repo',project:'alpha',github:'example/alpha',purpose:'fixture',status:'active'}],
  services:[{id:'fixture-service',repo:'alpha-repo',host:'mac-node',kind:'launchd',unit:'test-service',deploy:'synthetic',rollback:'synthetic',status:'active',verified:true}]}));
 try{
  await company.db.query('UPDATE ONLY $gr SET projects=["alpha","beta"],roles=["qa","engineering"];',{gr});
  await write(records[0]!,{appId:12,installationId:34,privateKeyFile:file,configuredAt:at,configuredBy:'fixture'});
  await write(records[1]!,{projects:{alpha:{alias:'MCP_SYNTH_ACTIVITY',env:'test'}}});
  await write(records[2]!,{projects:{alpha:{release:{version:'1.2.3',artifactUrl:'https://example.invalid/isolation-fixture',sha256},device:{deviceId:'test-only',isolation:'dedicated_test'},env:'test'}}});
  await write(new RecordId('node_release',nodeId),{host:marker,platform:'darwin',version:'1.2.3',sha,seen_at:now,checked_at:now,last_status:'ok',last_target:'1.2.3',last_at:now,last_error:'network timeout 192.0.2.4 C:\\temp\\'+marker+' /private/fixture/'+marker+' Bearer '+marker,updated_at:now});
  await company.db.query('UPSERT ONLY $beat SET runner=$runner,host="synthetic",version="1.2.3",at=<datetime>$at; UPSERT ONLY $route SET kind="runner_telemetry",runner=$runner,node=$node,at=<datetime>$at;',
   {beat:new RecordId('runner_heartbeat',runner),route:new RecordId('company_meta','telemetry:'+runner),runner,node:nodeId,at});
  const dispatch=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:'合成指令',executorSub:executor,requestKey:keyOf()}));
  // Seed the separately written wake portion. A stored raw reason is never projected.
  await company.db.query('UPSERT $r SET kind="dual_activity",taskId=$tid,lastWake=$wake;',{r:ar,tid:task.taskId,wake:{...wk,reason:'private/'+marker}});
  const lease=ok(await call(executor,'work_next',{claim:true,project:'alpha'})).next;
  expect(lease.version).toBe(dispatch.version+1);expect((await read()).lastActivityTool).toBe('work_next');
  const shrink=async()=>{await company.db.query('UPDATE ONLY $r SET lease.expiresAt=time::unix(time::now())+42;',{r});return (await stored()).lease.expiresAt as number;};
  const snapshot=async()=>JSON.stringify([await read(),(await stored()).lease]);
  const expiry=await shrink(),stable=await snapshot();
  denied(await call(executor,'verify_auth_ticket',{project:'beta'},deps)); // valid grant, but no configured synthetic identity there
  expect((await stored()).lease.expiresAt).toBe(expiry);
  expect(ok(await call(executor,'work_next',{claim:true,project:'beta'})).status).toBe('busy');
  expect(ok(await call(executor,'cloud_diagnose',{action:'assets',project:'beta'},deps)).assets).toEqual([]);
  // Even a successful RPC envelope containing a failed/timed-out command must not renew.
  for(const [exitCode,timedOut] of [[1,false],[null,true]] as const){
   const failed=ok(await call(executor,'cloud_diagnose',{action:'exec',project:'alpha',asset:'mac-native',command:'uname'},{cloudAssetExec:{
    async runAsset(i){return {asset:i.assetId,exitCode,timedOut,truncated:false,stdout:'',stderr:'fixture failure',jobId:keyOf()};}
   }}));
   expect(failed.exitCode).toBe(exitCode);expect(failed.timedOut).toBe(timedOut);
  }
  // Explicit dual identities never acquire additional document scope/permissions from tracking.
  for(const docs of ['docs_search','docs_get','docs_put'])denied(await call(executor,docs,{}));
  expect(await snapshot()).toBe(stable);
  const checks=[
   ['repo_access',{project:'alpha'}],['verify_auth_ticket',{project:'alpha'}],['device_verify',{project:'alpha',action:'launch'}],
   ['company_landscape',{}],['cloud_diagnose',{project:'alpha',action:'assets'}],
  ] as const;
  for(const [name,args] of checks){
   const before=await shrink(),v=ok(await call(executor,name,args,deps));
   if(name==='cloud_diagnose'){
    expect(v.assets[0].release).toMatchObject({version:'1.2.3',sha,lastStatus:'ok',lastTarget:'1.2.3',lastAt:at,checkedAt:at,updateState:'confirmed'});
    expect(v.assets[0].release.lastError.length).toBeLessThanOrEqual(200);
    for(const forbidden of [marker,'192.0.2.4','C:\\temp','/private/',nodeId])expect(JSON.stringify(v)).not.toContain(forbidden);
   }
   expect((await stored()).version).toBe(lease.version);expect((await stored()).lease.expiresAt).toBeGreaterThan(before+7000);
   const fact=await read();expect(fact.lastActivityTool).toBe(name);expect(fact.lastActivityAt).toBe(fact.recentActivity.at(-1).at);
   expect(fact.recentActivity.at(-1)).toEqual({tool:name,at:fact.lastActivityAt,executorSub:executor});
  }
  for(let i=0;i<7;i++)ok(await call(executor,'company_landscape',{repo:'filter-only-'+i},deps));
  const detail=ok(await call(coordinator,'coordination_task',{taskId:task.taskId}));
  const listing=ok(await call(coordinator,'coordination_progress',{project:'alpha',states:['claimed']})).tasks.find((t:any)=>t.taskId===task.taskId);
  for(const row of [detail,listing]){
   expect(row.recentActivity).toHaveLength(10);expect(row.lastActivityTool).toBe('company_landscape');
   expect(row.recentActivity.map((f:any)=>f.tool)).toEqual(['device_verify','company_landscape','cloud_diagnose',...Array(7).fill('company_landscape')]);
   expect(row.lastActivityAt).toBe(row.recentActivity.at(-1).at);expect(row.lastWake).toEqual(wk);
   for(const f of row.recentActivity)expect(Object.keys(f).sort()).toEqual(['at','executorSub','tool']);
   for(const forbidden of [marker,lease.leaseId,'filter-only-'])expect(JSON.stringify(row)).not.toContain(forbidden);
  }
  // Hold an in-flight successful utility across block → supplement → reclaim. Its return
  // still belongs to the old generation; the newly held task must remain byte-for-byte untouched.
  const started=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
  const hanging=call(executor,'verify_auth_ticket',{project:'alpha'},{verifyAuthTicket:{async issue(input){
   started.resolve();await finish.promise;return deps.verifyAuthTicket!.issue(input);
  }}});
  try{
   await Promise.race([started.promise,Bun.sleep(4000).then(()=>{throw new Error('fixture utility did not start');})]);
   const block={taskId:task.taskId,leaseId:lease.leaseId,requestKey:keyOf(),reason:marker};
   const done=ok(await call(executor,'task_block',block));expect(done.state).toBe('blocked');
   const ended=await read();expect(ended.lastActivityTool).toBe('task_block');expect((await stored()).lease).toBeUndefined();
   expect(ok(await call(executor,'task_block',block))).toEqual(done);expect(await read()).toEqual(ended);
   expect(ok(await call(executor,'work_next',{claim:false,project:'alpha'})).status).toBe('idle');expect(await read()).toEqual(ended);
   ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:done.version,action:'supplement',message:'再做一次',requestKey:keyOf()}));
   const next=ok(await call(executor,'work_next',{claim:true,project:'alpha'})).next;expect(next.leaseId).not.toBe(lease.leaseId);
   await shrink();const before=await snapshot();finish.resolve();
   expect(ok(await hanging).ticket).toBe(marker);expect(await snapshot()).toBe(before);
   const submit={taskId:task.taskId,leaseId:next.leaseId,requestKey:keyOf(),reportMarkdown:'only-report:'+marker};
   const report=ok(await call(executor,'task_submit',submit)),received=await read();
   expect((await stored()).lease).toBeUndefined();expect(received.lastActivityTool).toBe('task_submit');
   expect(JSON.stringify(received.recentActivity)).not.toContain(marker);
   expect(ok(await call(executor,'task_submit',submit))).toEqual(report);expect(await read()).toEqual(received);
  }finally{finish.resolve();await hanging.catch(()=>undefined);}
 }finally{
  installLandscapeSource(undefined);
  await company.db.query('UPDATE ONLY $gr SET projects=$p,roles=$roles;',{gr,p:beforeGrant.projects,roles:beforeGrant.roles});
  for(const record of records)await company.db.delete(record);
 }
},90000);

run('阶段3A：同一已签会话跨场景、同项目不同对话、历史 default、强制席位与实时收权，全程真实 HTTP MCP + fork',async()=>{
 const cs='seat-http-coordinator', e1='seat-http-builder',e2='seat-http-developer';
 const ops='company.self_upgrade',product='product.iterate', A='thread_3a_build',B='session_3a_test',C='codex:other-thread';
 const principals=(await company.db.select<any>(MCP_PRINCIPALS_RECORD))!.principals;
 const binding=(sub:string,identity:string,sc:string,more:object={})=>({sub,enabled:true,label:sub,providers:[identity==='coordinator'?'company-coordinator':'cloud-agent'],cloudAgent:{sub,identityKey:sub,tenantId:tenant,scope:sc,identity,...more}});
 const added=[binding(cs,'coordinator',product,{defaultScope:product,allowedScopes:[ops,product]}),binding(e1,'executor',ops,{coordinatorSub:cs}),binding(e2,'executor',product,{coordinatorSub:cs})];
 await company.db.query('UPDATE ONLY $table SET principals=$rows;', {table:MCP_PRINCIPALS_RECORD,rows:[...principals,...added]});
 const grants=async(sub:string,projects:string[])=>company.db.query('UPSERT ONLY $g CONTENT $v;',{g:coordinationRecord('grant',sub),v:{enabled:true,subject:sub,projects,tasks:[],roles:['engineering'],codeProjects:[]}});
 await grants(cs,['alpha','beta']);await grants(e1,['alpha']);await grants(e2,['beta']);
 const scopes='openid company.work company.self_upgrade product.iterate product.ops';
 const token=await signToken(key,{sub:cs,ac:'agent',scope:scopes},{audience:origin+'/api/mcp'});
 const callSeat=async(name:string,args:any)=>{const r=await rpc(cs,'tools/call',{name,arguments:args},'same-agent-session',{},token);expect(r.status).toBe(200);return r.body;};
 const open=(id:string,sc:string,project:string,clientKind:string)=>callSeat('coordination_seat',{action:'open',coordinatorId:id,scope:sc,projects:[project],clientKind,requestKey:'rk-'+id});
 expect(ok(await open(A,ops,'alpha','codex'))).toMatchObject({coordinatorId:A,seat:{scope:ops,projects:['alpha']}});ok(await open(B,product,'beta','claude_code'));ok(await open(C,ops,'alpha','other'));
 denied(await open('outside-scope','product.ops','alpha','other'));
 denied(await callSeat('coordination_progress',{}));denied(await callSeat('coordination_seat',{action:'open',coordinatorId:'default',scope:ops,projects:['alpha'],requestKey:'reserved'}));
 ok(await callSeat('coordination_team',{action:'add',coordinatorId:A,sessionId:'cloud:'+e1}));
 ok(await callSeat('coordination_team',{action:'add',coordinatorId:B,sessionId:'cloud:'+e2}));
 const create=async(id:string,project:string)=>ok(await callSeat('coordination_create',{coordinatorId:id,project,title:'隔离席位 '+id,message:'只操作合成验证工单',requestKey:'same-key-in-two-seats'}));
 const taskA=await create(A,'alpha'),taskB=await create(B,'beta');expect(taskA.taskId).not.toBe(taskB.taskId);
 expect((await create(A,'alpha')).taskId).toBe(taskA.taskId);
 denied(await callSeat('coordination_create',{coordinatorId:A,project:'beta',title:'scope test',message:'test',requestKey:'not-allowed'}));
 denied(await callSeat('coordination_task',{coordinatorId:C,taskId:taskA.taskId}));denied(await callSeat('coordination_task',{coordinatorId:'default',taskId:taskB.taskId}));
 const pg=ok(await callSeat('coordination_progress',{coordinatorId:A}));expect(pg.playbook.hash).toMatch(/^[a-f0-9]{16}$/);expect(pg.tasks.map((t:any)=>t.taskId)).toEqual([taskA.taskId]);
 expect(ok(await callSeat('work_next',{coordinatorId:C})).tasks).toHaveLength(0);
 const limited=(await rpc(cs,'tools/call',{name:'coordination_task',arguments:{coordinatorId:A,taskId:taskA.taskId}})).body;denied(limited);
 const dispatch=async(id:string,t:any,target:string)=>callSeat('coordination_dispatch',{coordinatorId:id,taskId:t.taskId,action:'dispatch',expectedVersion:t.version,executorSub:target,message:'合成隔离指令 '+id,requestKey:'dispatch-'+id+target});
 denied(await dispatch(A,taskA,e2));ok(await dispatch(A,taskA,e1));ok(await dispatch(B,taskB,e2));
 const execT=await signToken(key,{sub:e1,ac:'agent',scope:'openid company.self_upgrade'},{audience:origin+'/api/mcp'});
 const claim=ok((await rpc(e1,'tools/call',{name:'work_next',arguments:{claim:true,project:'alpha'}},'active-executor',{},execT)).body).next;
 expect(claim.taskId).toBe(taskA.taskId);denied(await callSeat('coordination_seat',{action:'close',coordinatorId:A,requestKey:'keep-claimed'}));
 const moved=await callSeat('coordination_seat',{action:'rebind',fromCoordinatorId:A,coordinatorId:'thread_handover',requestKey:'rebind-active'});ok(moved);
 const submission=ok((await rpc(e1,'tools/call',{name:'task_submit',arguments:{taskId:claim.taskId,leaseId:claim.leaseId,reportMarkdown:'验证所属工单和执行租约经交接保留。',requestKey:'ttl-independent'}},'active-executor',{},execT)).body);
 expect(submission.state).toBe('awaiting_reply');
 const detail=ok(await callSeat('coordination_task',{coordinatorId:'thread_handover',taskId:taskA.taskId}));
 expect(detail.state).toBe('awaiting_reply');denied(await callSeat('coordination_task',{coordinatorId:A,taskId:taskA.taskId}));
 await grants(cs,['alpha']);denied(await callSeat('coordination_task',{coordinatorId:B,taskId:taskB.taskId}));
 const legacyId='historic-without-seat';await company.db.query(`CREATE ONLY $t CONTENT {kind:'dual_task',taskId:$id,tenantId:$tenant,coordinatorSub:$sub,project:'alpha',scope:'product.iterate',state:'open',version:1,title:'线上升级之前的记录',participants:[],updatedAt:time::now()};`,{t:new RecordId('company_meta','dual:task:'+legacyId),tenant,sub:cs,id:legacyId});
 expect(ok(await callSeat('coordination_task',{coordinatorId:'default',taskId:legacyId})).taskId).toBe(legacyId);
 denied(await callSeat('coordination_create',{coordinatorId:'default',project:'alpha',title:'不能创建历史任务',message:'test',requestKey:'legacy-forbidden'}));
},60000);

run('多场景定向队列：真实 gateway + fork，actor/bearer/alias/project/session 的交集控制领单、进度、退回与交卷',async()=>{
 const cs='scope-coord',e='scope-exec',seat='scope-fixture-seat',logical='cloud:'+e;
 const scene='product.iterate',self='company.self_upgrade',p='ma_hono',other='sck_company',sid='scope-fixture-oauth-session';
 const original=(await company.db.select<any>(MCP_PRINCIPALS_RECORD))!.principals;
 const dir=(sub:string,identity:'coordinator'|'executor',base:string,scopes:string[])=>({sub,label:sub,enabled:true,
   providers:[identity==='coordinator'?'company-coordinator':'cloud-agent'],cloudAgent:{identityKey:sub,identity,scope:base,
     defaultScope:base,allowedScopes:scopes,tenantId:tenant,...(identity==='executor'?{coordinatorSub:cs}:{})}});
 const P=dir(cs,'coordinator',scene,[scene]),E=dir(e,'executor',self,[self,scene,'product.ops']);
 await company.db.query('UPDATE ONLY $r SET principals=$rows;',{r:MCP_PRINCIPALS_RECORD,rows:[...original,P,E]});
 for(const sub of [cs,e])await company.db.query('UPSERT ONLY $g CONTENT $v;',{g:coordinationRecord('grant',sub),
   v:{enabled:true,subject:sub,projects:[p,other],codeProjects:[],tasks:[],roles:['engineering']}});
 const bearer=(sub:string,sc:string,path='/api/mcp')=>signToken(key,{sub,ac:'agent',scope:sc},{audience:origin+path});
 const full=await bearer(e,'openid company.work company.self_upgrade product.iterate product.ops'),
   narrow=await bearer(e,'openid company.self_upgrade'),alias=await bearer(e,'openid company.self_upgrade product.iterate','/api/mcp/self-upgrade'),coord=await bearer(cs,'openid product.iterate');
 const callC=async(name:string,args:Record<string,unknown>)=>ok((await rpc(cs,'tools/call',{name,arguments:{coordinatorId:seat,...args}},'scope-coord-sid',{},coord)).body);
 const callE=async(name:string,args:Record<string,unknown>,auth=full,path='/api/mcp',session=sid,opts:Partial<McpDeps>={})=>
   (await rpc(e,'tools/call',{name,arguments:args},session,opts,auth,path)).body;
 await callC('coordination_seat',{action:'open',scope:scene,projects:[p],requestKey:keyOf()});
 const found=await callC('coordination_team',{action:'discover'});
 expect(found.sessions.find((r:any)=>r.sessionId===logical)).toMatchObject({dispatchable:true,status:'ready',online:null});
 await callC('coordination_team',{action:'add',sessionId:logical});
 const create=()=>callC('coordination_create',{project:p,title:'合成跨场景队列',message:'仅此合成项目和逻辑工作槽。',requestKey:keyOf()});
 const send=(t:any,action:string,more:Record<string,unknown>={})=>callC('coordination_dispatch',{taskId:t.taskId,
   expectedVersion:t.version,action,message:'合成指令 '+action,requestKey:keyOf(),...more});
 // The pool remains scene-local, including a pool with this executor in the eligible participants.
 const pool=await create();await send(pool,'dispatch');
 expect(ok(await callE('work_next',{claim:false})).status).toBe('idle');
 const t=await create(),out=await send(t,'dispatch',{executorSessionId:logical});
 expect(out).toMatchObject({state:'queued',executorSessionId:logical});expect(out.deliveryHint).toContain('未收到主动通知回执');
 const notice=await send(out,'nudge');
 expect(notice.wake).toMatchObject({attempted:false,status:'pull_only'});expect(notice.wake.guidance).toContain('未发送主动通知');
 const d=await callC('coordination_task',{taskId:t.taskId});
 const owner=await runOwnerCommandOn({cfg},company.db,'fixture-owner','mcp.coordination.list',{taskId:t.taskId}) as any;
 expect(owner.tasks[0]).toMatchObject({taskId:t.taskId,executorSessionId:d.executorSessionId,scope:scene,executorSub:e});
 expect(JSON.stringify(owner)).not.toContain(sid);
 expect(ok(await callE('work_next',{claim:false,project:other})).status).toBe('idle');
 expect(ok(await callE('work_next',{claim:false},narrow)).status).toBe('idle');
 expect(ok(await callE('work_next',{claim:false},alias,'/api/mcp/self-upgrade')).status).toBe('idle');
 expect(ok(await callE('work_next',{claim:false,project:p})).status).toBe('available');
 const noProject=ok(await callE('work_next',{claim:true})),first=noProject.next;
 expect(first).toMatchObject({taskId:t.taskId,project:p,scope:scene,executorSessionId:logical});
 denied(await callE('repo_access',{project:p})); // a task lease is not a codeProjects grant

 expect((await callE('work_next',{progressTaskId:t.taskId,leaseId:first.leaseId,progressNote:'跨场景同轮验证'})).result.isError).not.toBe(true);
 const block={taskId:t.taskId,leaseId:first.leaseId,requestKey:keyOf(),reason:'合成测试请求补充'};
 denied(await callE('task_block',block,narrow));
 denied(await callE('task_block',block,full,'/api/mcp',sid+'-other'));
 const blocked=ok(await callE('task_block',block));expect(blocked.state).toBe('blocked');
 const supplemented=await send(blocked,'supplement');
 expect(ok(await callE('work_next',{claim:false,project:other})).status).toBe('idle');
 const second=ok(await callE('work_next',{claim:true,project:p})).next;
 expect(second.taskId).toBe(t.taskId);expect(second.version).toBeGreaterThan(supplemented.version);
 const reply={taskId:t.taskId,leaseId:second.leaseId,requestKey:keyOf(),reportMarkdown:'合成多场景执行者：按租约在实际场景交卷。'};
 const g=coordinationRecord('grant',e);
 await company.db.query('UPDATE ONLY $g SET projects=$p;',{g,p:[other]});
 denied(await callE('task_submit',reply)); // a full bearer cannot re-expand a withdrawn owner grant
 await company.db.query('UPDATE ONLY $g SET projects=$p;',{g,p:[other,p]});
 const restricted={...E,cloudAgent:{...E.cloudAgent,allowedScopes:[self]}};
 await company.db.query('UPDATE ONLY $r SET principals=$rows;',{r:MCP_PRINCIPALS_RECORD,rows:[...original,P,restricted]});
 denied(await callE('task_submit',reply)); // bearer and still-live lease cannot override revoked scene
 await company.db.query('UPDATE ONLY $r SET principals=$rows;',{r:MCP_PRINCIPALS_RECORD,rows:[...original,P,E]});
 denied(await callE('task_submit',reply,alias,'/api/mcp/self-upgrade'));
 const done=ok(await callE('task_submit',reply));expect(done.state).toBe('awaiting_reply');
 expect(ok(await callE('task_submit',reply))).toEqual(done);
 await send(done,'accept',{reportId:done.reportId});
 expect(ok(await callE('work_next',{claim:false})).recentAcceptances.some((r:any)=>r.taskId===t.taskId)).toBe(true);
 expect(ok(await callE('work_next',{claim:false},narrow))).not.toHaveProperty('recentAcceptances');
},90000);
