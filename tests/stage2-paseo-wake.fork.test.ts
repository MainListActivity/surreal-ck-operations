import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {coordinationRecord} from '../src/coordination.ts';
import {dualCall} from '../src/dual-queue.ts';
import {dualSeatRecord} from '../src/dual-seats.ts';
import {paseoRosterRef} from '../src/dual-roster.ts';
import {sha256Hex} from '../src/sha256.ts';
import {OpsJobRunner} from '../src/cloud/ops-jobs.ts';
import {queuePaseoWake,executePaseoWake,type PaseoWakeInput,type PaseoWakePorts} from '../src/dual-paseo-wake.ts';
import {startOpsJobDrain} from '../src/runner/ops-job-drain.ts';
import {paseoWakePorts} from '../src/runner/paseo-wake.ts';
const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
let db:Surreal,dir='',proc:ReturnType<typeof Bun.spawn>,cli='',trace='',view='';
const tenant='fixture-wake-tenant',subject='fixture-coordinator',executorSub='fixture-executor',coordinatorId='seat-fixture',hostId='mac-native',runner='native:'+hostId,scope='product.iterate' as const,project='alpha';
const meta=(s:string)=>new RecordId('company_meta',s);
beforeAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 const bin=process.env.SCK_TEST_SURREAL_BIN;if(!bin||!Bun.spawnSync([bin,'version']).stdout.toString().includes('native-quota'))throw Error('company fork required');
 dir=mkdtempSync(join(tmpdir(),'stage2-paseo-wake-'));const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=probe.port;probe.stop(true);
 proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass','fixture-only','--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 for(let i=0;i<200;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok)break;}catch{}await Bun.sleep(35);}
 db=new Surreal();await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password:'fixture-only'});await db.use({namespace:'synthetic_wake',database:'company'});
 await db.query('DEFINE TABLE company_meta SCHEMALESS;DEFINE TABLE audit SCHEMALESS;'+readFileSync(join(import.meta.dir,'../schema/058-owner-end.surql'),'utf8'));
 await db.query('UPSERT ONLY $row SET principals=$p;',{row:MCP_PRINCIPALS_RECORD,p:[
  {sub:subject,enabled:true,label:subject,providers:['company-coordinator'],cloudAgent:{identityKey:subject,tenantId:tenant,scope,identity:'coordinator'}},
  {sub:executorSub,enabled:true,label:executorSub,providers:['cloud-agent'],cloudAgent:{identityKey:executorSub,tenantId:tenant,scope,identity:'executor'}}]});
 for(const s of [subject,executorSub])await db.query('UPSERT ONLY $row CONTENT $value;',{row:coordinationRecord('grant',s),value:{subject:s,enabled:true,projects:[project],roles:['engineering']}});
 await db.query('UPSERT ONLY $row CONTENT $value;',{row:dualSeatRecord(tenant,subject,coordinatorId),value:{kind:'dual_seat',tenantId:tenant,coordinatorSub:subject,coordinatorId,revision:1,state:'active',scope,projects:[project]}});
 cli=join(dir,'fixture-cli');view=join(dir,'view');trace=join(dir,'trace');
 writeFileSync(cli,`#!/bin/sh
printf '%s %s\\n' "$1" "$2" >> "${trace}"
case "$1" in
 inspect) [ "$#" = 3 ] && [ "$3" = --json ] || exit 3; cat "${view}";;
 send) [ "$#" = 6 ] && [ "$3" = --no-wait ] && [ "$4" = --json ] && [ "$5" = --prompt-file ] || exit 4; cat "$6" >> "${trace}"; printf '\\n' >> "${trace}";;
 *) exit 9;;
esac
`);chmodSync(cli,0o700);
},60000);
afterAll(async()=>{await db?.close();proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});
async function seed(){
 const r:PaseoWakeInput={taskId:crypto.randomUUID(),version:2,project,executorSessionId:'paseo:'+crypto.randomUUID(),subject,executorSub,sessionId:'fixture-session',tenantId:tenant,scope,coordinatorId,tokenExp:Math.floor(Date.now()/1000)+360};
 const roster=paseoRosterRef(tenant,r.executorSessionId),task=meta('dual:task:'+r.taskId);
 await db.query('CREATE ONLY $row CONTENT $value;',{row:roster,value:{kind:'dual_paseo_roster',tenantId:tenant,sessionId:r.executorSessionId,executorSub,runnerId:hostId,enabled:true,registrationRevision:1,confirmedActive:true,archived:false,projects:[project],scopes:[scope]}});
 await db.query('CREATE ONLY $row CONTENT $value;',{row:meta('dual:team:'+sha256Hex(JSON.stringify([tenant,r.executorSessionId]))),value:{kind:'dual_team_member',tenantId:tenant,sessionId:r.executorSessionId,coordinatorSub:subject,coordinatorId,executorSub,runnerId:hostId}});
 await db.query('CREATE ONLY $row CONTENT $value;',{row:task,value:{kind:'dual_task',taskId:r.taskId,tenantId:tenant,scope,project,version:r.version,state:'queued',title:'fixture task',ownerMessage:'fixture',participants:[],coordinatorSub:subject,coordinatorId,target:executorSub,executorSessionId:r.executorSessionId,instruction:'sensitive fixture body must not be transmitted'}});
 const key=r.taskId+':0000000002',origin=new RecordId('audit','dual:'+key);
 await db.query('CREATE ONLY $row CONTENT $value;',{row:origin,value:{kind:'dual_event',eventKey:key,action:'dispatch',version:2,state:'queued',taskId:r.taskId,tenantId:tenant,scope,project,actor:subject,coordinatorSub:subject,coordinatorId,recipientSub:executorSub,executorSessionId:r.executorSessionId,at:new Date().toISOString()}});
 return {r,roster,task,origin};
}
const runnerFor=(id:string,ports:PaseoWakePorts)=>new OpsJobRunner({db,runner:id,runnerOnlyCommands:new Set(),opsCall:async()=>{throw Error('unexpected');},runnerOnly:async()=>{throw Error('unexpected');},hostExec:async()=>{throw Error('unexpected');},paseoWake:(input,jobId)=>executePaseoWake(db,id,input,jobId,ports)});
async function exercise(status:string,pending:number,archived=false,revoke=false){
 const {r,roster,task}=await seed();writeFileSync(trace,'');writeFileSync(view,JSON.stringify({Id:r.executorSessionId.slice(6),Archived:archived,ArchivedAt:null,Status:status,PendingPermissions:Array.from({length:pending},()=>({private:'must-not-escape'}))}));
 const ports=paseoWakePorts(cli);const real=ports.inspect;
 if(revoke)ports.inspect=async id=>{const obs=await real(id);await db.query('UPDATE ONLY $row SET enabled=false;',{row:roster});return obs;};
 const queued=await queuePaseoWake(db,r,0);expect(queued.status).toBe('pending');expect(queued.jobId).toBeDefined();
 for(const wrong of ['native:other-host',hostId,'plugin:mac-native']){
   expect(await runnerFor(wrong,ports).drain()).toBe(0);
   expect((await db.select<any>(new RecordId('ops_job',queued.jobId!)))?.state).toBe('queued');
 }
 expect(readFileSync(trace,'utf8')).toBe('');
 await runnerFor(runner,ports).drain();
 const receipt=await queuePaseoWake(db,r,0);
 const record=await db.select<any>(new RecordId('ops_job',queued.jobId!));if(!record)throw Error('missing job');expect(record.state).toBe('done');
 expect(await db.select<any>(task)).toMatchObject({state:'queued',version:r.version});
 expect(JSON.stringify(record)).not.toContain('sensitive fixture body');
 return {r,receipt,record,trace:readFileSync(trace,'utf8')};
}
run('company fork real ops_job + native CLI exact inspect/send only; same version cannot resend',async()=>{
 for(const status of ['idle','closed']){
  const x=await exercise(status,0);expect(x.receipt.status).toBe('sent');
  expect(x.trace.trim().split('\n')).toEqual(['inspect '+x.r.executorSessionId.slice(6),'send '+x.r.executorSessionId.slice(6),JSON.stringify({taskId:x.r.taskId,version:2,project,executorSessionId:x.r.executorSessionId})]);
  await runnerFor(runner,paseoWakePorts(cli)).drain();expect(readFileSync(trace,'utf8')).toBe(x.trace);
 }
},30000);
run('busy/permission/archived/opt-in withdrawn after inspect: no send, task remains queued',async()=>{
 for(const [status,pending,archived,revoke,expected] of [
  ['running',0,false,false,'busy'],['idle',1,false,false,'needs_attention'],['idle',0,true,false,'archived'],['idle',0,false,true,'forbidden']
 ] as const){
  const x=await exercise(status,pending,archived,revoke);expect(JSON.parse(x.record.result).status).toBe(expected);
  expect(x.trace).toBe('inspect '+x.r.executorSessionId.slice(6)+'\n');
 }
},30000);

