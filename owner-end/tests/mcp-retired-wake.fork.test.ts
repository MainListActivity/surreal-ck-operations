// Actual company fork. Old queued rows are retired conditionally, without host effects.
import {afterAll,beforeAll,test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {Surreal,RecordId} from 'surrealdb';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {retireQueuedNativeWakes} from '../src/mcp-job-runners.ts';
import {OpsJobRunner} from '../../src/cloud/ops-jobs.ts';
import {MCP_EXECUTOR_WAKE_JOB,isMcpBoundJobCommand} from '../../src/mcp-bound-jobs.ts';
import {enqueueJob} from '../src/jobs.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',runtest=test.skipIf(!enabled);
let company:CompanyDatabase,db:Surreal,proc:ReturnType<typeof Bun.spawn>,dir:string;
const ns='retired_wake_fixture',password='fixture-root-password';
beforeAll(async()=>{
 if(!enabled)return;
 installNodeHost();dir=mkdtempSync(join(tmpdir(),'sck-retired-wake-fork-'));
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});
 const port=probe.port!;probe.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
 if(!ready)throw new Error('fixture fork unavailable');
 company=new CompanyDatabase({url:'ws://127.0.0.1:'+port+'/rpc',rootUser:'root',rootPassword:password,namespace:ns,database:'main'});
 await company.connect();await company.db.use({namespace:ns,database:'main'});await company.bootstrap();db=company.db;
},90000);
afterAll(async()=>{if(!enabled)return;await company?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});
const record=(key:string)=>new RecordId('ops_job',key);
async function create(key:string,command=MCP_EXECUTOR_WAKE_JOB,state='queued'){
 await db.query('CREATE ONLY $r CONTENT $value;', {r:record(key),value:{command,state,actor_kind:'agent',actor:'fixture-agent',input:'{}'}});
}
async function row(key:string){return await db.select<Record<string,unknown>>(record(key));}
const retired={state:'error',error:'forbidden: wake_channel_retired'};
runtest('bounded startup retirement touches only queued legacy wake rows; repeat is harmless',async()=>{
 await create('legacy-q');await create('legacy-run',MCP_EXECUTOR_WAKE_JOB,'running');
 await create('legacy-done',MCP_EXECUTOR_WAKE_JOB,'done');await create('other-q','host.exec');
 await retireQueuedNativeWakes(db);
 expect(await row('legacy-q')).toMatchObject(retired);
 expect(await row('legacy-run')).toMatchObject({state:'running'});
 expect(await row('legacy-done')).toMatchObject({state:'done'});
 expect(await row('other-q')).toMatchObject({state:'queued'});
 const first=(await row('legacy-q'))?.finished_at;
 await retireQueuedNativeWakes(db);expect((await row('legacy-q'))?.finished_at).toEqual(first);
 expect(isMcpBoundJobCommand(MCP_EXECUTOR_WAKE_JOB)).toBeFalse();
 await expect(enqueueJob(db,{command:MCP_EXECUTOR_WAKE_JOB,actor:'fixture-agent',actorKind:'agent',input:{}})).rejects.toThrow('wake_channel_retired');
 // Isolate next fixture; preserve audit rows by marking the unrelated job complete.
 await db.query("UPDATE ONLY $r SET state='done';",{r:record('other-q')});
});
runtest('new runner retires late legacy rows without mcpBound, ops, host or runner handler effect',async()=>{
 await create('legacy-late');
 let effects=0;
 const sideEffect=async()=>{effects++;throw Error('unexpected side effect');};
 const consumer=new OpsJobRunner({db,runner:'native:fixture',runnerOnlyCommands:new Set([MCP_EXECUTOR_WAKE_JOB]),opsCall:sideEffect,runnerOnly:sideEffect,hostExec:sideEffect,mcpBound:sideEffect});
 await consumer.drain();
 expect(await row('legacy-late')).toMatchObject(retired);
 expect(effects).toBe(0);
});
