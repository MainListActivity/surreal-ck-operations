import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir,homedir} from 'node:os';
import {RecordId,Surreal} from 'surrealdb';
import {affinityDispatch,affinityTransition,recommendAffinity} from '../src/dual-team-affinity.ts';
import type {DualSeat} from '../src/dual-seats.ts';
import {readCoordinationTeam} from '../src/dual-team.ts';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {coordinationRecord} from '../src/coordination.ts';
import {paseoRosterRef} from '../src/dual-roster.ts';
import {sha256Hex} from '../src/sha256.ts';

test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1')('real company fork affinity: projected history, active load, tenant/project/seat visibility',async()=>{
 const binary=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
 expect(Bun.spawnSync([binary,'version']).stdout.toString()).toContain('native-quota');
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('fixture')});const port=probe.port;probe.stop(true);
 const dir=mkdtempSync(join(tmpdir(),'stage2-affinity-')),password=crypto.randomUUID();
 const proc=Bun.spawn([binary,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 const db=new Surreal();
 try{
   let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
   expect(ready).toBe(true);await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password});await db.query('DEFINE NAMESPACE test;');await db.use({namespace:'test'});await db.query('DEFINE DATABASE fixture;');await db.use({namespace:'test',database:'fixture'});await db.query('DEFINE TABLE company_meta SCHEMALESS; DEFINE TABLE audit SCHEMALESS;');
   const seat={tenantId:'fixture',coordinatorId:'seat-a',coordinatorSub:'owner',scope:'product.iterate',projects:['alpha']} as DualSeat;
   const e=(sessionId:string,member=true)=>({sessionId,status:'ready',projects:['alpha'],member,pendingCount:null});
   const stamp='2026-01-01T00:00:00Z';
   const a=affinityTransition(affinityTransition(affinityTransition(affinityDispatch({message:'oauth login',modules:['src/oauth'],taskType:'fix'}),'claim',stamp),'report',stamp),'accept',stamp);
   const row={kind:'dual_task',tenantId:'fixture',coordinatorId:'seat-a',coordinatorSub:'owner',scope:'product.iterate',project:'alpha',state:'done',lastExecutorSessionId:'cloud:yes',updatedAt:stamp,affinity:a};
   const put=(id:string,extra:Record<string,unknown>)=>db.query('CREATE ONLY $id CONTENT $row;', {id:new RecordId('company_meta','dual:task:'+id),row:{...row,...extra}});
   await put('ok',{instruction:'private canary should never appear'});
   // An owner-cancelled, unclaimed targeted smoke task is not demonstrated executor experience.
   await put('cancelled',{resolution:'cancelled',executorSessionId:'cloud:clean',lastExecutorSessionId:null,affinity:affinityDispatch({message:'oauth login',modules:['src/oauth'],taskType:'fix'})});
   const [unworked]=await recommendAffinity(db,seat,[e('cloud:clean')],{project:'alpha',message:'oauth login',modules:['src/oauth'],taskType:'fix'});
   expect(unworked?.scoreBreakdown).toMatchObject({specialty:0,moduleOverlap:0,textSimilarity:0});
   await put('other-project',{project:'beta'});
   await put('other-tenant',{tenantId:'private'});
   await put('other-coordinator',{coordinatorSub:'other'});
   await put('other-active',{state:'claimed',coordinatorId:'seat-b',executorSessionId:'cloud:yes',lease:{executorSessionId:'cloud:yes',expiresAt:4102444800}});
   await put('active',{state:'claimed',executorSessionId:'cloud:yes',lease:{executorSessionId:'cloud:yes',expiresAt:4102444800}});
   const ranked=await recommendAffinity(db,seat,[e('cloud:yes'),e('cloud:no',false)],{project:'alpha',message:'oauth login',modules:['src/oauth'],taskType:'fix'});
   expect(ranked).toHaveLength(1);expect(ranked[0]!.metrics).toMatchObject({completed:1,firstPassRate:1,activeTasks:1});
   expect(ranked[0]!.scoreBreakdown).toMatchObject({moduleOverlap:1,textSimilarity:1,specialty:1});
   expect(JSON.stringify(ranked)).not.toContain('canary');expect(JSON.stringify(ranked)).not.toContain('messageFeatures');
   await expect(recommendAffinity(db,seat,[e('cloud:yes')],{project:'beta'})).rejects.toMatchObject({code:'forbidden'});
   const nativeId='paseo:'+crypto.randomUUID(),unboundId='paseo:'+crypto.randomUUID();
   await db.query('CREATE ONLY $r CONTENT {principals:[$p]}; CREATE ONLY $g CONTENT {subject:"fixture-exec",enabled:true,projects:["alpha"]};',{
     r:MCP_PRINCIPALS_RECORD,g:coordinationRecord('grant','fixture-exec'),p:{sub:'fixture-exec',enabled:true,label:'fixture',providers:['cloud-agent'],cloudAgent:{identityKey:'fixture-exec',identity:'executor',scope:'product.iterate',tenantId:'fixture'}}});
   for(const [sid,sub] of [[nativeId,'fixture-exec'],[unboundId,undefined]] as const){
     await db.query('CREATE ONLY $r CONTENT $row; CREATE ONLY $m CONTENT $member;',{
       r:paseoRosterRef('fixture',sid),m:new RecordId('company_meta','dual:team:'+sha256Hex(JSON.stringify(['fixture',sid]))),
       row:{kind:'dual_paseo_roster',sessionId:sid,executorSub:sub,tenantId:'fixture',runnerId:'fixture-native',projects:['alpha','beta'],scopes:['product.iterate'],enabled:true,archived:false,confirmedActive:true,registrationRevision:1,observedAt:new Date().toISOString(),status:'ready',online:true,pendingCount:0},
       member:{kind:'dual_team_member',tenantId:'fixture',coordinatorSub:'owner',coordinatorId:'seat-a',sessionId:sid,executorSub:sub,runnerId:'fixture-native'}});
   }
   const liveSeat={...seat,state:'active',projects:['alpha','beta']} as DualSeat;
   const discovery=await readCoordinationTeam(db,liveSeat,'discover');
   expect(discovery.sessions.find(x=>x.sessionId===nativeId)).toMatchObject({dispatchable:true,projects:['alpha']});
   expect(discovery.sessions.find(x=>x.sessionId===unboundId)).toMatchObject({dispatchable:false});
   const rec=await readCoordinationTeam(db,liveSeat,'recommend',{project:'alpha'});
   expect(rec.sessions.map(x=>x.sessionId)).toEqual([nativeId]);
   await db.query('UPDATE ONLY $g SET enabled=false;',{g:coordinationRecord('grant','fixture-exec')});
   expect((await readCoordinationTeam(db,liveSeat,'discover')).sessions.some(x=>x.sessionId===nativeId)).toBe(false);

 }finally{await db.close().catch(()=>{});proc.kill();await proc.exited;rmSync(dir,{recursive:true,force:true});}
},30000);
