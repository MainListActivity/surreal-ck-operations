/** The real HTTP MCP SDK entrypoint with fresh company fork and synthetic enrolled principals. */
import { afterAll,beforeAll,expect,test } from 'bun:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId,Surreal } from 'surrealdb';
import { CompanyDatabase } from '../../src/database.ts';
import { installNodeHost } from '../../src/host-node.ts';
import { coordinationRecord } from '../../src/coordination.ts';
import { MCP_PRINCIPALS_RECORD } from '../../src/mcp-principals.ts';
import { ownerOpen } from '../../src/dual-queue.ts';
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
},90000);
afterAll(async()=>{
 if(!enabled)return;
 await company?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
 if(dir)rmSync(dir,{recursive:true,force:true});
});
async function rpc(subject:string,method:string,params:unknown){
 const auth=await signToken(key,{sub:subject,ac:'agent',scope,identity:'untrusted',sessionId:'untrusted-session'}, {audience:origin+'/api/mcp'});
 sessions.set(auth,subject+'-sid');
 const introspect=async(input:RequestInfo|URL,init?:RequestInit)=>{
  const request=new Request(input,init),raw=await request.formData();
  const sid=sessions.get(String(raw.get('token')));
  return Response.json(sid?{active:true,session_id:sid}:{active:false});
 };
 const deps:McpDeps={cfg,reportStore,keys:key.keys,sessions:{gateway:connect,owner:connect,automation:connect,viewer:connect},fetch:introspect as unknown as typeof fetch};
 const response=await handleCompanyMcp(new Request(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json',accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),deps);
 return {status:response.status,body:await response.json() as any};
}
async function call(subject:string,name:string,args:unknown){
 const r=await rpc(subject,'tools/call',{name,arguments:args});
 expect(r.status).toBe(200);
 return r.body;
}
function ok(body:any){expect(body.error).toBeUndefined();expect(body.result.isError).not.toBe(true);return body.result.structuredContent;}
function denied(body:any){expect(body.error!==undefined||body.result?.isError===true).toBe(true);}

run('HTTP MCP owner open → coordinator dispatch → executor atomic claim → report → paginated reply and done, with scoped helpers',async()=>{
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,project:'alpha',title:'HTTP fixture',message:'老板合成任务说明',requestKey:keyOf()},'fixture-owner') as any;
 const statement='synthetic-unique-instruction-981';
 const dispatched=ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:statement,requestKey:keyOf(),executorSub:executor}));
 const outsiderClaim=ok(await call(outsider,'work_next',{claim:true}));
 expect(outsiderClaim.status).toBe('idle');expect(JSON.stringify(outsiderClaim)).not.toContain(statement);
 const preview=ok(await call(executor,'work_next',{claim:false}));expect(JSON.stringify(preview)).not.toContain(statement);
 const claimed=ok(await call(executor,'work_next',{claim:true}));
 expect(claimed.status).toBe('claimed');expect(claimed.next.taskId).toBe(task.taskId);
 expect(claimed.next.version).toBeGreaterThan(dispatched.version);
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
 const ownerFollow=await ownerOpen(company.db,{coordinatorSub:coordinator,project:'alpha',taskId:task.taskId,message:'老板再次确认，需正式裁决。',requestKey:keyOf()},'fixture-owner');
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
 const task=await ownerOpen(company.db,{coordinatorSub:coordinator,project:'alpha',title:'Image report fixture',message:'合成截图验收',requestKey:keyOf()},'fixture-owner') as any;
 ok(await call(coordinator,'coordination_dispatch',{taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:'上传一张截图',requestKey:keyOf(),executorSub:executor}));
 const claim=ok(await call(executor,'work_next',{claim:true})).next;
 const file={filename:'test.png',contentType:'image/png',sizeBytes:3,sha256:'0'.repeat(64)};
 const ask={taskId:task.taskId,leaseId:claim.leaseId,requestKey:keyOf(),files:[file]};
 denied(await call(outsider,'report_assets_prepare',ask));denied(await call(coordinator,'report_assets_prepare',ask));
 const assets=ok(await call(executor,'report_assets_prepare',ask)).assets;
 expect(assets).toHaveLength(1);expect(assets[0].uploadUrl).toContain(marker);
 const id=assets[0].assetId,key='reports/v1/'+task.taskId+'/'+id;
 const submit={taskId:task.taskId,leaseId:claim.leaseId,requestKey:keyOf(),reportMarkdown:'![合成截图](asset://'+id+')',assetIds:[id],localHint:{hostId:'fixture',path:'/tmp/report.png'}};
 denied(await call(executor,'task_submit',submit));objects.set(key,file);
 const report=ok(await call(executor,'task_submit',submit));expect(report.state).toBe('awaiting_reply');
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
