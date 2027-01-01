/** Local company fork only; this never probes a host/Paseo daemon or touches a real account/session. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {registeredPaseoSessions,observePaseoSession,paseoRosterRef,ownerSessionRoster,paseoRosterView} from '../src/dual-roster.ts';
import {sha256Hex} from '../src/sha256.ts';
import {ownerApi,type OwnerApiContext} from '../src/owner-api.ts';
import {mcpAgentOwnerCommand} from '../src/mcp-agent-access.ts';
import {auditSummary} from '../owner-end/src/audit.ts';
import {judge} from '../src/command-guard.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
const tenant='fixture-tenant-a',runner='synthetic-mac',actor='fixture-owner',scope='product.iterate';
const makeId=()=> 'paseo:'+crypto.randomUUID();
const ctx=(t=tenant)=>({kind:'owner',sub:actor,tenantId:t});
const opt=(sessionId=makeId())=>({sessionId,enabled:true,runnerId:runner,projects:['alpha'],scopes:[scope],title:'合成名册'});
let db:Surreal,other:Surreal,dir='',proc:ReturnType<typeof Bun.spawn>;
const cfg={tenantId:tenant,adminBase:'https://reserved.invalid',adminToken:'synthetic-only'};
const op=(name:string,args:Record<string,unknown>,t=tenant,c=db)=>mcpAgentOwnerCommand(c,'mcp.session_roster.'+name,args,undefined,actor,undefined,t) as Promise<any>;
const member=(id:string,t=tenant)=>new RecordId('company_meta','dual:team:'+sha256Hex(JSON.stringify([t,id])));
const privateFixture='isolated-private-fixture-not-to-copy';
beforeAll(async()=>{
  if(!enabled)return;
  const bin=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
  const v=Bun.spawnSync([bin,'version']);if(v.exitCode!==0||!v.stdout.toString().includes('native-quota'))throw Error('仅支持公司 fork');
  dir=mkdtempSync(join(tmpdir(),'dual-roster-fork-'));
  const sock=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=sock.port!;sock.stop(true);
  const pass='isolated-roster-fork-only';
  proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',pass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let n=0;n<250;n++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
  if(!ready)throw Error('隔离 fork 未就绪');
  const conn=async()=>{const c=new Surreal();await c.connect('ws://127.0.0.1:'+port+'/rpc');await c.signin({username:'root',password:pass});await c.use({namespace:'isolated_roster',database:'company'});return c;};
  db=await conn();other=await conn();
  await db.query(`DEFINE TABLE company_meta SCHEMALESS PERMISSIONS NONE; DEFINE TABLE audit SCHEMALESS PERMISSIONS NONE;
    DEFINE TABLE employee SCHEMALESS PERMISSIONS NONE; DEFINE TABLE task SCHEMALESS PERMISSIONS NONE;
    DEFINE TABLE project SCHEMALESS PERMISSIONS NONE; CREATE ONLY project:alpha SET name='合成';`);
},60_000);
afterAll(async()=>{
  if(!enabled)return;await other?.close().catch(()=>{});await db?.close().catch(()=>{});proc?.kill();await proc?.exited;
  if(dir)rmSync(dir,{recursive:true,force:true});
});
test('老板硬锁、参数与审计不回显拒绝输入',async()=>{
  const none={} as Surreal;
  for(const k of ['list','register','force_release','set_draining']){
    const cmd='mcp.session_roster.'+k;
    for(const actorKind of ['runner','agent','automation'] as const){
      expect(judge({actorKind,actor:'other',command:cmd,now:1},{}).allow).toBe(false);
      await expect(ownerSessionRoster(none,cmd,{}, {...ctx(),kind:actorKind},async()=>[])).rejects.toMatchObject({code:'forbidden'});
    }
    expect(auditSummary(cmd,{title:privateFixture})).toBe(cmd);
    await expect(mcpAgentOwnerCommand(none,cmd,{},undefined,actor)).rejects.toMatchObject({code:'not_configured'});
  }
  for(const args of [{...opt(),sessionId:'paseo:not-a-uuid'},{...opt(),title:'/private/example'},
    {...opt(),runnerId:'../bad-runner'},{...opt(),path:privateFixture},{...opt(),scopes:['company.admin']}]){
    await expect(op('register',args,tenant,none)).rejects.toMatchObject({code:'invalid'});
  }
});
run('实库：CLI 入口只登记精确白名单，网关同实现；只有在线确认过的非归档记录可投影',async()=>{
  const item=opt(),id=item.sessionId;
  const local={db:{db},mcpAgent:cfg} as unknown as OwnerApiContext;
  const created=await ownerApi(local,{command:'mcp.session_roster.register',...item},'cli');
  expect(created).toMatchObject({sessionId:id,enabled:true,registrationRevision:1,changed:true});
  expect(await op('register',item)).toMatchObject({registrationRevision:1,changed:false});
  expect((await op('list',{})).sessions).toEqual([]);
  const granted=await registeredPaseoSessions(db,runner);
  expect(granted).toEqual([{tenantId:tenant,sessionId:id,registrationRevision:1}]);
  expect(await registeredPaseoSessions(db,'some-other-runner')).toEqual([]);
  await observePaseoSession(db,runner,granted[0]!,{online:false,status:'offline'});
  expect((await op('list',{})).sessions).toEqual([]);
  const info={archived:false,online:true,status:'ready' as const,pendingCount:2,model:'deepseek-v4',provider:'acme',
    title:'/private/'+privateFixture,reasoning:'secret=illicit',conversation:privateFixture};
  await observePaseoSession(other,'some-other-runner',granted[0]!,info);
  expect((await op('list',{})).sessions).toEqual([]);
  await observePaseoSession(db,runner,granted[0]!,info);
  const list=await op('list',{});
  expect(list.sessions).toHaveLength(1);expect(list.sessions[0]).toMatchObject({sessionId:id,kind:'paseo',status:'needs_attention',online:true,
    model:'deepseek-v4',provider:'acme',title:item.title,pendingCount:2});expect(list.sessions[0]).not.toHaveProperty('reasoning');
  const raw=await db.select<any>(paseoRosterRef(tenant,id));expect(JSON.stringify(raw)).not.toContain(privateFixture);
  expect(paseoRosterView(raw,Date.now()+600_000)?.status).toBe('offline');
  await observePaseoSession(db,runner,granted[0]!,{online:false,status:'offline'});
  expect((await op('list',{})).sessions[0].status).toBe('offline');
  await observePaseoSession(db,runner,granted[0]!,{archived:true,online:false,status:'offline'});
  expect((await op('list',{})).sessions).toEqual([]);expect(await registeredPaseoSessions(db,runner)).toEqual([]);
  await expect(op('register',{...item,projects:['not_registered']})).rejects.toMatchObject({code:'invalid'});
  await expect(op('register',item,'another-tenant')).rejects.toMatchObject({code:'conflict'});
  expect(await op('register',{sessionId:id,enabled:false})).toMatchObject({enabled:false,registrationRevision:2});
  await observePaseoSession(db,runner,granted[0]!,info);
  expect((await db.select<any>(paseoRosterRef(tenant,id)))?.confirmedActive).toBe(false);
  expect(await op('register',item)).toMatchObject({registrationRevision:3});
  await observePaseoSession(db,runner,granted[0]!,info);
  expect((await op('list',{})).sessions).toEqual([]);await op('register',{sessionId:id,enabled:false});
});
run('真库双连接：同一真实设备 UUID 跨租户并发登记恰一成功，冲突不含占主',async()=>{
  const item=opt(),result=await Promise.allSettled([op('register',item,tenant),op('register',{...item,runnerId:'another-runner'},'other-fixture-tenant',other)]);
  expect(result.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const lost=result.find(x=>x.status==='rejected') as PromiseRejectedResult;expect(lost.reason).toMatchObject({code:'conflict'});
  expect(String(lost.reason.message)).not.toContain('tenant');const win=result[0].status==='fulfilled'?tenant:'other-fixture-tenant';
  await op('register',{sessionId:item.sessionId,enabled:false},win);
});
run('Paseo 已停用/归档不泄露，老板强退仍保护实际旧员工租约，空闲才解除唯一占属且不改会话',async()=>{
  const item=opt();await op('register',item);const id=item.sessionId;
  await db.query('CREATE ONLY $m CONTENT $row; CREATE ONLY $e CONTENT $meta; CREATE ONLY $t CONTENT $job;',{m:member(id),
    row:{kind:'dual_team_member',tenantId:tenant,sessionId:id,coordinatorSub:'coord-a',coordinatorId:'seat-b'},
    e:new RecordId('employee','fixture-person'),meta:{runner_id:'plugin:legacy',paseo_agent_id:id.slice(6)},
    t:new RecordId('task','lease-fixture'),job:{current_employee:'fixture-person',state:'doing',lease_expires_at:Math.floor(Date.now()/1000)+120}});
  expect(await op('force_release',{sessionId:id},'other-fixture-tenant')).toMatchObject({released:false});
  expect(await op('register',{sessionId:id,enabled:false})).toMatchObject({changed:true});
  expect(await registeredPaseoSessions(db,runner)).toEqual([]);
  await expect(op('force_release',{sessionId:id})).rejects.toMatchObject({code:'conflict'});expect(await db.select(member(id))).toBeDefined();
  await expect(op('register',item,'other-fixture-tenant')).rejects.toMatchObject({code:'conflict'});
  expect((await db.select<any>(paseoRosterRef(tenant,id)))?.enabled).toBe(false);
  await db.query('UPDATE task SET lease_expires_at=1;');
  const local={db:{db},mcpAgent:cfg} as unknown as OwnerApiContext;
  expect(await ownerApi(local,{command:'mcp.session_roster.force_release',sessionId:id},'cli')).toMatchObject({released:true});
  expect(await op('force_release',{sessionId:id})).toMatchObject({released:false});
  expect(await db.select(member(id))).toBeUndefined();expect(await op('register',item,'other-fixture-tenant')).toMatchObject({changed:true});
  await op('register',{sessionId:id,enabled:false},'other-fixture-tenant');
});

run('停用当刻不打断业务占属；其后正常 close 释放后，下一次显式授权可原子回收旧全局保留',async()=>{
 const item=opt(),id=item.sessionId;
 await op('register',item);
 await db.query("CREATE ONLY $r CONTENT $row;",{r:member(id),row:{kind:'dual_team_member',tenantId:tenant,sessionId:id,coordinatorId:'closed-later',coordinatorSub:'fixture'}});
 await op('register',{sessionId:id,enabled:false});await expect(op('register',item,'replacement-tenant')).rejects.toMatchObject({code:'conflict'});
 // This is the same exact membership removal seat.close performs; this test targets owner re-registration.
 await db.delete(member(id));
 expect(await op('register',item,'replacement-tenant')).toMatchObject({enabled:true});
 expect((await registeredPaseoSessions(db,runner)).filter(r=>r.sessionId===id).map(r=>r.tenantId)).toEqual(['replacement-tenant']);
 await op('register',{sessionId:id,enabled:false},'replacement-tenant');
});
