import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {coordinationRecord} from '../src/coordination.ts';
import {dualSeatRecord} from '../src/dual-seats.ts';
import {paseoRosterRef} from '../src/dual-roster.ts';
import {sha256Hex} from '../src/sha256.ts';
import {OpsJobRunner} from '../src/cloud/ops-jobs.ts';
import {queuePaseoWake,executePaseoWake,type PaseoWakeInput,type PaseoWakePorts} from '../src/dual-paseo-wake.ts';
import {paseoWakePorts} from '../src/runner/paseo-wake.ts';
const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
let db:Surreal,dir='',proc:ReturnType<typeof Bun.spawn>,cli='',trace='',view='';
const tenant='fixture-wake-tenant',subject='fixture-coordinator',executorSub='fixture-executor',coordinatorId='seat-fixture',runner='native-fixture',scope='product.iterate' as const,project='alpha';
const meta=(s:string)=>new RecordId('company_meta',s);
beforeAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 const bin=process.env.SCK_TEST_SURREAL_BIN;if(!bin||!Bun.spawnSync([bin,'version']).stdout.toString().includes('native-quota'))throw Error('company fork required');
 dir=mkdtempSync(join(tmpdir(),'stage2-paseo-wake-'));const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=probe.port;probe.stop(true);
 proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass','fixture-only','--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 for(let i=0;i<200;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok)break;}catch{}await Bun.sleep(35);}
 db=new Surreal();await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password:'fixture-only'});await db.use({namespace:'synthetic_wake',database:'company'});
 await db.query('DEFINE TABLE company_meta SCHEMALESS;'+readFileSync(join(import.meta.dir,'../schema/058-owner-end.surql'),'utf8'));
 await db.query('UPSERT ONLY $row SET principals=$p;',{row:MCP_PRINCIPALS_RECORD,p:[
  {sub:subject,enabled:true,label:subject,providers:['company-coordinator'],cloudAgent:{identityKey:subject,tenantId:tenant,scope,identity:'coordinator'}},
  {sub:executorSub,enabled:true,label:executorSub,providers:['cloud-agent'],cloudAgent:{identityKey:executorSub,tenantId:tenant,scope,identity:'executor'}}]});
 for(const s of [subject,executorSub])await db.query('UPSERT ONLY $row CONTENT $value;',{row:coordinationRecord('grant',s),value:{subject:s,enabled:true,projects:[project],roles:['engineering']}});
 await db.query('UPSERT ONLY $row CONTENT $value;',{row:dualSeatRecord(tenant,subject,coordinatorId),value:{kind:'dual_seat',tenantId:tenant,coordinatorSub:subject,coordinatorId,state:'active',scope,projects:[project]}});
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
 await db.query('CREATE ONLY $row CONTENT $value;',{row:roster,value:{kind:'dual_paseo_roster',tenantId:tenant,sessionId:r.executorSessionId,executorSub,runnerId:runner,enabled:true,registrationRevision:1,confirmedActive:true,archived:false,projects:[project],scopes:[scope]}});
 await db.query('CREATE ONLY $row CONTENT $value;',{row:meta('dual:team:'+sha256Hex(JSON.stringify([tenant,r.executorSessionId]))),value:{kind:'dual_team_member',tenantId:tenant,sessionId:r.executorSessionId,coordinatorSub:subject,coordinatorId,executorSub,runnerId:runner}});
 await db.query('CREATE ONLY $row CONTENT $value;',{row:task,value:{kind:'dual_task',taskId:r.taskId,tenantId:tenant,scope,project,version:r.version,state:'queued',coordinatorSub:subject,coordinatorId,target:executorSub,executorSessionId:r.executorSessionId,instruction:'sensitive fixture body must not be transmitted'}});
 return {r,roster,task};
}
const runnerFor=(id:string,ports:PaseoWakePorts)=>new OpsJobRunner({db,runner:id,runnerOnlyCommands:new Set(),opsCall:async()=>{throw Error('unexpected');},runnerOnly:async()=>{throw Error('unexpected');},hostExec:async()=>{throw Error('unexpected');},paseoWake:(input,jobId)=>executePaseoWake(db,id,input,jobId,ports)});
async function exercise(status:string,pending:number,archived=false,revoke=false){
 const {r,roster,task}=await seed();writeFileSync(trace,'');writeFileSync(view,JSON.stringify({Id:r.executorSessionId.slice(6),Archived:archived,ArchivedAt:null,Status:status,PendingPermissions:Array.from({length:pending},()=>({private:'must-not-escape'}))}));
 const ports=paseoWakePorts(cli);const real=ports.inspect;
 if(revoke)ports.inspect=async id=>{const obs=await real(id);await db.query('UPDATE ONLY $row SET enabled=false;',{row:roster});return obs;};
 const queued=await queuePaseoWake(db,r,0);expect(queued.status).toBe('pending');expect(queued.jobId).toBeDefined();
 await runnerFor('wrong-runner',ports).drain();expect(readFileSync(trace,'utf8')).toBe('');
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
});
run('busy/permission/archived/opt-in withdrawn after inspect: no send, task remains queued',async()=>{
 for(const [status,pending,archived,revoke,expected] of [
  ['running',0,false,false,'busy'],['idle',1,false,false,'needs_attention'],['idle',0,true,false,'archived'],['idle',0,false,true,'forbidden']
 ] as const){
  const x=await exercise(status,pending,archived,revoke);expect(JSON.parse(x.record.result).status).toBe(expected);
  expect(x.trace).toBe('inspect '+x.r.executorSessionId.slice(6)+'\n');
 }
});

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
});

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
});
