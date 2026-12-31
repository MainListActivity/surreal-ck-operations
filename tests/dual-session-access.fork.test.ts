/** Real isolated company fork only. No daemon, actual users, real credentials or network side effects. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {RecordId,Surreal} from 'surrealdb';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {ownerSessionRoster,registeredPaseoSessions,observePaseoSession,teamMemberRef} from '../src/dual-roster.ts';
import {executorSession,seatSession,seatParticipantSessions,sessionChecksSql,sessionCheckVars,type SessionTask} from '../src/dual-session-access.ts';
import type {DualActor} from '../src/dual-queue.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
const tenant='fixture-access-a',otherTenant='fixture-access-b',runner='synthetic-runner',coord='fixture-coordinator',executor='fixture-executor';
const scope='product.iterate' as const,owner={kind:'owner',sub:'fixture-owner',tenantId:tenant};
const task:SessionTask={tenantId:tenant,coordinatorSub:coord,coordinatorId:'fixture-seat',project:'alpha',scope};
const a:DualActor={sub:executor,sessionId:'fixture-oauth-session',tenantId:tenant,identity:'executor',projects:['alpha'],scope};
const p=(sub:string,identity:'executor'|'coordinator',t=tenant,extra:Object= {})=>({sub,enabled:true,providers:[],label:'合成',cloudAgent:{identityKey:sub,tenantId:t,scope,identity,...extra}});
const grant=(sub:string)=>new RecordId('company_meta','coordination:grant:'+sub);
const fence=(sub:string)=>new RecordId('company_meta','mcp_agent_revoke:sub:'+sub);
const opt=()=>({sessionId:'paseo:'+crypto.randomUUID(),runnerId:runner,projects:['alpha'],scopes:[scope],enabled:true,executorSub:executor});
const cmd=(name:string,args:Record<string,unknown>)=>ownerSessionRoster(db,'mcp.session_roster.'+name,args,owner,async()=>[]);
let db:Surreal,dir:string,proc:ReturnType<typeof Bun.spawn>;
beforeAll(async()=>{
  if(!enabled)return;
  const bin=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
  if(!Bun.spawnSync([bin,'version']).stdout.toString().includes('native-quota'))throw Error('仅支持公司 fork');
  dir=mkdtempSync(join(tmpdir(),'dual-session-access-fork-'));
  const sock=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=sock.port!;sock.stop(true);
  const pass='isolated-session-access-fork-only';
  proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',pass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let n=0;n<250;n++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
  if(!ready)throw Error('隔离 fork 未就绪');
  db=new Surreal();await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password:pass});await db.use({namespace:'isolated_access',database:'company'});
  await db.query(`DEFINE TABLE company_meta SCHEMALESS PERMISSIONS NONE; DEFINE TABLE audit SCHEMALESS PERMISSIONS NONE;
    DEFINE TABLE employee SCHEMALESS PERMISSIONS NONE; DEFINE TABLE task SCHEMALESS PERMISSIONS NONE;
    DEFINE TABLE project SCHEMALESS PERMISSIONS NONE; CREATE ONLY project:alpha; CREATE ONLY project:beta;`);
  const ps=[p(executor,'executor',tenant,{coordinatorSub:coord,lanes:['green']}),p('fixture-outsider','executor'),p(coord,'coordinator'),p('fixture-other','executor',otherTenant),p('fixture-bad','executor',tenant,{identityKey:'fixture-bad'})];
  await db.query('CREATE ONLY $r SET principals=$ps;',{r:MCP_PRINCIPALS_RECORD,ps});
  for(const e of ps)await db.query('CREATE ONLY $r SET subject=$sub,enabled=true,projects=["alpha"];',{r:grant(e.sub),sub:e.sub});
},60_000);
afterAll(async()=>{if(!enabled)return;await db?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});
const register=async(args=opt())=>{
 await cmd('register',args);
 const reg=(await registeredPaseoSessions(db,runner)).find(x=>x.sessionId===args.sessionId)!;
 await observePaseoSession(db,runner,reg,{online:true,status:'ready',archived:false});
 return args.sessionId;
};
const member=async(sid:string,sub?:string,at=task)=>{
 await db.query('CREATE ONLY $m CONTENT $content;',{m:teamMemberRef(at.tenantId,sid),content:{kind:'dual_team_member',tenantId:at.tenantId,
   sessionId:sid,coordinatorSub:at.coordinatorSub,coordinatorId:at.coordinatorId,executorSub:sub,...(sid.startsWith('paseo:')?{runnerId:runner}:{})}});
};
run('老板绑定只接受活跃同租户 executor，范围不得超过现有 grant；未绑定仅观察',async()=>{
 for(const args of [{executorSub:coord},{executorSub:'fixture-other'},{executorSub:'absent-fixture'},{projects:['alpha','beta']},{scopes:['product.ops']}])
  await expect(cmd('register',{...opt(),...args})).rejects.toMatchObject({code:'forbidden'});
 await db.query('UPDATE ONLY $g SET enabled=false;',{g:grant(executor)});
 await expect(cmd('register',opt())).rejects.toMatchObject({code:'forbidden'});
 await db.query('UPDATE ONLY $g SET enabled=true;',{g:grant(executor)});
 const legacy={...opt(),executorSub:undefined} as unknown as ReturnType<typeof opt>;
 const sid=await register(legacy);
 expect((await cmd('list',{}) as any).sessions.find((x:any)=>x.sessionId===sid)).toBeTruthy();
 await expect(executorSession(db,a,sid)).rejects.toMatchObject({code:'forbidden'});
 await member(sid);
 await expect(seatSession(db,task,sid)).rejects.toMatchObject({code:'forbidden'});
 await db.delete(teamMemberRef(tenant,sid));await cmd('register',{sessionId:sid,enabled:false});
});
run('两个同账号逻辑会话，默认云身份不等于 OAuth sid，显式跨账号、项目、租户、团外全部拒绝',async()=>{
 const sid1=await register(),sid2=await register(),cloud='cloud:'+executor; await member(sid1,executor);await member(sid2,executor);await member(cloud,executor);
 expect(await executorSession(db,a)).toBe(cloud); expect(await executorSession(db,{...a,sessionId:'new-oauth-fix'})).toBe(cloud);
 for(const sid of [sid1,sid2,cloud]){
   expect(await executorSession(db,a,sid)).toBe(sid);
   expect(await seatSession(db,task,sid)).toMatchObject({sub:executor,sessionId:sid});
 }
 await expect(executorSession(db,a,'cloud:fixture-outsider')).rejects.toMatchObject({code:'forbidden'});
 await expect(executorSession(db,{...a,sub:'fixture-outsider'},sid1)).rejects.toMatchObject({code:'forbidden'});
 await expect(seatSession(db,{...task,coordinatorId:'another-seat'},sid1)).rejects.toMatchObject({code:'forbidden'});
 await expect(seatSession(db,{...task,tenantId:otherTenant},sid1)).rejects.toMatchObject({code:'forbidden'});
 await expect(seatSession(db,{...task,project:'beta'},sid1)).rejects.toMatchObject({code:'forbidden'});
 await expect(seatSession(db,{...task,lane:'not-green'},sid1)).rejects.toMatchObject({code:'forbidden'});
 await expect(seatSession(db,{...task,coordinatorSub:'other-coord'},sid1)).rejects.toMatchObject({code:'forbidden'});
 expect(await seatParticipantSessions(db,task)).toEqual([cloud,sid1,sid2].sort()); expect(await seatParticipantSessions(db,task,[sid2])).toEqual([sid2]);
 await expect(seatParticipantSessions(db,task,[sid2,sid2])).rejects.toMatchObject({code:'invalid'});
 await expect(seatParticipantSessions(db,task,['cloud:fixture-outsider'])).rejects.toMatchObject({code:'forbidden'});
 const targets=await Promise.all([sid1,sid2,cloud].map(x=>seatSession(db,task,x)));
 const vars=sessionCheckVars(task,targets);
 const guard=async()=>await db.query('BEGIN; '+sessionChecksSql+' RETURN true; COMMIT;',vars);
 expect((await guard()).includes(true)).toBe(true);// Cached checks cannot survive roster opt-out, archive, grant revocation or member changes.
 await db.query('CREATE ONLY $r SET state="pending",subject=$sub;',{r:fence(executor),sub:executor});
 await expect(guard()).rejects.toThrow('dual forbidden');await db.delete(fence(executor));
 await db.query('UPDATE ONLY $m SET coordinatorId="other-seat";',{m:teamMemberRef(tenant,sid1)});
 await expect(guard()).rejects.toThrow('dual forbidden');
 await db.query('UPDATE ONLY $m SET coordinatorId=$seat;',{m:teamMemberRef(tenant,sid1),seat:task.coordinatorId});
 await cmd('register',{sessionId:sid1,enabled:false});
 await expect(guard()).rejects.toThrow('dual forbidden');await expect(executorSession(db,a,sid1)).rejects.toMatchObject({code:'forbidden'});
 const reg=(await registeredPaseoSessions(db,runner)).find(x=>x.sessionId===sid2)!;
 await observePaseoSession(db,runner,reg,{archived:true,online:false,status:'offline'});
 await expect(seatSession(db,task,sid2)).rejects.toMatchObject({code:'forbidden'});
 expect(await seatParticipantSessions(db,task)).toEqual([cloud]);
 for(const sid of [sid1,sid2,cloud])await db.delete(teamMemberRef(tenant,sid));await cmd('register',{sessionId:sid2,enabled:false});
},30000);