run('revoked coordinator session and removed member before native claim never inspect; row stays queued',async()=>{
 for(const reason of ['session','member'] as const){
  const {r,task}=await seed();writeFileSync(trace,'');writeFileSync(view,JSON.stringify({Id:r.executorSessionId.slice(6),Archived:false,Status:'idle',PendingPermissions:[]}));
  r.sessionId='fixture-session-'+crypto.randomUUID();
  const q=await queuePaseoWake(db,r,0);expect(q.status).toBe('pending');
  if(reason==='session')await db.query('CREATE ONLY $row CONTENT $value;',{row:meta('mcp_agent_revoke:session:'+r.sessionId),value:{subject:r.subject}});
  else await db.query('DELETE $row;',{row:meta('dual:team:'+sha256Hex(JSON.stringify([tenant,r.executorSessionId])))});
  await runnerFor(runner,paseoWakePorts(cli)).drain();expect(readFileSync(trace,'utf8')).toBe('');
  const job=await db.select<any>(new RecordId('ops_job',q.jobId!));if(!job)throw Error('missing job');
  expect(JSON.parse(job.result).status).toBe('forbidden');expect(await db.select<any>(task)).toMatchObject({state:'queued'});
 }
},30000);

run('member binding or participant snapshot changed after inspection: second fence rejects send',async()=>{
 for(const reason of ['member-executor','member-runner','participants'] as const){
  const {r,task}=await seed();writeFileSync(trace,'');writeFileSync(view,JSON.stringify({Id:r.executorSessionId.slice(6),Archived:false,Status:'idle',PendingPermissions:[]}));
  const q=await queuePaseoWake(db,r,0);expect(q.status).toBe('pending');
  const ports=paseoWakePorts(cli),inspect=ports.inspect;
  ports.inspect=async id=>{
   const obs=await inspect(id),member=meta('dual:team:'+sha256Hex(JSON.stringify([tenant,r.executorSessionId])));
   if(reason==='member-executor')await db.query("UPDATE ONLY $row SET executorSub='different-executor';",{row:member});
   if(reason==='member-runner')await db.query("UPDATE ONLY $row SET runnerId='different-runner';",{row:member});
   if(reason==='participants')await db.query("UPDATE ONLY $row SET participantSessions=[];",{row:task});
   return obs;
  };
  await runnerFor(runner,ports).drain();
  expect(readFileSync(trace,'utf8')).toBe('inspect '+r.executorSessionId.slice(6)+'\n');
  const job=await db.select<any>(new RecordId('ops_job',q.jobId!));if(!job)throw Error('missing job');
  expect(JSON.parse(job.result).status).toBe('forbidden');expect(await db.select<any>(task)).toMatchObject({state:'queued',version:r.version});
 }
},30000);

