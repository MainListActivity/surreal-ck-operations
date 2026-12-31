/** Isolated, temporary CLI transport driven by the redacted real Paseo 0.12.0 inspect shape.
 * No production daemon, credentials, existing Mac session, project path or new agent. */
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paseoRosterInspector, rosterProjection, startPaseoRosterSync, syncRosterPass,
  type PaseoObservation, type RosterRegistration } from '../src/runner/paseo-roster-sync.ts';

const dir=mkdtempSync(join(tmpdir(),'sck-paseo-roster-'));
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
const fixture=(suffix:string)=>JSON.parse(readFileSync(join(import.meta.dir,'fixtures','paseo','inspect-'+suffix+'.sample.json'),'utf8'));
const ready=fixture('idle'),id=ready.Id as string;
const runnerReg=(key:string,registrationRevision=1):RosterRegistration=>({tenantId:'company-fixture',sessionId:`paseo:${key}`,registrationRevision});
const offline={online:false,status:'offline'} as const;
const cli=join(dir,'Paseo metadata fixture');
const calls=join(dir,'verbs');writeFileSync(calls,'');
writeFileSync(cli,`#!/bin/sh
printf '%s|%s|%s|%s\\n' "$#" "$1" "$2" "$3" >> "${calls}"
[ "$#" = "3" ] && [ "$1" = "inspect" ] && [ "$3" = "--json" ] || exit 11
[ -z "${'$'}{SCK_ROSTER_SYNTHETIC_TEST:-}" ] || exit 12
case "$2" in
 ${id}) cat "${dir}/view";;
 00000000-0000-4000-8000-000000000012) printf '%s\\n' '{"error":{"code":"AGENT_NOT_FOUND","message":"private text must not escape"}}' >&2; exit 1;;
 *) exit 3;;
esac
`);
chmodSync(cli,0o700);
const inspect=paseoRosterInspector(cli);

test('真实 inspect 结构投影：只看受信 ID、非归档、已知状态和待确认计数；投影无文件与权限正文',async()=>{
  const base={...ready,Name:'构建组 A',Provider:'claude',Model:'flash-5.3',Thinking:'medium',Cwd:'/private/home/secret',
    Worktree:'/fixture/private/path',PendingPermissions:[{message:'private permission text'}],AdditionalField:'private extra text'};
  writeFileSync(join(dir,'view'),JSON.stringify(base));
  process.env.SCK_ROSTER_SYNTHETIC_TEST='fixture-must-not-forward';
  try{
    const observed=await inspect(id);
    expect(observed).toEqual({status:'needs_attention',online:true,archived:false,pendingCount:1,
      title:'构建组 A',provider:'claude',model:'flash-5.3',reasoning:'medium'});
    expect(JSON.stringify(observed)).not.toContain('private');
    expect(rosterProjection(id,{...base,PendingPermissions:[]})).toMatchObject({status:'ready',online:true});
    expect(rosterProjection(id,{...base,Status:'running',PendingPermissions:[]})).toMatchObject({status:'busy',online:true});
    // A nonarchived exact-ID closed session is an existing target, not a new launch.
    expect(rosterProjection(id,{...base,Status:'closed',PendingPermissions:[]})).toMatchObject({status:'ready',online:true,pendingCount:0});
    expect(rosterProjection(id,{...base,Status:'closed',PendingPermissions:[{message:'private'}]})).toMatchObject({status:'needs_attention',online:true,pendingCount:1});
    expect(rosterProjection(id,{...base,Status:'closed',Archived:true})).toEqual({...offline,archived:true});
    for (const fields of [{Status:'unexpected'},{PendingPermissions:'unknown'}]) {
      expect(rosterProjection(id,{...base,...fields})).toEqual(offline);
    }
    for (const fields of [{Archived:true},{Archived:'false'},{ArchivedAt:new Date().toISOString()},{Id:'someone-else'}]){
      expect(rosterProjection(id,{...base,...fields})).toEqual({...offline,archived:true});
    }
    const suspicious=rosterProjection(id,{...base,Thinking:'file:///tmp/example',Name:'用户 /Users/user/private',Provider:'fixture@example',Model:'x'.repeat(45)});
    expect(suspicious).toEqual({status:'needs_attention',online:true,archived:false,pendingCount:1});
  } finally {delete process.env.SCK_ROSTER_SYNTHETIC_TEST;}
});

