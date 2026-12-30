/** Actual fork + real MCP HTTP + existing ops_job CAS and ops_audit. Host
 * execution is intentionally injected: no production SSH, accounts or keys. */
import {test,beforeAll,afterAll,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {installLandscapeSource} from '../../src/landscape.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {MCP_CLOUD_ASSET_JOB,parseMcpCloudAssetJobInput} from '../../src/mcp-bound-jobs.ts';
import {compileControlledCommand} from '../../src/cloud/controlled-command.ts';
import {CompanyError} from '../../src/core-errors.ts';
import {LEGACY_SSH_HOSTS,resolveComputeAsset,resolveLocalComputePolicy} from '../../src/cloud/compute-assets.ts';
import {executeMcpBoundJob,type McpBoundExecDeps} from '../../src/mcp-bound-exec.ts';
import {OpsJobRunner} from '../../src/cloud/ops-jobs.ts';
import {createMcpJobRunners} from '../src/mcp-job-runners.ts';
import {enqueueJob,readJob} from '../src/jobs.ts';
import {handleCompanyMcp} from '../src/mcp.ts';
import {keyFixture,signToken,testConfig,type KeyFixture} from './_support.ts';
const on=process.env.RUN_COORDINATION_FORK_TESTS==='1';
const run=test.skipIf(!on);
const ns='asset_fixture',tenant='asset-tenant',sub='asset-executor',sid='asset-session',origin='https://asset.fixture.invalid',scope='product.iterate' as const;
let proc:ReturnType<typeof Bun.spawn>,dir:string,url:string,company:CompanyDatabase,key:KeyFixture;
let selected='mac-native',calls:string[]=[],restartPrivilegeDenied=false,changeGrantAfterExec=false,usingDefaults=false;
const tokenSids=new Map<string,string>();
const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-only'});
const compute=(assetId:string,kind:'ssh'|'local-runner',projects:string[],nodeId:string)=>({assetId,label:'合成 '+assetId,kind,projects,scopes:[scope,'product.ops'],nodeId});
const landscape={version:1,updatedAt:'2026-01-01',rules:[],
  hosts:[{id:'arm-free-1',kind:'vps',address:'192.0.2.50',baselineUnits:[],compute:{...compute('arm-free-1','ssh',['sck_company'],'native:mac-native'),diagnostics:{
      sck_company:{logServices:['fixture-business.service'],restartableServices:['fixture-business.service','sshd.service']}}}},
    {id:'mac-native',kind:'mac',baselineUnits:[],compute:{...compute('mac-native','local-runner',['sck_company'],'native:mac-native'),diagnostics:{
      sck_company:{logFiles:{'fixture-log':{root:'/srv/fixture home/logs',path:'/srv/fixture home/logs/sample.log'}},
        restartableServices:['org.surrealck.native.mac-native']}}}},
    {id:'outside',kind:'mac',baselineUnits:[],compute:compute('outside','local-runner',['other'],'native:different-runner')}],
  repos:[{id:'company',github:'fixture/repo',project:'sck_company',purpose:'synthetic',status:'active'},
    {id:'other',github:'fixture/other',project:'other',purpose:'synthetic',status:'active'}],
  services:[{id:'sck-owner-backend',repo:'company',host:'arm-free-1',kind:'systemd',unit:'sck-owner-backend.service',
    deploy:'fixture',rollback:'fixture',status:'active',verified:true,health:'http://127.0.0.1:39125/healthz'},
    {id:'fixture-business',repo:'company',host:'arm-free-1',kind:'systemd',unit:'fixture-business.service',deploy:'fixture',rollback:'fixture',status:'active',verified:true},
    {id:'fixture-ssh',repo:'company',host:'arm-free-1',kind:'systemd',unit:'sshd.service',deploy:'fixture',rollback:'fixture',status:'active',verified:true},
    {id:'fixture-native',repo:'company',host:'mac-native',kind:'launchd',unit:'org.surrealck.native.mac-native',deploy:'fixture',rollback:'fixture',status:'active',verified:true}]};
async function connect(){
  const db=new Surreal();await db.connect(url);await db.signin({username:'root',password:'asset-fork-fixture-only'});
  await db.use({namespace:ns,database:'main'});return db;
}
async function grant(projects=['sck_company'],roles=['engineering']){
  await company.db.query('UPSERT ONLY $r CONTENT $g;',{r:coordinationRecord('grant',sub),g:{subject:sub,enabled:true,projects,roles,tasks:[],codeProjects:projects}});
}
type FixtureAssetExecute=NonNullable<McpBoundExecDeps['assetExec']>['execute'];
function queueRunner(runnerId:string,execute?:FixtureAssetExecute){
 return new OpsJobRunner({db:company.db,runner:runnerId,runnerOnlyCommands:new Set(),
   opsCall:async()=>{throw Error('legacy path should not run')},runnerOnly:async()=>{throw Error('unexpected owner route')},
   hostExec:async()=>{throw Error('unrestricted host.exec should not run')},mcpBound:async job=>executeMcpBoundJob(job.command,job.input,{
     db:company.db,ops:{mcpBoundCall:async()=>{throw Error('legacy broker should not run')}},assetExec:{
       runnerId,actor:job.actor,jobId:job.jobId,
       execute:execute??(async(asset,policy,plan)=>{calls.push(asset.kind+':'+asset.assetId+':'+plan.kind);
         expect(asset.assetId).toBe(selected);
         expect(policy.platform).toBe(asset.kind==='ssh'?'linux':'darwin');
         // Synthetic executor is an injected transport, never a real restart or
         // production file read. Verify it receives only the registered plan.
         if(plan.kind==='service-restart'){
           expect(policy.scope).toBe('product.ops');
           expect(plan.unit).toBe(usingDefaults?'sck-owner-backend.service':'fixture-business.service');
           if(restartPrivilegeDenied)throw new CompanyError('not_configured','synthetic OS refusal',false,{need:['service_restart_privilege'],exitCode:1});
         }
         if(plan.kind==='log-tail')expect(plan.sourceId).toBe(usingDefaults?'native-runner':'fixture-log');
         if(usingDefaults&&asset.kind==='local-runner'){
           const home='/Users/fixture/Library/Application Support/SurrealCKCompany';
           const local=resolveLocalComputePolicy(policy,home);
           if(plan.kind==='log-tail')expect(local.logFiles?.[plan.sourceId]?.path).toBe(home+'/logs/native-mac-native.log');
           if(plan.kind==='dir-list')expect(local.directories?.[plan.sourceId]?.path).toBe(home+'/plugin-releases');
           if(plan.kind==='dir-link')expect(local.directories?.[plan.sourceId]?.path).toBe(home+'/current');
         }
         if(changeGrantAfterExec)await grant(['other']);
         return {exitCode:0,timedOut:false,truncated:false,stdout:plan.kind==='health'?'health=ok\nfixture=synthetic':asset.kind+' fixture output',stderr:''};
       })
     }
   })});
}
beforeAll(async()=>{
  if(!on)return;installNodeHost();installLandscapeSource(()=>landscape);
  dir=mkdtempSync(join(tmpdir(),'sck-asset-route-'));
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('probe')});const port=probe.port!;probe.stop(true);
  proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN!,'start','--bind','127.0.0.1:'+port,'--user','root','--pass','asset-fork-fixture-only','--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break}}catch{}await Bun.sleep(40)}
  if(!ready)throw Error('fork did not start');
  url='ws://127.0.0.1:'+port+'/rpc';
  company=new CompanyDatabase({url,rootUser:'root',rootPassword:'asset-fork-fixture-only',namespace:ns,database:'main'});
  await company.connect();await company.db.use({namespace:ns,database:'main'});await company.bootstrap();
  await company.db.query('UPSERT ONLY $r SET principals=$items;',{r:MCP_PRINCIPALS_RECORD,items:[{sub,label:'synthetic',providers:['cloud-agent'],enabled:true,
    cloudAgent:{identityKey:sub,tenantId:tenant,scope,defaultScope:scope,allowedScopes:[scope,'product.ops'],identity:'executor'}}]});
  await grant();key=await keyFixture();
},90000);
afterAll(async()=>{if(!on)return;installLandscapeSource(undefined);await company?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});
async function rpc(args:Record<string,unknown>,withRunner=true,waitMs=5000,requestedScope:'product.iterate'|'product.ops'=scope,
 options:{expiresIn?:string;defaultWait?:boolean}={}){
 const token=await signToken(key,{sub,ac:'agent',scope:requestedScope},{audience:origin+'/api/mcp',expiresIn:options.expiresIn});
 tokenSids.set(token,sid);
 const introspect=async(input:RequestInfo|URL,init?:RequestInit)=>{
   const form=await new Request(input,init).formData();
   const found=tokenSids.get(String(form.get('token')));return Response.json(found?{active:true,session_id:found}:{active:false});
 };
 const deps=createMcpJobRunners({db:connect,...(options.defaultWait?{}:{waitMs})});
 const response=await handleCompanyMcp(new Request(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json,text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'cloud_diagnose',arguments:args}})}),
  {cfg,keys:key.keys,sessions:{gateway:connect,owner:connect,automation:connect,viewer:connect},fetch:introspect as unknown as typeof fetch,
    ...(withRunner?{cloudAssetExec:deps.cloudAssetExec}:{}),cloudDiagnose:{run:async input=>({env:input.env??'production',summary:{fixtureLegacy:input.opsTool}})}});
 expect(response.status).toBe(200);return(await response.json() as any).result;
}
run('HTTP scoped assets, schema/command/project denies are persisted safely, two real jobs routed only to registered runner',async()=>{
 const list=await rpc({action:'assets'});
 expect(list.isError).not.toBe(true);expect(list.structuredContent.assets.map((a:any)=>a.assetId).sort()).toEqual(['arm-free-1','mac-native']);
 expect(JSON.stringify(list)).not.toContain('192.0.2.50');
 const secretMarker='opaque-fixture-material-MUST-NOT-STORE';
 for(const args of [
   {action:'assets',project:'other'}, {action:'exec',project:'sck_company',asset:'outside',command:'uname'},
   {action:'exec',project:'sck_company',asset:'mac-native',command:'printenv '+secretMarker},
   {action:'exec',project:'sck_company',asset:'mac-native',command:'curl -d '+secretMarker+' https://external.invalid'},
   {action:'exec',project:'sck_company',asset:'mac-native',command:'sudo '+secretMarker},
   {action:'exec',project:'sck_company',asset:'mac-native',command:secretMarker.repeat(200)},
   {action:'exec',project:'sck_company',asset:'mac-native',command:'uname',extra:secretMarker},
 ]){
   expect((await rpc(args)).isError).toBe(true);
 }
 expect((await rpc({action:'exec',project:'sck_company',asset:'mac-native',command:'uname'},false)).isError).toBe(true);
 const wrong=queueRunner('another-runner'),right=queueRunner('native:mac-native');
 for(const asset of ['mac-native','arm-free-1']){
   selected=asset;const pending=rpc({action:'exec',project:'sck_company',asset,command:'uname',timeoutSec:5});
   for(let i=0;i<100;i++){const [rows]=await company.db.query<[unknown[]]>("SELECT id FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});if(rows.length)break;await Bun.sleep(40);}
   expect(await wrong.drain()).toBe(0);expect(await right.drain()).toBe(1);
   const result=await pending;expect(result.isError).not.toBe(true);expect(result.structuredContent).toMatchObject({asset,exitCode:0,timedOut:false,truncated:false});
   const job=await readJob(company.db,result.structuredContent.jobId);expect(job?.runner).toBe('native:mac-native');expect(job?.state).toBe('done');
 }
 expect(calls).toEqual(['local-runner:mac-native:os-version','ssh:arm-free-1:os-version']);
 const [audits,jobs]=await company.db.query<[any[],any[]]>("SELECT * FROM ops_audit WHERE command='mcp.cloud_diagnose'; SELECT * FROM ops_job WHERE command=$command;",{command:MCP_CLOUD_ASSET_JOB});
 expect(audits.filter(a=>a.outcome==='denied').length).toBeGreaterThanOrEqual(7);
 expect(audits.some(a=>String(a.reason).includes('runner:authorized'))).toBe(true);
 expect(jobs.length).toBe(2);
 expect(JSON.stringify([audits,jobs])).not.toContain(secretMarker);
 for(const j of jobs){const input=JSON.parse(j.input);expect(input.command).toBeUndefined();expect(input.plan.kind).toBe('os-version');}
},60000);
run('fixed health uses registered probes; legacy diagnostics unchanged; timed-out queue cancelled before execution',async()=>{
 const prior=calls.length;
 const legacy=await rpc({project:'sck_company',action:'origin_status'});
 expect(legacy.isError).not.toBe(true);
 expect(legacy.structuredContent.summary.fixtureLegacy).toBe('ops_origin_status');
 const pending=rpc({project:'sck_company',action:'health'});
 selected='arm-free-1';
 for(let i=0;i<100;i++){const [rows]=await company.db.query<[unknown[]]>("SELECT id FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});if(rows.length)break;await Bun.sleep(40);}
 const runner=queueRunner('native:mac-native');
 expect(await runner.drain()).toBe(1);
 const health=await pending;expect(health.isError).not.toBe(true);
 expect(health.structuredContent.status).toBe('unknown'); // Mac has no fixture health URL.
 const probes=health.structuredContent.summary.probes;
 expect(probes.find((p:any)=>p.asset==='arm-free-1')).toMatchObject({status:'probe_succeeded',stdout:'health=ok\nfixture=synthetic'});
 expect(probes.find((p:any)=>p.asset==='mac-native')).toMatchObject({status:'not_configured'});
 const timed=await rpc({project:'sck_company',action:'exec',asset:'mac-native',command:'uname',timeoutSec:120},true,0);
 expect(timed.isError).toBe(true);
 expect(timed.structuredContent.error.code).toBe('temporarily_unavailable');
 const timeoutJob=await readJob(company.db,timed.structuredContent.error.jobId);
 expect(timeoutJob?.state).toBe('error');
 expect(await runner.drain()).toBe(0);
 expect(calls.length).toBe(prior+1);
},30000);
run('registered source IDs and literal filters stay private; restart gate and OS refusal are audited in real DB',async()=>{
 const runner=queueRunner('native:mac-native');
 const runJob=async(args:Record<string,unknown>,requestedScope:'product.iterate'|'product.ops'=scope)=>{
   selected=String(args.asset);
   const pending=rpc(args,true,5000,requestedScope);
   for(let i=0;i<100;i++){const [rows]=await company.db.query<[unknown[]]>("SELECT id FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});if(rows.length)break;await Bun.sleep(40);}
   const drained=await runner.drain();
   if(drained!==1)throw new Error('synthetic expected a queued job: '+JSON.stringify(await pending));
   return await pending;
 };
 const assetArgs={action:'exec',project:'sck_company',asset:'arm-free-1',timeoutSec:5};
 const list=await rpc({action:'assets',project:'sck_company'},true,5000,'product.ops');
 expect(list.structuredContent.assets.find((a:any)=>a.assetId==='arm-free-1').capabilities.registeredDiagnostics.sck_company.restartableServices).toEqual(['fixture-business.service']);
 expect(JSON.stringify(list)).not.toContain('/srv/fixture home/logs');
 const literal='private opaque literal fixture';
 const search=await runJob({...assetArgs,asset:'mac-native',command:'tail -n 2 "/srv/fixture home/logs/sample.log" | grep -F "'+literal+'"'});
 expect(search.isError).not.toBe(true);expect(search.structuredContent.stdout).toBe('');
 const [filtered]=await company.db.query<[Array<{input:string}>]>('SELECT input FROM $r;',{r:new RecordId('ops_job',search.structuredContent.jobId)});
 const persisted=JSON.parse(filtered[0]!.input);
 expect(persisted?.plan).toEqual({kind:'log-tail',sourceId:'fixture-log',lines:2,pipeline:[]});
 const restart='systemctl restart fixture-business.service';
 expect((await rpc({...assetArgs,command:restart})).isError).toBe(true);
 expect((await rpc({...assetArgs,command:'systemctl restart sshd.service'},true,5000,'product.ops')).isError).toBe(true);
 expect((await rpc({...assetArgs,command:'systemctl restart unregistered.service'},true,5000,'product.ops')).isError).toBe(true);
 expect((await rpc({...assetArgs,asset:'mac-native',command:'launchctl kickstart org.surrealck.native.mac-native'},true,5000,'product.ops')).isError).toBe(true);
 const accepted=await runJob({...assetArgs,command:restart},'product.ops');
 expect(accepted.isError).not.toBe(true);expect(accepted.structuredContent.exitCode).toBe(0);
 restartPrivilegeDenied=true;
 try{
   const denied=await runJob({...assetArgs,command:restart},'product.ops');
   expect(denied.isError).toBe(true);
   expect(denied.structuredContent.error.code).toBe('not_configured');
   expect(denied.structuredContent.error.need).toContain('service_restart_privilege');
 }finally{restartPrivilegeDenied=false;}
 // A synthetic side effect followed by grant loss cannot be returned as an
 // authorized result. It still must retain the observed exit code in audit.
 changeGrantAfterExec=true;
 try{
   const changed=await runJob({...assetArgs,command:restart},'product.ops');
   expect(changed.isError).toBe(true);expect(changed.structuredContent.error.code).toBe('forbidden');
 }finally{changeGrantAfterExec=false;await grant();}
 const [audits,jobs]=await company.db.query<[any[],any[]]>("SELECT * FROM ops_audit WHERE command='mcp.cloud_diagnose'; SELECT * FROM ops_job WHERE command=$command;",{command:MCP_CLOUD_ASSET_JOB});
 const persistedText=JSON.stringify([audits,jobs]);
 expect(persistedText).not.toContain(literal);expect(persistedText).not.toContain('/srv/fixture home/logs/sample.log');
 expect(audits.some(a=>a.reason==='mcp:asset:runner:completed'&&String(a.summary).includes('unit=fixture-business.service')&&String(a.summary).includes('exitCode=0 durationMs='))).toBe(true);
 expect(audits.some(a=>a.reason==='mcp:asset:runner:not_configured'&&String(a.summary).includes('unit=fixture-business.service')&&String(a.summary).includes('exitCode=1 durationMs='))).toBe(true);
 expect(audits.some(a=>a.reason==='mcp:asset:runner:forbidden'&&String(a.summary).includes('unit=fixture-business.service')&&String(a.summary).includes('exitCode=0 durationMs='))).toBe(true);
 expect(audits.filter(a=>a.outcome==='denied'&&String(a.reason).startsWith('mcp:asset:')).length).toBeGreaterThanOrEqual(4);
},60000);
run('阶段D default asset IDs flow through actual HTTP, canonical durable jobs and runner-side resolution',async()=>{
 const defaults=structuredClone(landscape) as any;
 delete defaults.hosts[0].compute.diagnostics;delete defaults.hosts[1].compute.diagnostics;
 installLandscapeSource(()=>defaults);usingDefaults=true;
 try{
   // Same reserved ID, different synthetic address: deny the builtin grant.
   const changed=await rpc({action:'assets',project:'sck_company'},true,5000,'product.ops');
   expect(changed.structuredContent.assets.find((a:any)=>a.assetId==='arm-free-1').capabilities.registeredDiagnostics).toBeUndefined();
   expect((await rpc({action:'exec',project:'sck_company',asset:'arm-free-1',command:'systemctl restart sck-owner-backend.service'},true,5000,'product.ops')).isError).toBe(true);
   // Restore the approved identity for the positive synthetic route. The
   // injected queueRunner transport never establishes a real SSH connection.
   defaults.hosts[0].address=LEGACY_SSH_HOSTS['arm-free-1'].address;
   const list=await rpc({action:'assets',project:'sck_company'},true,5000,'product.ops');
   expect(list.isError).not.toBe(true);
   const assets=list.structuredContent.assets;
   expect(assets.find((a:any)=>a.assetId==='arm-free-1').capabilities.registeredDiagnostics.sck_company).toMatchObject({
     logServices:['sck-owner-backend.service','sck-owner-minute.service','sck-owner-daily.service','caddy.service'],
     restartableServices:['sck-owner-backend.service']});
   expect(assets.find((a:any)=>a.assetId==='mac-native').capabilities.registeredDiagnostics.sck_company).toMatchObject({
     logFiles:['native-runner','dispatcher'],directories:['logs','releases','current'],repositories:['operations'],restartableServices:[]});
   expect(JSON.stringify(list)).not.toContain('/Users/');
   const runner=queueRunner('native:mac-native');
   const attempt=async(asset:string,command:string,requestedScope:'product.iterate'|'product.ops'='product.iterate')=>{
     selected=asset;const pending=rpc({action:'exec',project:'sck_company',asset,command,timeoutSec:5},true,5000,requestedScope);
     for(let i=0;i<100;i++){const [rows]=await company.db.query<[unknown[]]>("SELECT id FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});if(rows.length)break;await Bun.sleep(40);}
     expect(await runner.drain()).toBe(1);const result=await pending;expect(result.isError).not.toBe(true);
     const [rows]=await company.db.query<[Array<{input:string}>]>('SELECT input FROM $r;',{r:new RecordId('ops_job',result.structuredContent.jobId)});
     expect(rows[0]?.input).not.toContain('/Users/');return JSON.parse(rows[0]!.input).plan;
   };
   expect((await attempt('arm-free-1','journalctl -u sck-owner-backend.service -n 5')).kind).toBe('journal-log');
   expect(await attempt('mac-native','tail -n 5 native-runner')).toEqual({kind:'log-tail',sourceId:'native-runner',lines:5,pipeline:[]});
   expect(await attempt('mac-native','ls -la releases')).toEqual({kind:'dir-list',sourceId:'releases',pipeline:[]});
   expect(await attempt('mac-native','readlink current')).toEqual({kind:'dir-link',sourceId:'current',pipeline:[]});
   // Synthetic transport only. No real business process is restarted in this test.
   expect((await attempt('arm-free-1','systemctl restart sck-owner-backend.service','product.ops')).kind).toBe('service-restart');
   expect((await rpc({action:'exec',project:'sck_company',asset:'arm-free-1',command:'systemctl restart sck-owner-backend.service'})).isError).toBe(true);
 }finally{usingDefaults=false;installLandscapeSource(()=>landscape);}
},60000);
run('six concurrent authorized HTTP jobs survive actual serial queue >20s; remaining signed budget is enforced',async()=>{
 const defaults=structuredClone(landscape) as any;
 delete defaults.hosts[0].compute.diagnostics;delete defaults.hosts[1].compute.diagnostics;
 defaults.hosts[0].address=LEGACY_SSH_HOSTS['arm-free-1'].address;
 installLandscapeSource(()=>defaults);
 try{
   const requested=[
     {asset:'arm-free-1',command:'journalctl -u sck-owner-backend.service -n 20 | grep -F 0.13.177'},
     {asset:'mac-native',command:'readlink current'},
     {asset:'mac-native',command:'ls -la logs'},
     {asset:'mac-native',command:'version'},
     {asset:'mac-native',command:'tail -n 5 native-runner'},
     {asset:'mac-native',command:'ls -la releases'},
   ];
   const keyOf=(asset:string,plan:{kind:string;sourceId?:string})=>asset+':'+plan.kind+':'+(plan.sourceId??'');
   type QueueRow={id:RecordId;input:string;created_at:unknown};
   type Observation={key:string;expires:number;queuedMs:number;effectiveSec:number;remainingMs:number};
   const rowsByPlan=new Map<string,{jobId:string;expires:number;created:number}>();
   const observations:Observation[]=[];
   const start=Date.now();
   // Five shortened, signed synthetic tokens bound the job to <49s; one
   // normal token measures the gateway's independent 30+60s queue window.
   // No test-clock replacement: this is a real wall-clock queued interval.
   const pending=requested.map((args,i)=>rpc({project:'sck_company',action:'exec',timeoutSec:30,...args},true,0,scope,
     {defaultWait:true,expiresIn:i===5?'15m':'49s'}));
   let rows:QueueRow[]=[];
   for(let i=0;i<125;i++){
     [rows]=await company.db.query<[QueueRow[]]>("SELECT id,input,created_at FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});
     if(rows.length===6)break;await Bun.sleep(40);
   }
   expect(rows).toHaveLength(6);
   for(const r of rows){
     const job=parseMcpCloudAssetJobInput(JSON.parse(r.input));
     const created=Date.parse(String(r.created_at)),expires=Date.parse(job.expiresAt);
     expect(Number.isFinite(created)).toBe(true);
     expect(job.timeoutSec).toBe(30);
     expect(job.plan.pipeline).toEqual([]);
     expect(r.input).not.toContain('grep -F');
     expect(expires-created).toBeGreaterThan(30_000);
     const planKey=keyOf(job.assetId,job.plan as {kind:string;sourceId?:string});
     if(planKey==='mac-native:dir-list:releases'){
       expect(expires-created).toBeGreaterThan(88_000);
       expect(expires-created).toBeLessThanOrEqual(90_100);
     }else{
       expect(expires-created).toBeGreaterThan(40_000);
       expect(expires-created).toBeLessThanOrEqual(49_000);
     }
     rowsByPlan.set(planKey,{jobId:String(r.id.id),created,expires});
   }
   expect(rowsByPlan.size).toBe(6);
   // All six are durably queued before draining. A different runner cannot
   // claim even a single one; the registered worker processes them serially.
   const wrong=queueRunner('other-runner');
   expect(await wrong.drain()).toBe(0);
   let active=0,maxActive=0;
   const runner=queueRunner('native:mac-native',async(asset,policy,plan,effectiveSec)=>{
     const planKey=keyOf(asset.assetId,plan as {kind:string;sourceId?:string}),row=rowsByPlan.get(planKey);
     expect(row).toBeDefined();expect(policy.platform).toBe(asset.assetId==='arm-free-1'?'linux':'darwin');
     const at=Date.now(),remainingMs=row!.expires-at;
     const next={key:planKey,expires:row!.expires,queuedMs:at-row!.created,effectiveSec,remainingMs};
     expect(effectiveSec).toBeGreaterThanOrEqual(1);expect(effectiveSec).toBeLessThanOrEqual(30);
     expect(effectiveSec*1000).toBeLessThanOrEqual(remainingMs+100);
     expect(Date.now()+effectiveSec*1000).toBeLessThanOrEqual(row!.expires+100);
     observations.push(next);active++;maxActive=Math.max(maxActive,active);
     try{
       // Fixed artificial transport delay, NOT production SSH. No real
       // commands or service restarts are invoked. It must fit the genuine
       // timeout granted to this first serial operation.
       if(observations.length===1){expect(effectiveSec).toBeGreaterThanOrEqual(23);await Bun.sleep(22_000);}
       const stdout=plan.kind==='journal-log'?'2026-12-30T12:00:00Z INFO fixture 0.13.177 ready':plan.kind==='dir-link'?'target=plugin-releases/'+'a'.repeat(40)+'/runtime':plan.kind==='runtime-version'?'version=0.13.177\nsha='+'a'.repeat(40):'synthetic diagnostic result';
       return {exitCode:0,timedOut:false,truncated:false,stdout,stderr:''};
     }finally{active--;}
   });
   const count=await runner.drain(),responses=await Promise.all(pending);
   expect(count).toBe(6);expect(maxActive).toBe(1);
   expect(Date.now()-start).toBeGreaterThanOrEqual(22_000);
   const delayed=observations.filter(o=>o.queuedMs>20_000&&o.effectiveSec<30);
   expect(delayed.length).toBeGreaterThanOrEqual(4);
   expect(delayed.every(o=>o.remainingMs<30_000&&o.effectiveSec*1000<=o.remainingMs+100)).toBe(true);
   for(let i=0;i<responses.length;i++){
     const result=responses[i]!;
     expect(result.isError).not.toBe(true);
     expect(result.structuredContent).toMatchObject({asset:requested[i]!.asset,exitCode:0,timedOut:false});
     const stored=await readJob(company.db,result.structuredContent.jobId);
     expect(stored?.state).toBe('done');expect(stored?.runner).toBe('native:mac-native');
     expect(rows.some(row=>String(row.id.id)===result.structuredContent.jobId)).toBe(true);
   }
   expect(new Set(responses.map(r=>r.structuredContent.jobId)).size).toBe(6);
   expect(responses[0]!.structuredContent.stdout).toContain('0.13.177 ready');
   // Actual elapsed queue/timeout numbers only, no synthetic token or URL.
   console.log('asset serial fixture evidence',JSON.stringify(observations.map(({key,queuedMs,effectiveSec,remainingMs})=>({key,queuedMs,effectiveSec,remainingMs}))));
 }finally{installLandscapeSource(()=>landscape);}
},90000);

run('real serial runner rejects a truly expired late result without returning its synthetic output',async()=>{
 const asset=resolveComputeAsset('sck_company','mac-native',scope),lateMarker='synthetic late result must not be delivered';
 const expires=Date.now()+3500;
 const job=parseMcpCloudAssetJobInput({subject:sub,projects:['sck_company'],roles:['engineering'],expiresAt:new Date(expires).toISOString(),
   sessionId:sid,tenantId:tenant,scope,project:'sck_company',assetId:asset.assetId,timeoutSec:30,plan:compileControlledCommand('uname',asset.policy)});
 let executions=0;
 const id=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:job as unknown as Record<string,unknown>,actor:'mcp:'+sub,actorKind:'agent'});
 const runner=queueRunner('native:mac-native',async(_,__,___,effectiveSec)=>{
   executions++;expect(effectiveSec).toBeGreaterThanOrEqual(1);expect(effectiveSec).toBeLessThan(30);
   expect(Date.now()+effectiveSec*1000).toBeLessThanOrEqual(expires+100);
   // Intentionally misbehaving synthetic transport: waits past the job
   // deadline even after being given the smaller legitimate execution cap.
   // No real task/process is started; authorization must still fence result.
   await Bun.sleep(Math.max(0,expires-Date.now())+100);
   return {exitCode:0,timedOut:false,truncated:false,stdout:lateMarker,stderr:''};
 });
 expect(await runner.drain()).toBe(1);expect(executions).toBe(1);
 const stored=await readJob(company.db,id);
 expect(stored?.state).toBe('error');expect(String(stored?.error)).toContain('forbidden');
 expect(JSON.stringify(stored)).not.toContain(lateMarker);
},20000);

run('release SHA remains exact through real MCP HTTP, fork job storage and gateway literal projection',async()=>{
  const defaults=structuredClone(landscape) as any;
  delete defaults.hosts[0].compute.diagnostics;delete defaults.hosts[1].compute.diagnostics;
  defaults.hosts[0].address=LEGACY_SSH_HOSTS['arm-free-1'].address;
  installLandscapeSource(()=>defaults);
  const sha='1234567890abcdef1234567890abcdef12345678';
  const secret='9876543210fedcba9876543210fedcba98765432';
  const target='target=plugin-releases/'+sha+'/runtime';
  const runner=queueRunner('native:mac-native',async(_asset,_policy,plan)=>{
    const stdout=plan.kind==='dir-link'?'targetWithinRegisteredRoot=true\n'+target
      :plan.kind==='dir-stat'?'targetWithinRegisteredRoot=true\n'+target+'\nkind=symlink\ntargetKind=directory'
      :plan.kind==='runtime-version'?'version=0.13.177\nsha='+sha
      :plan.kind==='journal-log'?JSON.stringify({version:'0.13.177',sha,token:secret,headers:{Authorization:secret}})+'\nAuthorization: Bearer '+secret+'\nsha='+secret
      :'unexpected fixture plan';
    return {exitCode:0,timedOut:false,truncated:false,stdout,stderr:''};
  });
  try{
    const request=async(asset:string,command:string)=>{
      const pending=rpc({action:'exec',project:'sck_company',asset,command,timeoutSec:5});
      for(let i=0;i<100;i++){
        const [rows]=await company.db.query<[unknown[]]>("SELECT id FROM ops_job WHERE state='queued' AND command=$command;",{command:MCP_CLOUD_ASSET_JOB});
        if(rows.length)break;await Bun.sleep(40);
      }
      expect(await runner.drain()).toBe(1);
      const result=await pending;expect(result.isError).not.toBe(true);
      const job=await readJob(company.db,result.structuredContent.jobId);
      expect(job?.state).toBe('done');
      // True queued result is serialized by storeCloudAssetResult, read and
      // returned through the actual authenticated HTTP MCP path.
      expect(JSON.stringify(job)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(job)).toContain(sha);
      return result.structuredContent.stdout;
    };
    expect(await request('mac-native','readlink current | grep -F '+sha)).toBe(target+'\n');
    const stat=await request('mac-native','stat current');expect(stat).toContain(target);expect(stat).toContain('targetKind=directory');
    expect(await request('mac-native','version')).toBe('version=0.13.177\nsha='+sha);
    const logged=await request('arm-free-1','journalctl -u sck-owner-backend.service -n 5 | grep -F 0.13.177');
    expect(JSON.parse(logged)).toEqual({version:'0.13.177',sha,token:'[redacted]',headers:'[redacted]'});
  }finally{installLandscapeSource(()=>landscape);}
},60000);

run('queued job loses current grant/session: target runner rejects before real execution',async()=>{
 const asset=resolveComputeAsset('sck_company','mac-native',scope);
 const make=()=>parseMcpCloudAssetJobInput({subject:sub,projects:['sck_company'],roles:['engineering'],expiresAt:new Date(Date.now()+30000).toISOString(),
    sessionId:sid,tenantId:tenant,scope,project:'sck_company',assetId:asset.assetId,timeoutSec:5,plan:compileControlledCommand('uname',asset.policy)}) as unknown as Record<string,unknown>;
 const runner=queueRunner('native:mac-native');const prior=calls.length;
 const malformed=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:{...make(),plan:{kind:'os-version',pipeline:[],shell:'fixture-forged-never-execute'}},actor:'mcp:'+sub,actorKind:'agent'});
 expect(await runner.drain()).toBe(1);expect((await readJob(company.db,malformed))?.state).toBe('error');
 // Only synthetic adversarial queue rows: the runner may audit a denial, but
 // must never execute a forged source or formerly ephemeral search term.
 for(const plan of [{kind:'log-tail',sourceId:'other-project-file',lines:2,pipeline:[]},
   {kind:'os-version',pipeline:[{kind:'grep',term:'arbitrary-synthetic-word'}]}]){
   const forged=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:{...make(),plan},actor:'mcp:'+sub,actorKind:'agent'});
   expect(await runner.drain()).toBe(1);expect((await readJob(company.db,forged))?.state).toBe('error');expect(calls.length).toBe(prior);
 }
 const expired=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:{...make(),expiresAt:new Date(Date.now()-1000).toISOString()},actor:'mcp:'+sub,actorKind:'agent'});
 expect(await runner.drain()).toBe(1);expect((await readJob(company.db,expired))?.state).toBe('error');expect(calls.length).toBe(prior);
 const first=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:make(),actor:'mcp:'+sub,actorKind:'agent'});
 await grant(['other']);expect(await runner.drain()).toBe(1);expect((await readJob(company.db,first))?.state).toBe('error');expect(calls.length).toBe(prior);
 await grant();
 const roleJob=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:make(),actor:'mcp:'+sub,actorKind:'agent'});
 await grant(['sck_company'],['qa']);expect(await runner.drain()).toBe(1);expect((await readJob(company.db,roleJob))?.state).toBe('error');expect(calls.length).toBe(prior);
 await grant();const second=await enqueueJob(company.db,{command:MCP_CLOUD_ASSET_JOB,input:make(),actor:'mcp:'+sub,actorKind:'agent'});
 await company.db.query('CREATE ONLY $r SET state=\'confirmed\';',{r:new RecordId('company_meta','mcp_agent_revoke:session:'+sid)});
 expect(await runner.drain()).toBe(1);expect((await readJob(company.db,second))?.state).toBe('error');expect(calls.length).toBe(prior);
},30000);
