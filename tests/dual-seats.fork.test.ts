/** Dedicated ephemeral company-fork DB. No production credentials, scopes, tasks or sessions involved. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {RecordId,Surreal} from 'surrealdb';
import {coordinationRecord} from '../src/coordination.ts';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {coordinationSeat,coordinationTeam,dualCoordinatorId,dualSeatRecord,ownerDualSeat,ownerResolveTaskSeat,resolveDualSeat,type SeatPrincipal} from '../src/dual-seats.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
const tenant='seat-company-fixture',owner={actor:'fixture-owner',tenantId:tenant};
const a:SeatPrincipal={identity:'coordinator',sub:'seat-fixture-a',tenantId:tenant,projects:['alpha','beta'],sessionId:'fixture-session-a',scope:'company.self_upgrade',seatScopes:['company.self_upgrade','product.iterate']};
const b:SeatPrincipal={...a,sub:'seat-fixture-b',sessionId:'fixture-session-b'};
const e:SeatPrincipal={...a,sub:'seat-fixture-executor',identity:'executor',sessionId:'fixture-session-e'};
const otherTenant:SeatPrincipal={...a,sub:'seat-fixture-other',sessionId:'fixture-session-other',tenantId:'another-company-fixture'};
let db:Surreal,db2:Surreal,dir:string,proc:ReturnType<typeof Bun.spawn>;
const reqKey=()=>crypto.randomUUID(),task=(id:string)=>new RecordId('company_meta','dual:task:'+id);
const grant=(who:SeatPrincipal)=>coordinationRecord('grant',who.sub);
const call=(p:SeatPrincipal,args:Record<string,unknown>,conn=db)=>coordinationSeat(conn,p,args) as Promise<any>;
const opt=(id:string,extra:Record<string,unknown>={})=>({action:'open',coordinatorId:id,scope:'company.self_upgrade',projects:['alpha'],requestKey:reqKey(),...extra});
const start=(id:string,p=a,extra:Record<string,unknown>={})=>call(p,opt(id,extra));

test('通用安全不透明 ID 非 UUID 专用，保留非法控制字符及路径校验',()=>{
  for(const valid of ['thread_abc123','session_xyz','codex:019a1f','01JRG7T450RZKM1BA00000001A',crypto.randomUUID(),'rollout-2025-01-01.id','a'.repeat(128)])
    expect(dualCoordinatorId(valid)).toBe(valid);
  for(const bad of ['','x','/id','a/../x','has space','a\n','\u0000a','.prefixed','_prefixed','a'.repeat(129),'x💥',false])
    expect(()=>dualCoordinatorId(bad)).toThrow();
});
beforeAll(async()=>{
  if(!enabled)return;
  const binary=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
  const check=Bun.spawnSync([binary,'version']);if(!check.stdout.toString().includes('native-quota'))throw Error('必须使用公司 SurrealDB fork');
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('fixture')});
  const port=probe.port!;probe.stop(true);
  dir=mkdtempSync(join(tmpdir(),'sck-seat-3a-'));const password=crypto.randomUUID();
  proc=Bun.spawn([binary,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
  if(!ready)throw Error('公司 fork 未就绪');
  const conn=async()=>{const c=new Surreal();await c.connect('ws://127.0.0.1:'+port+'/rpc');await c.signin({username:'root',password});return c;};
  db=await conn();db2=await conn();await db.query('DEFINE NAMESPACE seat3a;');await db.use({namespace:'seat3a'});
  await db.query('DEFINE DATABASE fixture;');await db.use({namespace:'seat3a',database:'fixture'});await db2.use({namespace:'seat3a',database:'fixture'});
  await db.query('DEFINE TABLE company_meta SCHEMALESS; DEFINE TABLE audit SCHEMALESS; DEFINE TABLE project SCHEMALESS; DEFINE TABLE task SCHEMALESS; DEFINE TABLE employee SCHEMALESS;');
  const principals=[a,b,e,otherTenant].map(p=>({sub:p.sub,enabled:true,label:p.sub,providers:['company-coordinator'],
    cloudAgent:{identityKey:p.sub,identity:p.identity,scope:p.scope,defaultScope:p.scope,allowedScopes:p.seatScopes,tenantId:p.tenantId}}));
  await db.query('CREATE ONLY $r SET principals=$principals;',{r:MCP_PRINCIPALS_RECORD,principals});
  for(const p of [a,b,e,otherTenant])await db.query('CREATE ONLY $r SET subject=$sub,enabled=true,projects=$projects;',{r:grant(p),sub:p.sub,projects:p.projects});
},60000);
afterAll(async()=>{
  if(!enabled)return;
  await db2?.close().catch(()=>undefined);await db?.close().catch(()=>undefined);proc?.kill();await proc?.exited;
  if(dir)rmSync(dir,{recursive:true,force:true});
});

run('实名开席+同 key/不同 key 幂等、服务端分配、无租期、default 专供历史',async()=>{
  const id='thread_abc123',args=opt(id,{clientKind:'codex',label:'压缩后继续'});
  const [first,repeat]=await Promise.all([call(a,args),call(a,args,db2)]);
  expect(first).toEqual(repeat);expect(first.seat.state).toBe('active');expect(first.seat.revision).toBe(1);
  expect(first.seat).not.toHaveProperty('expiresAt');expect(first.playbookMarkdown.length).toBeGreaterThan(60);expect(first.playbookHash).toMatch(/^[a-f0-9]{16}$/);
  expect(await call(a,{...args,requestKey:reqKey()})).toEqual(first);
  await expect(call(a,{...args,projects:['beta']})).rejects.toMatchObject({code:'conflict'});
  await expect(call(a,{...args,requestKey:reqKey(),label:'冲突'})).rejects.toMatchObject({code:'conflict'});
  expect((await call(a,{action:'get',coordinatorId:id})).seat.coordinatorId).toBe(id);
  const noId=opt('unused') as Record<string,unknown>;delete noId.coordinatorId;
  const [generated,twin]=await Promise.all([call(a,noId),call(a,noId,db2)]);expect(twin).toEqual(generated);expect(generated.coordinatorId).toMatch(/^seat-[a-f0-9]+$/);expect((await call(a,noId)).coordinatorId).toBe(generated.coordinatorId);
  await expect(start('default')).rejects.toMatchObject({code:'invalid'});
  expect((await call(a,{action:'get',coordinatorId:'default'})).seat.revision).toBe(0);
  expect(await db.select(dualSeatRecord(tenant,a.sub,'default'))).toBeUndefined();
});
run('两个场景、token/alias 场景上限、跨 sub 与租户同字符串不混用、拒发行者/敏感标签',async()=>{
  const id='session_xyz';const x=await start(id,a,{scope:'product.iterate',projects:['beta'],clientKind:'claude_code'});
  expect(x.seat.scope).toBe('product.iterate');
  await expect(call(b,{action:'get',coordinatorId:id})).rejects.toMatchObject({code:'forbidden'});
  const same=await start(id,b);expect(same.seat.coordinatorSub).toBe(b.sub);expect(same.seat.projects).toEqual(['alpha']);
  await start(id,otherTenant);await expect(call({...a,tenantId:'another-company-fixture'},{action:'get',coordinatorId:id})).rejects.toMatchObject({code:'forbidden'});
  for(const rogue of [{...a,seatScopes:undefined},{...a,seatScopes:['company.self_upgrade'] as const},{...a,projects:['alpha']},e]){
    await expect(call(rogue,{action:'get',coordinatorId:id})).rejects.toMatchObject({code:'forbidden'});
    await expect(call(rogue,opt('bad_open',{scope:'product.iterate',projects:['beta']}))).rejects.toMatchObject({code:'forbidden'});
  }
  await expect(start('scope_no',a,{scope:'product.ops'})).rejects.toMatchObject({code:'forbidden'});
  await expect(start('spoofed',a,{coordinatorSub:b.sub})).rejects.toMatchObject({code:'invalid'});
  await expect(start('redaction',a,{label:'https://invalid.fixture/%61pi/agent-login'})).rejects.toMatchObject({code:'invalid'});
});
run('实库 rebind 原子交接未结任务及不可篡改审计，已结保留、执行者租约保留、幂等和冲突',async()=>{
  const old='conv_from',to='codex:019abcd';await start(old,a,{clientKind:'other'});
  const lease={id:reqKey(),sid:e.sessionId,sub:e.sub,expiresAt:Math.floor(Date.now()/1000)+1000};
  const ids=[reqKey(),reqKey(),reqKey()];const row={kind:'dual_task',tenantId:tenant,scope:a.scope,coordinatorId:old,coordinatorSub:a.sub,project:'alpha',clientKind:'other',version:3};
  for(const [i,state] of ['claimed','awaiting_reply','done'].entries())await db.query('CREATE ONLY $r CONTENT $t;',{r:task(ids[i]!),t:{...row,taskId:ids[i],state,...(i===0?{lease,instruction:'合成任务'}:{})}});
  const listing=await call(a,{action:'list',limit:100});expect(listing.seats.find((x:any)=>x.coordinatorId===old).openTaskCount).toBe(2);
  await expect(call(a,{action:'close',coordinatorId:old,requestKey:reqKey()})).rejects.toMatchObject({code:'conflict'});
  await expect(call(a,{action:'rebind',fromCoordinatorId:old,coordinatorId:'thread_abc123',requestKey:reqKey()})).rejects.toMatchObject({code:'conflict'});
  await expect(call(a,{action:'rebind',fromCoordinatorId:old,coordinatorId:to,requestKey:reqKey(),expectedRevision:2})).rejects.toMatchObject({code:'conflict'});
  const reb={action:'rebind',fromCoordinatorId:old,coordinatorId:to,requestKey:reqKey(),expectedRevision:1,clientKind:'codex'};
  const [one,two]=await Promise.all([call(a,reb),call(a,reb,db2)]);expect(one).toEqual(two);expect(one.movedTasks).toBe(2);
  for(const [i,id] of ids.entries()){const t=(await db.select<any>(task(id)))!;expect(t.coordinatorId).toBe(i===2?old:to);expect(t.version).toBe(i===2?3:4);expect(t.clientKind).toBe(i===2?'other':'codex');if(i===0){expect(t.lease).toEqual(lease);expect(t.instruction).toBe('合成任务');}}
  expect((await call(a,{action:'get',coordinatorId:old})).seat.state).toBe('closed');
  expect((await call(a,{action:'get',coordinatorId:to})).seat.clientKind).toBe('codex');
  await expect(resolveDualSeat(db,a,{coordinatorId:old})).rejects.toMatchObject({code:'forbidden'});
  await expect(start(old)).rejects.toMatchObject({code:'conflict'});
  await expect(call(b,{...reb,coordinatorId:'stolen-id'})).rejects.toMatchObject({code:'forbidden'});
  const [audit]=await db.query<[any[]]>("SELECT action,fromCoordinatorId,coordinatorId FROM audit WHERE action='seat_rebind' OR (kind='dual_seat_event' AND action='rebind');");
  expect(audit.filter(x=>x.action==='seat_rebind')).toHaveLength(2);expect(audit.filter(x=>x.action==='rebind')).toHaveLength(1);
  // A second cross-client handoff without declared kind does not fabricate a Codex provenance.
  const unknown=await call(a,{action:'rebind',fromCoordinatorId:to,coordinatorId:'new_opaque_window',requestKey:reqKey()});
  expect(unknown.movedTasks).toBe(2);
  expect((await call(a,{action:'get',coordinatorId:unknown.coordinatorId})).seat.clientKind).toBeUndefined();
  for(const [i,id] of ids.entries()){
    const taskRow=(await db.select<any>(task(id)))!;
    expect(taskRow.clientKind).toBe(i===2?'other':undefined);
    if(i===0)expect(taskRow.lease).toEqual(lease);
  }
});
run('分页游标绑定筛选条件与身份、老板范围仅本租户、不泄露缩权席位、close 不可复活',async()=>{
  const first=await call(a,{action:'list',limit:1});expect(first.seats).toHaveLength(1);expect(first.nextCursor).toBeTruthy();
  const second=await call(a,{action:'list',limit:1,cursor:first.nextCursor});expect(second.seats[0].coordinatorId).not.toBe(first.seats[0].coordinatorId);
  await expect(call(b,{action:'list',cursor:first.nextCursor})).rejects.toMatchObject({code:'invalid'});
  await expect(call(a,{action:'list',cursor:first.nextCursor,includeClosed:true})).rejects.toMatchObject({code:'invalid'});
  expect((await call(a,{action:'list',limit:100})).seats.every((x:any)=>x.coordinatorSub===a.sub&&x.tenantId===tenant&&x.state==='active')).toBe(true);
  const ownerList=await ownerDualSeat(db,owner,{action:'list',includeClosed:true,limit:100}) as any;
  expect(ownerList.seats.some((x:any)=>x.coordinatorSub===b.sub)).toBe(true);expect(ownerList.seats.some((x:any)=>x.tenantId!==tenant)).toBe(false);
  await expect(ownerDualSeat(db,owner,{action:'close',coordinatorSub:otherTenant.sub,coordinatorId:'session_xyz',requestKey:reqKey()})).rejects.toMatchObject({code:'forbidden'});
  const own=await ownerResolveTaskSeat(db,owner,{coordinatorSub:b.sub,project:'beta',scope:'product.iterate',requestKey:'owner-seed'});
  expect(own.coordinatorId).toStartWith('owner-inbox-');expect(own.projects).toEqual(['beta']);
  const close={action:'close',coordinatorId:own.coordinatorId,coordinatorSub:b.sub,requestKey:reqKey(),expectedRevision:1};
  expect(await ownerDualSeat(db,owner,close)).toMatchObject({state:'closed',revision:2});expect(await ownerDualSeat(db,owner,close)).toMatchObject({revision:2});
  await expect(resolveDualSeat(db,b,{coordinatorId:own.coordinatorId})).rejects.toMatchObject({code:'forbidden'});
  const removed=await start('broad-seat',a,{projects:['alpha','beta']});expect(removed.seat.projects).toHaveLength(2);
  await db.query("UPDATE ONLY $r SET projects=['alpha'];",{r:grant(a)});
  try{
    await expect(call(a,{action:'get',coordinatorId:'broad-seat'})).rejects.toMatchObject({code:'forbidden'});
    const page=await call(a,{action:'list',includeClosed:true,limit:100});expect(page.seats.some((s:any)=>s.projects.includes('beta'))).toBe(false);
  }finally{await db.query('UPDATE ONLY $r SET projects=$projects;',{r:grant(a),projects:a.projects});}
  const sf=new RecordId('company_meta','mcp_agent_revoke:session:'+a.sessionId);
  await db.query("CREATE ONLY $r SET state='revoked';",{r:sf});
  try{await expect(call(a,{action:'list'})).rejects.toMatchObject({code:'forbidden'});}finally{await db.delete(sf);}
});

run('会话撤销仅封禁该 OAuth session，不销毁席位；并发旧会话操作拒绝、新会话恢复同一席',async()=>{
  const id='session_recovery_fixture',sourceArgs=opt(id,{clientKind:'codex'}),first=await call(a,sourceArgs);
  const replacement:SeatPrincipal={...a,sessionId:'fixture-session-a-replacement'};
  const sf=new RecordId('company_meta','mcp_agent_revoke:session:'+a.sessionId);
  // Same database fence as the production durable revocation protocol, synthetic only:
  // session tombstone plus grant-write barrier, then parallel calls through independent DB connections.
  await db2.query(`BEGIN;
    CREATE ONLY $r SET subject=$sub,target=$sid,kind='session',state='pending';
    UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1;COMMIT;`,{r:sf,sub:a.sub,sid:a.sessionId,grant:grant(a)});
  try{
    const [blocked,recovered,blockedWrite]=await Promise.allSettled([
      call(a,{action:'get',coordinatorId:id}),call(replacement,sourceArgs,db2),
      call(a,{action:'close',coordinatorId:id,requestKey:reqKey()})]);
    expect(blocked.status).toBe('rejected');expect((blocked as PromiseRejectedResult).reason.code).toBe('forbidden');
    expect(blockedWrite.status).toBe('rejected');expect((blockedWrite as PromiseRejectedResult).reason.code).toBe('forbidden');
    expect(recovered.status).toBe('fulfilled');expect((recovered as PromiseFulfilledResult<any>).value).toEqual(first);
    await db2.query("UPDATE ONLY $r SET state='revoked';",{r:sf});
    await expect(call(a,{action:'get',coordinatorId:id})).rejects.toMatchObject({code:'forbidden'});
    const kept=await resolveDualSeat(db2,replacement,{coordinatorId:id});
    expect(kept.state).toBe('active');expect(kept.revision).toBe(1);expect(kept.createdAt).toBe(first.seat.createdAt);
  }finally{await db2.delete(sf);}
});

run('团队真实 fork：跨席争用、active lease、rebind + close、权限与原子回执',async()=>{
 const exec={...e,sub:'stage1-free-fixture-exec',sessionId:'stage1-synthetic-oauth'};
 const ent={sub:exec.sub,enabled:true,label:'合成团队执行者',providers:['company-coordinator'],cloudAgent:{
   identityKey:exec.sub,identity:'executor',scope:exec.scope,defaultScope:exec.scope,allowedScopes:exec.seatScopes,tenantId:tenant}};
 await db.query('UPDATE ONLY $r SET principals=array::append(principals,$e);',{r:MCP_PRINCIPALS_RECORD,e:ent});
 await db.query('CREATE ONLY $r SET subject=$sub,enabled=true,projects=$projects;',{r:grant(exec),sub:exec.sub,projects:exec.projects});
 const one='stage1_team_one',two='stage1_team_two',three='stage1_team_three',sid='cloud:'+exec.sub;
 await start(one,a);await start(two,b);
 const use=(id:string,actor:SeatPrincipal,action:string,s?:string,c=db)=>coordinationTeam(c,actor,
   {coordinatorId:id,action,...(s?{sessionId:s}:{})}) as Promise<any>;
 expect((await use(one,a,'discover')).sessions.map((r:any)=>r.sessionId)).toContain(sid);
 await expect(use(one,e,'discover')).rejects.toMatchObject({code:'forbidden'});
 await expect(use(one,b,'inspect')).rejects.toMatchObject({code:'forbidden'});
 const results=await Promise.allSettled([use(one,a,'add',sid,db),use(two,b,'add',sid,db2)]);
 expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 const err=(results.find(x=>x.status==='rejected') as PromiseRejectedResult).reason;
 expect(err.code).toBe('conflict');expect(String(err.message)).not.toContain(one);expect(String(err.message)).not.toContain(two);
 const winner=results[0]!.status==='fulfilled'?a:b,loser=winner===a?b:a;
 const id=winner===a?one:two,other=winner===a?two:one;
 expect((await use(id,winner,'add',sid)).member).toBe(true);expect((await use(id,winner,'inspect')).sessions).toHaveLength(1);
 expect((await use(other,loser,'inspect')).sessions).toHaveLength(0);
 expect((await call(winner,{action:'get',coordinatorId:id})).seat.teamSummary.count).toBe(1);
 expect((await call(winner,{action:'list',limit:100})).seats.find((x:any)=>x.coordinatorId===id).teamSummary.cloud).toBe(1);
 await call(winner,{action:'rebind',fromCoordinatorId:id,coordinatorId:three,requestKey:reqKey()});
 expect((await use(three,winner,'inspect')).sessions[0].sessionId).toBe(sid);
 await expect(use(other,loser,'add',sid)).rejects.toMatchObject({code:'conflict'});
 const held=reqKey();await db.query('CREATE ONLY $r CONTENT $row;',{r:task(held),row:{kind:'dual_task',taskId:held,tenantId:tenant,
   coordinatorSub:winner.sub,coordinatorId:three,scope:winner.scope,project:'alpha',version:1,state:'claimed',
   lease:{sub:exec.sub,sid:exec.sessionId,id:reqKey(),expiresAt:Math.floor(Date.now()/1000)+120}}});
 try {
   expect((await use(three,winner,'inspect')).sessions[0].status).toBe('busy');
   await expect(use(three,winner,'remove',sid)).rejects.toMatchObject({code:'conflict'});
   await expect(call(winner,{action:'close',coordinatorId:three,requestKey:reqKey()})).rejects.toMatchObject({code:'conflict'});
   expect((await use(three,winner,'inspect')).sessions).toHaveLength(1);
 }finally{await db.delete(task(held));}
 expect((await use(three,winner,'remove',sid)).member).toBe(false);
 await use(three,winner,'add',sid);await call(winner,{action:'close',coordinatorId:three,requestKey:reqKey()});
 expect((await use(other,loser,'add',sid)).member).toBe(true);
 await call(loser,{action:'close',coordinatorId:other,requestKey:reqKey()});
 // actor-supplied projects, session creation, arbitrary/private session IDs are never operations.
 await expect(use(three,winner,'start',sid)).rejects.toBeTruthy();
 await expect(coordinationTeam(db,a,{action:'discover',coordinatorId:'default',projects:['beta']})).rejects.toBeTruthy();
});

run('私有 Paseo 不可枚举；仅成功确认的注册 ID 得到脱敏元数据，归档后连摘要都不再返回',async()=>{
 const id='stage1_native_view';await start(id,a);
 const real='paseo:3b07fc18-84e0-4dbe-945d-7fc5a880f218',privateId='paseo:4b07fc18-84e0-4dbe-945d-7fc5a880f218';
 const {paseoRosterRef}=await import('../src/dual-roster.ts');
 for(const [s,ok] of [[real,true],[privateId,false]] as const)await db.query('CREATE ONLY $r CONTENT $row;',{
   r:paseoRosterRef(tenant,s),row:{kind:'dual_paseo_roster',sessionId:s,runnerId:'native-test',tenantId:tenant,projects:['alpha','beta'],
     scopes:[a.scope],confirmedActive:ok,enabled:ok,archived:false,registrationRevision:1,status:'ready',online:true,observedAt:new Date().toISOString(),
     provider:'example',model:'flash',reasoning:'medium',title:ok?'测试会话':'私人聊天样本',pendingCount:0,privateDir:'/example/private',transcript:'PRIVATE_CANARY'}});
 const run=(action:string,s?:string)=>coordinationTeam(db,a,{action,coordinatorId:id,...(s?{sessionId:s}:{})}) as Promise<any>;
 let result=await run('discover');
 expect(result.sessions.find((x:any)=>x.sessionId===real)).toMatchObject({projects:['alpha'],provider:'example',model:'flash',reasoning:'medium',status:'ready',online:true});
 expect(JSON.stringify(result)).not.toContain(privateId);expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
 await expect(run('add',privateId)).rejects.toMatchObject({code:'forbidden'});
 await run('add',real);expect((await run('inspect')).sessions).toHaveLength(1);
 await db.query('UPDATE ONLY $r SET archived=true,confirmedActive=false;',{r:paseoRosterRef(tenant,real)});
 result=await run('inspect');expect(result.sessions).toHaveLength(0);
 expect((await call(a,{action:'get',coordinatorId:id})).seat.teamSummary.count).toBe(0);
 await call(a,{action:'close',coordinatorId:id,requestKey:reqKey()});
});

run('协调规范：不读代码、先拉团、生产自验、证据不足返工、拒浏览器唤醒',async()=>{
 const r=await start('stage1_team_playbook',a);
 for(const word of ['绝不读取业务代码','派工前不读','验收时也不读','coordination_team','仅老板可建','独占','生产环境确认生效','审报告真伪','rework','浏览器'])expect(r.playbookMarkdown).toContain(word);
 expect(r.playbookHash).toMatch(/^[a-f0-9]{16}$/);
});