test('只对老板已登记的完整 UUID 调固定 inspect；不 enumerate/list/log、创建、启动或通过相近值匹配',async()=>{
  const held=runnerReg(id),withdrawn=runnerReg('00000000-0000-4000-8000-000000000021'),stale=runnerReg('00000000-0000-4000-8000-000000000022');
  const bad=['paseo:*','paseo:'+id.slice(0,7),'paseo:--help','cloud:'+id,'paseo:/private/path'].map(s=>({...held,sessionId:s}));
  writeFileSync(join(dir,'view'),JSON.stringify({...ready,Provider:'claude',Thinking:'low'}));
  const before=readFileSync(calls,'utf8').length;let reads=0;
  const seen:string[]=[];
  await syncRosterPass({registrations:async()=>++reads===1?[...bad,held,held,withdrawn,stale]:[...bad,held,{...stale,registrationRevision:2}],
    inspect,observe:async(r,obs)=>{seen.push(r.sessionId);expect(obs.status).toBe('ready');}});
  expect(readFileSync(calls,'utf8').slice(before)).toBe('3|inspect|'+id+'|--json\n');expect(seen).toEqual([held.sessionId]);
  const after=readFileSync(calls,'utf8').length;
  expect(await inspect('--help')).toEqual(offline);
  expect(await inspect(id.slice(0,7))).toEqual(offline);
  await syncRosterPass({registrations:async()=>[],inspect,observe:async()=>{throw Error();}});
  expect(readFileSync(calls,'utf8').length).toBe(after);
});

test('真实 CLI 出口的 not-found、异常或缺失二进制 fail-closed；无 stderr、无状态误报',async()=>{
  const absent=await inspect('00000000-0000-4000-8000-000000000012');
  expect(absent).toEqual({...offline,archived:true});
  expect(await inspect('00000000-0000-4000-8000-000000000013')).toEqual(offline);
  expect(await paseoRosterInspector(join(dir,'non-existent-binary'))(id)).toEqual(offline);
  expect(await paseoRosterInspector('not/absolute')(id)).toEqual(offline);
  writeFileSync(join(dir,'view'),'malformed fixture');
  expect(await inspect(id)).toEqual(offline);
});

test('每批最多 16 项，分页轮转；读探针并发 <=2，非注册 ID 不出现',async()=>{
  const regs=Array.from({length:19},(_,i)=>runnerReg('00000000-0000-4000-8000-'+i.toString().padStart(12,'0')));
  const seen:string[]=[];let pending=0,max=0;
  const deps={registrations:async()=>regs,inspect:async()=>{max=Math.max(max,++pending);await Bun.sleep(1);--pending;return offline as PaseoObservation;},
    observe:async(r:RosterRegistration)=>{seen.push(r.sessionId);}};
  const next=await syncRosterPass(deps);
  expect(seen.length).toBe(16);expect(max).toBe(2);
  await syncRosterPass(deps,next);
  expect(new Set(seen)).toEqual(new Set(regs.map(r=>r.sessionId)));
});

test('退出时等待正在执行的只读探针；自然排空后不晚写、不复跑',async()=>{
  let start!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{start=r;}),barrier=new Promise<void>(r=>{release=r;});
  let inspections=0,writes=0;
  const stop=startPaseoRosterSync({registrations:async()=>[runnerReg(id)],inspect:async()=>{
    inspections++;start();await barrier;return offline as PaseoObservation;
  },observe:async()=>{writes++;}},5);
  await started; await Bun.sleep(12);expect(inspections).toBe(1);
  const stopped=stop();release();await stopped;await Bun.sleep(12);
  expect(inspections).toBe(1);expect(writes).toBe(0);
});