run('late cleanup writes one forbidden receipt without affecting a later wake or inspecting a session',async()=>{
 const {r,task}=await seed(),q=await queuePaseoWake(db,r,0);writeFileSync(trace,'');
 const job=new RecordId('ops_job',q.jobId!),activity=meta('dual:activity:'+r.taskId),at=new Date().toISOString();
 await db.query("UPDATE $job SET created_at=time::now()-25s;UPDATE $task SET version=3,state='claimed'; UPDATE $activity SET lastWakeId='subsequent',lastWake=$fact;",{job,task,activity,fact:{kind:'paseo',status:'pending',at}});
 expect(await runnerFor('native:other-host',paseoWakePorts(cli)).drain()).toBe(1);
 expect((await db.select<any>(job))?.result).toBe('{"status":"forbidden"}');
 expect((await db.select<any>(activity))?.lastWake).toEqual({kind:'paseo',status:'pending',at});
 expect((await db.select<any>(new RecordId('audit','dual:'+r.taskId+':0000000002:paseo')))?.wake).toMatchObject({kind:'paseo',status:'forbidden'});
 expect(await runnerFor(runner,paseoWakePorts(cli)).drain()).toBe(0);expect(readFileSync(trace,'utf8')).toBe('');
},30000);

run('terminal housekeeping never authors wake history for a different immutable dispatch',async()=>{
 const {r,origin}=await seed(),q=await queuePaseoWake(db,r,0);writeFileSync(trace,'');
 const job=new RecordId('ops_job',q.jobId!);
 await db.query("UPDATE $job SET created_at=time::now()-25s;UPDATE $origin SET tenantId='other-tenant';",{job,origin});
 expect(await runnerFor('native:other-host',paseoWakePorts(cli)).drain()).toBe(1);
 expect((await db.select<any>(job))?.state).toBe('done');expect(readFileSync(trace,'utf8')).toBe('');
 expect(await db.select(new RecordId('audit','dual:'+r.taskId+':0000000002:paseo'))).toBeUndefined();
},30000);

