/** Actual company fork + transaction/receipt + VPS enqueue/wait + native consumer.
 * Only the final transport is synthetic; this never opens a real webhook, Space or tab. */
import {afterAll,beforeAll,test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {Surreal,RecordId} from 'surrealdb';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {dualCall,ownerOpen,type DualActor} from '../../src/dual-queue.ts';
import {MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {createMcpJobRunners} from '../src/mcp-job-runners.ts';
import {OpsJobRunner} from '../../src/cloud/ops-jobs.ts';
import {executeMcpBoundJob} from '../../src/mcp-bound-exec.ts';
import {MCP_EXECUTOR_WAKE_JOB} from '../../src/mcp-bound-jobs.ts';
import {readJob} from '../src/jobs.ts';
import {fixture as egoCli} from '../../tests/fixtures/ego-wake-cli.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',runtest=test.skipIf(!enabled);
const scope='product.iterate' as const,project='wake_fixture',tenantId='tenant-wake-synth',coord='coord-wake-synth',exec='exec-wake-synth',sid='session-wake-synth';
const key=()=>crypto.randomUUID(),meta=(s:string)=>new RecordId('company_meta',s), grant=(s:string)=>coordinationRecord('grant',s);
const actor:DualActor={sub:coord,sessionId:sid,identity:'coordinator',scope,projects:[project],tokenExp:Math.ceil(Date.now()/1000)+600};
const activeChannel={kind:'runner_web_bridge' as const,runnerId:'native:wake-fixture',adapter:'ego_browser',spaceName:'test space',tabTitleIncludes:'test chat',urlPrefix:'https://chat.example.org/c/'};
const password='synthetic-only-wake-fork',ns='stage3b_wake_fixture';
let company:CompanyDatabase, db:Surreal,url:string,proc:ReturnType<typeof Bun.spawn>,dir:string;
const connect=async()=>{const d=new Surreal();await d.connect(url);await d.signin({username:'root',password});await d.use({namespace:ns,database:'main'});return d;};
const principals=(on=true)=>[coord,exec].map((sub,i)=>({sub,label:sub,providers:['cloud-agent'],enabled:i?on:true,
  cloudAgent:{identityKey:sub,tenantId,scope,identity:i?'executor':'coordinator',...(i?{coordinatorSub:coord,wakeChannel:activeChannel}:{})}}));
const savePrincipals=async(on=true)=>db.query('UPSERT ONLY $p SET principals=$items;',{p:MCP_PRINCIPALS_RECORD,items:principals(on)});
beforeAll(async()=>{
  if(!enabled)return;
  installNodeHost();dir=mkdtempSync(join(tmpdir(),'sck-wake-ops-fork-'));
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});
  const port=probe.port!;probe.stop(true);
  proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
  if(!ready)throw new Error('fixture fork unavailable');
  url='ws://127.0.0.1:'+port+'/rpc';company=new CompanyDatabase({url,rootUser:'root',rootPassword:password,namespace:ns,database:'main'});
  await company.connect();await company.db.use({namespace:ns,database:'main'});await company.bootstrap();db=company.db;
  await savePrincipals();
  await db.query("UPSERT ONLY $p CONTENT {name:'fixture',repo_path:'fixture',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',project)});
  for(const sub of [coord,exec])await db.query('CREATE ONLY $r CONTENT $v;',{r:grant(sub),v:{subject:sub,enabled:true,projects:[project],roles:['engineering'],tasks:[],codeProjects:[]}});
},90000);
afterAll(async()=>{if(!enabled)return;await company?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});

const effects:{id?:string;meta:string}[]=[];
const consumer=(runnerId:string)=>new OpsJobRunner({db,runner:runnerId,runnerOnlyCommands:new Set(),opsCall:async()=>{throw Error('unused');},
  runnerOnly:async()=>{throw Error('unused');},hostExec:async()=>{throw Error('unused');},
  mcpBound:({actor:opActor,jobId,command,input})=>executeMcpBoundJob(command,input,{db,ops:{mcpBoundCall:async()=>{throw Error('unused');}},
    executorWake:{actor:opActor,runnerId,jobId,deliver:async(channel,delivery)=>{
      expect(channel.kind).toBe('runner_web_bridge');effects.push({id:jobId,meta:JSON.stringify(delivery)});
      return {status:'sent' as const,at:new Date().toISOString(),extraneous:'fixture-secret-never-persist'};}}})});
async function begin(vpsOffset=0,waitMs?:number){
  await savePrincipals();
  const open=await ownerOpen(db,{project,coordinatorSub:coord,title:'绑定作业隔离测试',message:'仅在公司fork测试',requestKey:key()},'fixture-owner') as any;
  const args={coordinatorId:open.coordinatorId,taskId:open.taskId,expectedVersion:open.version,action:'dispatch',executorSub:exec,message:'fixture-confidential-instruction-never-in-ops-job',requestKey:key()};
  const runner=createMcpJobRunners({db:connect,now:()=>new Date(Date.now()+vpsOffset),waitMs}).executorWake;
  const reply=dualCall(db,actor,'coordination_dispatch',args,undefined,runner).catch((err:unknown)=>{
    if((err as {code?:string}).code==='forbidden')return {denied:true,wake:undefined};throw err;});
  let jobId:string|undefined;
  for(let i=0;i<200;i++){
    const [rows]=await db.query<[Array<{id:RecordId,input:string}>]>("SELECT id,input FROM ops_job WHERE state='queued' AND command=$cmd;",{cmd:MCP_EXECUTOR_WAKE_JOB});
    jobId=rows.find(v=>JSON.parse(v.input).taskId===open.taskId)?.id.id as string|undefined;
    if(jobId)break;
    await Bun.sleep(20);
  }
  if(!jobId){const r=await reply;throw new Error('expected actual queued wake; status='+JSON.stringify(r.wake));}
  return {args,jobId,reply,runner,taskId:open.taskId};
}
runtest('real dispatch/reservation/ops_job/native authorized receipt, exact target and no duplicate effects',async()=>{
  const b=await begin();
  const wait=await readJob(db,b.jobId);
  expect(wait?.state).toBe('queued');expect(Object.keys(JSON.parse(String((await db.select<{input:string}>(new RecordId('ops_job',b.jobId)))?.input))).sort()).toEqual(['subject','projects','roles','expiresAt','sessionId','tenantId','scope','executorSub','taskId','version','project','wakeKind','wakeId'].sort());
  expect(await consumer('native:other').drain()).toBe(0);expect((await readJob(db,b.jobId))?.state).toBe('queued');
  expect(await consumer(activeChannel.runnerId).drain()).toBe(1);const result=await b.reply;
  expect(result.wake).toMatchObject({attempted:true,channelKind:'runner_web_bridge',status:'sent'});
  expect(effects.at(-1)?.id).toBe(b.jobId);
  const n=effects.length;
  expect(JSON.parse(effects.at(-1)!.meta)).toMatchObject({event:'dispatch',taskId:b.taskId,project,wakeId:b.jobId});
  expect(await dualCall(db,actor,'coordination_dispatch',b.args,undefined,b.runner)).toEqual(result);
  expect(effects.length).toBe(n);expect(await consumer(activeChannel.runnerId).drain()).toBe(0);
  const done=await readJob(db,b.jobId);expect(done?.state).toBe('done');
  expect(JSON.stringify(done)).not.toContain('fixture-confidential-instruction');expect(JSON.stringify(done)).not.toContain('fixture-secret');
  expect(JSON.stringify(done)).not.toContain('example.org');expect(JSON.stringify(done)).not.toContain(activeChannel.spaceName);
},30000);
// Spoof Date.now only in separate native processes, including the fake Ego CLI.
// Real queue, routing, grants, reservation latch, consumer, adapter and two IPC rounds.
runtest('DB clock, not VPS or Mac clock, authorizes ±25s skew, preserves the real budget and refuses real expiry',async()=>{
 const base=mkdtempSync(join(tmpdir(),'sck-wake-clock-'));
 try{
  const bin=join(base,'ego'),trace=join(base,'trace');
  writeFileSync(bin,egoCli,{mode:0o700});writeFileSync(join(base,'scenario'),'suffix');
  const worker=async(skew:number,runner:string)=>{
   writeFileSync(join(base,'clock-offset'),String(skew));
   const f=fileURLToPath(new URL('./fixtures/wake-skew-runner.ts',import.meta.url));
   const child=Bun.spawn([process.execPath,f,url,ns,String(skew),runner],{env:{PATH:process.env.PATH,SCK_EGO_BROWSER_BIN:bin},stdout:'pipe',stderr:'pipe'});
   const [out,err,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
   if(exit)throw Error('synthetic runner: '+err.slice(-500));return JSON.parse(out);
  };
  for(const skew of [25000,-25000])for(const expired of [false,true]){
   const b=await begin(-skew);
   const res=meta('dual:wake:'+b.jobId),op=new RecordId('ops_job',b.jobId);
   const binding=await db.select<any>(res);
   if(!binding)throw Error('missing wake reservation');
   expect(Date.parse(binding.expiresAt)-Date.parse(binding.at)).toBe(18000);
   if(expired){
     const [past]=await db.query<[string]>('RETURN <string>(time::now()-1s);');
     const row=await db.select<{input:string}>(op);if(!row)throw Error('missing wake job');
     await db.query(`BEGIN;
       LET $start=<datetime>$end-18s;
       UPDATE ONLY $r SET at=<string>$start,deliveryStartedAt=<string>$start,expiresAt=$end;
       UPDATE ONLY $o SET input=$input; COMMIT;`,
       {r:res,o:op,end:past,input:JSON.stringify({...JSON.parse(row.input),expiresAt:past})});
   }
   const linesBefore=existsSync(trace)?readFileSync(trace,'utf8'):'';
   expect(await worker(skew,'native:other')).toMatchObject({drained:0,delivered:0});
   expect((await readJob(db,b.jobId))?.state).toBe('queued');
   const correct=await worker(skew,activeChannel.runnerId),msg=await b.reply;
   expect(correct.drained).toBe(1);
   const record=existsSync(trace)?readFileSync(trace,'utf8').slice(linesBefore.length):'';
   if(expired){
     expect(msg.wake).toMatchObject({status:'failed',reason:'wake_deadline'});expect(correct.delivered).toBe(0);expect(record).toBe('');
   }else{
     expect(msg.wake).toMatchObject({status:'sent'});expect(correct.delivered).toBe(1);
     expect(correct.localRemaining).toBeGreaterThan(0);expect(correct.localRemaining).toBeLessThanOrEqual(18000);
     expect(Math.abs(correct.localRemaining-correct.dbRemaining)).toBeLessThan(750);
     expect(record.split('["click"]').length-1).toBe(1);expect(record).toContain('["finish",[]]');
   }
  }
 }finally{rmSync(base,{recursive:true,force:true});}
},60000);

runtest('a genuine native wait timeout is projected through the durable dispatch receipt',async()=>{
 const b=await begin(0,650);
 expect((await b.reply).wake).toMatchObject({status:'failed',reason:'wake_wait_timeout'});
 expect((await readJob(db,b.jobId))?.state).toBe('error');
},10000);
runtest('real job re-reads revocation and current target; refusal preserves queued instruction and never calls transport',async()=>{
 for(const fault of ['disabled','session-revoked','project','target','expired','binding'] as const){
  const b=await begin(),n=effects.length,f=meta('mcp_agent_revoke:session:'+sid);
  if(fault==='disabled')await savePrincipals(false);
  if(fault==='session-revoked')await db.query("CREATE ONLY $f SET subject=$coord,state='revoked';",{f,coord});
  if(fault==='project')await db.query("UPDATE ONLY $g SET projects=['other'];",{g:grant(exec)});
  if(fault==='target')await db.query("UPDATE ONLY $t SET target='different-exec';",{t:meta('dual:task:'+b.taskId)});
  if(fault==='expired')await db.query("UPDATE ONLY $r SET expiresAt='2001-01-01T00:00:00.000Z';",{r:meta('dual:wake:'+b.jobId)});
  if(fault==='binding')await db.query("UPDATE ONLY $r SET sessionId='different-session';",{r:meta('dual:wake:'+b.jobId)});
  try{
   expect(await consumer(activeChannel.runnerId).drain()).toBe(1);
   if(fault==='session-revoked')expect(await b.reply).toMatchObject({denied:true}); // final caller recheck forbids delivery of even the wake receipt
   else expect((await b.reply).wake).toMatchObject({attempted:true,status:'failed',reason:fault==='expired'?'wake_deadline':'wake_authorization_changed'});
   expect((await readJob(db,b.jobId))?.state).toBe('error');
   expect((await db.select<any>(meta('dual:task:'+b.taskId)))?.state).toBe('queued');
   expect(effects.length).toBe(n);
  }finally{
   if(fault==='session-revoked')await db.query('DELETE $f;',{f});
   if(fault==='project')await db.query("UPDATE ONLY $g SET projects=[$p];",{g:grant(exec),p:project});await savePrincipals();
  }
 }
},60000);

// Test the transport primitive only with loopback synthetic origin + interception proxy.
// The outer public-address guard is separately evaluated without making any real requests.
runtest('native Bun HTTPS transport pins actual peer, validates original DNS cert and never uses ambient proxy',async()=>{
  const tlsdir=mkdtempSync(join(tmpdir(),'wake-tls-fixture-'));
  let target:ReturnType<typeof Bun.serve>|undefined,proxy:ReturnType<typeof Bun.serve>|undefined;
  let valid=0,other=0,proxyHits=0;
  try{
    const cert=join(tlsdir,'self.crt'),k=join(tlsdir,'self.key'),cfg=join(tlsdir,'test.cnf');
    writeFileSync(cfg,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\nCN=wake-fixture.invalid\n[v3]\nsubjectAltName=DNS:wake-fixture.invalid\nbasicConstraints=CA:true\n');
    const keygen=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',cfg,'-keyout',k,'-out',cert],{stdout:'ignore',stderr:'ignore'});
    expect(keygen.exitCode).toBe(0);
    target=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(k),cert:Bun.file(cert)},fetch:async req=>{
      if(new URL(req.url).pathname==='/expected'&&req.method==='POST'&&req.headers.get('host')?.startsWith('wake-fixture.invalid:')&&
          req.headers.get('authorization')==='Synthetic proof'&&(await req.text())==='{}')valid++;else other++;
      return new Response(null,{status:204});
    }});
    proxy=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){proxyHits++;return new Response(null,{status:500});}});
    const module=fileURLToPath(new URL('../../src/runner/executor-wake-https.ts',import.meta.url));
    const src=`import { postPinnedWakeHttps as post } from ${JSON.stringify(module)};
      const run=async(h,p)=>post(new URL('https://'+h+':${target.port}/'+p),{family:4,address:'127.0.0.1'},'{}','Synthetic proof',AbortSignal.timeout(3000)).catch(()=>0);
      console.log(JSON.stringify([await run('wake-fixture.invalid','expected'),await run('wrong-fixture.invalid','must-not-send')]));
    `;
    const proxyUrl='http://127.0.0.1:'+proxy.port;
    const child=Bun.spawn([process.execPath,'-e',src],{env:{PATH:process.env.PATH,NODE_EXTRA_CA_CERTS:cert,HTTPS_PROXY:proxyUrl,https_proxy:proxyUrl,HTTP_PROXY:proxyUrl,http_proxy:proxyUrl,NO_PROXY:'',no_proxy:''},stdout:'pipe',stderr:'ignore'});
    const actual=await new Response(child.stdout).text();expect(await child.exited).toBe(0);
    expect(JSON.parse(actual)).toEqual([204,0]);expect(valid).toBe(1);expect(other).toBe(0);expect(proxyHits).toBe(0);
  }finally{target?.stop(true);proxy?.stop(true);rmSync(tlsdir,{recursive:true,force:true});}
},15000);