test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1')('公司 fork 真库：零登记零探针，owner opt-in → 按 ID 读取 → 脱敏可见 → 同轮撤登记后迟到结果不可恢复私有会话',async()=>{
  const {Surreal}=await import('surrealdb');
  const {ownerSessionRoster,registeredPaseoSessions,observePaseoSession,paseoRosterRef}=await import('../src/dual-roster.ts');
  const {ownerCloudRoster}=await import('../src/dual-team.ts');
  const {homedir}=await import('node:os');
  const bin=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
  expect(Bun.spawnSync([bin,'version']).stdout.toString()).toContain('native-quota');
  const probe=Bun.serve({port:0,hostname:'127.0.0.1',fetch:()=>new Response('fixture')});
  const port=probe.port!,password=crypto.randomUUID();probe.stop(true);
  const database=mkdtempSync(join(tmpdir(),'sck-roster-db-'));
  const proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,
    '--log','error','rocksdb:'+join(database,'db')],{stdout:'ignore',stderr:'ignore'});
  const db=new Surreal();
  try{
    let healthy=false;
    for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){healthy=true;break;}}catch{}await Bun.sleep(40);}
    expect(healthy).toBe(true);
    await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password});
    await db.query('DEFINE NAMESPACE sckroster;');await db.use({namespace:'sckroster'});
    await db.query('DEFINE DATABASE fixture;');await db.use({namespace:'sckroster',database:'fixture'});
    await db.query('DEFINE TABLE company_meta SCHEMALESS; DEFINE TABLE audit SCHEMALESS; DEFINE TABLE project SCHEMALESS; CREATE project:alpha;');
    const runnerId='mac-fixture-only',owner={kind:'owner',sub:'owner-fixture',tenantId:'tenant-fixture'};
    const ownerCmd=(cmd:string,args:Record<string,unknown>)=>ownerSessionRoster(db,'mcp.session_roster.'+cmd,args,owner,ownerCloudRoster);
    const sessionId='paseo:'+id,grant={sessionId,runnerId,enabled:true,projects:['alpha'],scopes:['product.iterate']};
    const observations:PaseoObservation[]=[];
    const deps={registrations:()=>registeredPaseoSessions(db,runnerId),inspect,
      observe:async(r:RosterRegistration,o:PaseoObservation)=>{observations.push(o);await observePaseoSession(db,runnerId,r,o);}};
    const before=readFileSync(calls,'utf8').length;await syncRosterPass(deps);
    expect(readFileSync(calls,'utf8').length).toBe(before);
    await ownerCmd('register',grant);
    expect((await ownerCmd('list',{}) as any).sessions).toEqual([]);
    expect(await registeredPaseoSessions(db,'different-runner')).toEqual([]);
    writeFileSync(join(dir,'view'),JSON.stringify({...ready,Name:'验证会话',Thinking:'high',Provider:'claude',Model:'flash',
      Cwd:'/fixture/do-not-copy',PendingPermissions:[{privateContext:'fixture-never-persist'}]}));
    await syncRosterPass(deps);
    expect(observations).toHaveLength(1);expect(observations[0]?.status).toBe('needs_attention');
    expect((await ownerCmd('list',{}) as any).sessions).toMatchObject([{sessionId,online:true,status:'needs_attention',pendingCount:1,
      title:'验证会话',model:'flash',provider:'claude',reasoning:'high',projects:['alpha']}]);
    const raw=JSON.stringify(await db.select(paseoRosterRef(owner.tenantId,sessionId)));
    expect(raw).not.toContain('do-not-copy');expect(raw).not.toContain('fixture-never-persist');
    const staleReg=(await deps.registrations())[0]!;
    await syncRosterPass({...deps,inspect:async uuid=>{
      const observed=await inspect(uuid);await ownerCmd('register',{sessionId,enabled:false});return observed;
    }});
    expect((await ownerCmd('list',{}) as any).sessions).toEqual([]);
    await ownerCmd('register',grant);
    await observePaseoSession(db,runnerId,staleReg,observations[0]!);
    expect((await ownerCmd('list',{}) as any).sessions).toEqual([]);
    writeFileSync(join(dir,'view'),JSON.stringify({...ready,Archived:true}));
    await syncRosterPass(deps);
    expect(await registeredPaseoSessions(db,runnerId)).toEqual([]);
    expect((await ownerCmd('list',{}) as any).sessions).toEqual([]);
    await ownerCmd('register',{sessionId,enabled:false});
  }finally{await db.close().catch(()=>{});proc.kill();await proc.exited;rmSync(database,{recursive:true,force:true});}
},30_000);
