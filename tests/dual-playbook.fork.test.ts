/** Immutable playbook journal and scoped previews on isolated company fork. All material is synthetic. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import { createHash } from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {TEAM_OPERATING_RULES, ownerPlaybook,seatPlaybook,type OwnerPlaybookView} from '../src/dual-playbook.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
let proc:ReturnType<typeof Bun.spawn>,dir='',db:Surreal,second:Surreal;
const subject='fixture-owner', tenant='tenant-a';
const context=(tenantId=tenant)=>({kind:'owner',sub:subject,tenantId});
const isoHash=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex').slice(0,16);
const get=(tenantId=tenant,args:Record<string,unknown>={})=>ownerPlaybook(db,'mcp.playbook.get',args,context(tenantId));
const edit=(c:Surreal,tenantId:string,args:Record<string,unknown>)=>ownerPlaybook(c,'mcp.playbook.set',args,context(tenantId));
const put=(tenantId:string,expectedVersion:number,layer:'global'|'scene'|'project',key:string|null,value:string|null)=>
  edit(db,tenantId,{layer,...(key===null?{}:{key}),value,expectedVersion,requestKey:crypto.randomUUID()});
beforeAll(async()=>{
  if(!enabled)return;
  const bin=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
  const version=Bun.spawnSync([bin,'version']);
  if(version.exitCode!==0||!version.stdout.toString().includes('native-quota'))throw new Error('必须使用公司的 SurrealDB fork');
  dir=mkdtempSync(join(tmpdir(),'sck-dual-playbook-fork-'));
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('')});const port=probe.port!;probe.stop(true);
  const pass='playbook-local-fixture-only';
  proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',pass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let ready=false;
  for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
  if(!ready)throw new Error('本地合成 fork 未就绪');
  const connect=async()=>{const c=new Surreal();await c.connect('ws://127.0.0.1:'+port+'/rpc');await c.signin({username:'root',password:pass});await c.use({namespace:'dual_playbook_fixture',database:'company'});return c;};
  db=await connect();second=await connect();
  await db.query('DEFINE TABLE company_meta SCHEMALESS PERMISSIONS NONE; DEFINE TABLE audit SCHEMALESS PERMISSIONS NONE; DEFINE TABLE project SCHEMALESS PERMISSIONS NONE;');
  for(const p of ['sck_company','alpha','beta','only_b'])await db.query('CREATE ONLY $p CONTENT $meta;',
    {p:new RecordId('project',p),meta:p==='only_b'?{tenantId:'tenant-b',name:p}:{name:p}});
},60000);
afterAll(async()=>{
  if(!enabled)return;
  await second?.close().catch(()=>{});await db?.close().catch(()=>{});proc?.kill();await proc?.exited;
  if(dir)rmSync(dir,{recursive:true,force:true});
});

run('默认模板和稳定预览：全局六条红线；公司三端、自然 drain；初始读取不制造行',async()=>{
  const a=await get(tenant,{scope:'product.iterate',projects:['sck_company','alpha']});
  expect(a.version).toBe(0);expect(a.updatedAt).toBeNull();expect(a.updatedBy).toBeNull();expect(a.current).toEqual(a.defaults);
  expect(a.projectIds).toEqual(['alpha','beta','sck_company']);expect(a.hash).toBe(isoHash(a.preview.playbookMarkdown));
  for(const x of ['协调者','commit','push','nudge','accept','证据','凭据','结案无需另写席位日报','老板指定的主笔','VPS','Worker','Mac','confirmed','自然 drain','MCP Events','云端 Webhook','游标轮询','pull_only','严禁通过浏览器操作给云端执行者发消息'])expect(a.preview.playbookMarkdown).toContain(x);
  expect(a.preview.playbookMarkdown).not.toContain('收到日报提示后及时发布');
  expect(await seatPlaybook(second,{tenantId:tenant,scope:'product.iterate',projects:['alpha','sck_company','alpha']})).toEqual(a.preview);
  const [rows]=await db.query<[unknown[]]>("SELECT id FROM company_meta WHERE kind='dual_playbooks';");expect(rows).toHaveLength(0);
});
run('三层拼装精确去重排序保留空白；更新仅影响相关席位，项目/场景/租户隔离和热加载',async()=>{
  const t='tenant-compose';
  await put(t,0,'global',null,'# 总则\n  保留 Markdown 缩进。');
  await put(t,1,'scene','product.iterate','迭代规范');
  await put(t,2,'scene','product.ops','不应出现在迭代席位的运维规范');
  await put(t,3,'project','alpha','A 项目');
  await put(t,4,'project','beta','B 项目');
  const expected='# 总则\n  保留 Markdown 缩进。\n\n'+TEAM_OPERATING_RULES+'\n\n迭代规范\n\nA 项目\n\nB 项目';
  const v=await get(t,{scope:'product.iterate',projects:['beta','alpha','beta']});
  expect(v.preview).toEqual({playbookMarkdown:expected,playbookHash:isoHash(expected),playbookVersion:5});
  expect(v.hash).toBe(isoHash(expected));expect(v.updatedBy).toBe(subject);expect(Number.isFinite(Date.parse(v.updatedAt!))).toBe(true);
  const sc={tenantId:t,scope:'product.iterate' as const,projects:['alpha']};
  const before=await seatPlaybook(db,sc);
  expect(before.playbookMarkdown).not.toContain('B 项目');expect(before.playbookMarkdown).not.toContain('运维规范');
  await put(t,5,'project','beta','B 新版本');
  const unrelated=await seatPlaybook(db,sc);
  expect(unrelated.playbookVersion).toBe(6);expect(unrelated.playbookHash).toBe(before.playbookHash);
  await put(t,6,'project','alpha','A 热更新');
  const after=await seatPlaybook(db,sc);
  expect(after.playbookMarkdown).toContain('A 热更新');expect(after.playbookHash).not.toBe(before.playbookHash);expect(after.playbookVersion).toBe(7);
  expect((await seatPlaybook(db,{...sc,tenantId:'tenant-unconfigured'})).playbookMarkdown).not.toContain('迭代规范');
});
run('仅允许已登记当前租户项目；每层可单独 null 恢复；字数上限等值成功',async()=>{
  const t='tenant-restore';
  await expect(get(t,{projects:['absent']})).rejects.toMatchObject({code:'invalid'});
  await expect(put(t,0,'project','not_registered','不可写')).rejects.toMatchObject({code:'invalid'});
  await expect(put(t,0,'project','only_b','不可写')).rejects.toMatchObject({code:'invalid'});
  await put('tenant-b',0,'project','only_b','仅租户 B');expect((await get('tenant-b')).projectIds).toContain('only_b');
  const edge=await put(t,0,'global',null,'𠮷'.repeat(4000));expect(Array.from(edge.current.global)).toHaveLength(4000);
  await put(t,1,'scene','product.ops','乙'.repeat(2000));
  await put(t,2,'project','sck_company','丙'.repeat(2000));await put(t,3,'project','alpha','临时项目层');
  await put(t,4,'scene','product.ops',null);await put(t,5,'global',null,null);await put(t,6,'project','sck_company',null);
  const r=await put(t,7,'project','alpha',null);expect(r.current).toEqual(r.defaults);expect(r.version).toBe(8);
});
run('真库双连接 CAS: 竞争写恰一成功；相同请求并发只产一版/一条审计，跨版本重放结果完全相等',async()=>{
  const t='tenant-race',base={expectedVersion:0,layer:'global',value:'并发合成规范',requestKey:'same-call'};
  const [a,b]=await Promise.all([edit(db,t,base),edit(second,t,base)]);expect(a).toEqual(b);expect(a.version).toBe(1);
  const update={...base,expectedVersion:1};
  const race=await Promise.allSettled([edit(db,t,{...update,requestKey:'one',value:'第一候选'}),edit(second,t,{...update,requestKey:'two',value:'第二候选'})]);
  expect(race.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect((race.find(x=>x.status==='rejected') as PromiseRejectedResult).reason).toMatchObject({code:'conflict'});
  const win=(race.find(x=>x.status==='fulfilled') as PromiseFulfilledResult<OwnerPlaybookView>).value;
  expect(win.version).toBe(2);expect((await get(t)).current).toEqual(win.current);
  expect(await edit(second,t,base)).toEqual(a);
  await expect(edit(db,t,{...base,value:'不同意图'})).rejects.toMatchObject({code:'conflict'});
  await expect(edit(db,t,{...base,requestKey:'new-stale'})).rejects.toMatchObject({code:'conflict'});
  const [events]=await db.query<[Array<Record<string,unknown>>]>("SELECT * FROM audit WHERE kind='dual_playbook_event' AND tenantId=$tenant ORDER BY version ASC;",{tenant:t});
  expect(events.map(x=>x.version)).toEqual([1,2]);expect(events[0]?.actorSub).toBe(subject);
  const journal=JSON.stringify(events);for(const v of ['第一候选','第二候选','并发合成规范','same-call'])expect(journal).not.toContain(v);
});
run('失败的敏感文本和 forged actor 无任何持久痕迹',async()=>{
  const t='tenant-denial';
  const args={expectedVersion:0,requestKey:'bad-request',layer:'global',value:'模拟 ?sig=fictional-must-not-persist'};
  await expect(edit(db,t,args)).rejects.toMatchObject({code:'invalid'});
  for(const kind of ['coordinator','executor'])await expect(ownerPlaybook(db,'mcp.playbook.set',{...args,value:'普通文字'},{...context(t),kind})).rejects.toMatchObject({code:'forbidden'});
  const [n,m]=await db.query<[unknown[],unknown[]]>("SELECT id FROM company_meta WHERE tenantId=$tenant;SELECT id FROM audit WHERE tenantId=$tenant;",{tenant:t});
  expect(n).toHaveLength(0);expect(m).toHaveLength(0);
});

run('双身份模板：旧头兼容、按租户/项目选文、同文同指纹、增量与独立写保护',async()=>{
  const t='fixture-exec-playbook', {executorPlaybook}=await import('../src/dual-playbook.ts');
  const e=await get(t,{identity:'executor',projects:['sck_company']});
  const d=await executorPlaybook(db,t,'product.iterate','sck_company',undefined);
  if(typeof d.markdown!=='string')throw new Error('首次领取必须包含执行规范正文');
  expect(e.playbookHash).toBe(d.hash);expect(e.preview.playbookMarkdown).toBe(d.markdown);
  for(const text of ['touchedModules','公司 fork','强杀 Mac native-runner','VPS','Worker','Claude','daily_report.due','不用 work_next','ISO-8601','区分已验收、待回复'])expect(d.markdown).toContain(text);
  const args={identity:'executor',layer:'project',key:'alpha',value:'工程专用 A，不是协调规则',expectedVersion:0,requestKey:'exec-edit-a'};
  const a=await edit(second,t,args);expect(a.current.executor.projects.alpha).toBe(args.value);
  expect((await edit(second,t,args)).version).toBe(1);
  await expect(edit(second,t,{...args,identity:'coordinator'})).rejects.toMatchObject({code:'conflict'});
  const allowed=await executorPlaybook(db,t,'product.ops','alpha',d.hash);
  expect(allowed.markdown).toContain(args.value);expect(allowed.markdown).not.toContain('强杀 Mac');
  const suppressed=await executorPlaybook(db,t,'product.ops','alpha',allowed.hash);
  expect(suppressed).toEqual({hash:allowed.hash,version:1});
  expect((await seatPlaybook(db,{tenantId:t,scope:'product.ops',projects:['alpha']})).playbookMarkdown).not.toContain(args.value);
  expect((await executorPlaybook(db,t,'product.ops','beta',undefined)).markdown).not.toContain(args.value);
  for(const [layer,value] of [['scene','abc'],['global','x'.repeat(4001)],['project','y'.repeat(2001)],['project','拒绝 /api/agent-login 即使无参数']]){
    await expect(edit(second,t,{...args,expectedVersion:1,layer,key:layer==='project'?'alpha':layer==='scene'?'product.ops':undefined,value})).rejects.toMatchObject({code:'invalid'});
  }
  const owner=await get(t),seat=await seatPlaybook(db,{tenantId:t,scope:'company.self_upgrade',projects:['sck_company']});
  expect(owner.playbookHash).toBe(seat.playbookHash);expect(owner.hash).toBe(seat.playbookHash);
  await edit(db,t,{...args,expectedVersion:1,requestKey:'exec-reset',value:null});
  expect((await executorPlaybook(db,t,'product.ops','alpha',undefined)).markdown).not.toContain(args.value);
});