run('coordinator dispatch → independent native pump → both public read projections; retries cannot resend',async()=>{
 const {r}=await seed(),actor={sub:subject,sessionId:r.sessionId,tokenExp:r.tokenExp,tenantId:tenant,scope,projects:[project],identity:'coordinator' as const};
 writeFileSync(trace,'');writeFileSync(view,JSON.stringify({Id:r.executorSessionId.slice(6),Archived:false,Status:'idle',PendingPermissions:[]}));
 const opened=await dualCall(db,actor,'coordination_create',{coordinatorId,project,title:'isolated fixture',message:'fixture request',requestKey:crypto.randomUUID(),participantSessions:[r.executorSessionId]});
 const taskId=String(opened.taskId),args={coordinatorId,taskId,expectedVersion:1,action:'dispatch',requestKey:crypto.randomUUID(),executorSessionId:r.executorSessionId,message:'fixture instruction not in the wake'};
 const pump=runnerFor(runner,paseoWakePorts(cli));
 // No dispatch tick at all: run the same independent one-second scheduler as mac-native.
 const scheduler=startOpsJobDrain({drain:()=>pump.drain()});
 try {
   const dispatch=await dualCall(db,actor,'coordination_dispatch',args);
   expect(dispatch).toMatchObject({version:2,state:'queued',wake:{status:'sent'}});
   const retry=await dualCall(db,actor,'coordination_dispatch',args);expect(retry.wake).toEqual(dispatch.wake);
   const detail=await dualCall(db,actor,'coordination_task',{coordinatorId,taskId});
   const progress=await dualCall(db,actor,'coordination_progress',{coordinatorId,project});
   const events=(detail.events as any[]).filter(x=>x.action==='executor_wake');
   expect(events).toHaveLength(1);expect(events[0]).toMatchObject({version:2,wake:{kind:'paseo',status:'sent'}});
   expect(Object.keys(events[0].wake).sort()).toEqual(['at','kind','status']);
   expect(detail.lastWake).toEqual(events[0].wake);
   expect((progress.tasks as any[]).find(t=>t.taskId===taskId)?.lastWake).toEqual(detail.lastWake);
   expect(JSON.stringify(events[0])).not.toContain(r.sessionId);
   expect(readFileSync(trace,'utf8').trim().split('\n')).toEqual(['inspect '+r.executorSessionId.slice(6),'send '+r.executorSessionId.slice(6),JSON.stringify({taskId,version:2,project,executorSessionId:r.executorSessionId})]);
 } finally {scheduler.stop();await pump.drain();}
},30000);
