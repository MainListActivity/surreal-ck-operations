/** Local isolated company release; no real identity, authorization, webhook or subscriber. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecordId,Surreal} from 'surrealdb';
import {coordinationRecord} from '../src/coordination.ts';
import {MCP_PRINCIPALS_RECORD} from '../src/mcp-principals.ts';
import {agentModeRecord} from '../src/mcp-agent-enabled.ts';
import {dailyReporterBinding,dailyReporterWriteGuard,ownerDailyReporterConfig} from '../src/daily-reporter.ts';
import type {DualActor} from '../src/dual-queue.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
const tenant='test-daily-org',owner='fixture-owner',sub='daily-executor',sid='only-this-session';
const actor:DualActor={sub,tenantId:tenant,sessionId:sid,scope:'product.iterate',identity:'executor',projects:['sck_company']};
const get=(args:Record<string,unknown>={})=>ownerDailyReporterConfig(db,'mcp.daily_report.config.get',args,tenant,owner);
const set=(args:Record<string,unknown>)=>ownerDailyReporterConfig(db,'mcp.daily_report.config.set',args,tenant,owner);
let db:Surreal,dir:string,proc:ReturnType<typeof Bun.spawn>;
beforeAll(async()=>{
 if(!enabled)return;
 const bin=process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal');
 if(!Bun.spawnSync([bin,'version']).stdout.toString().includes('native-quota'))throw Error('only company fork');
 dir=mkdtempSync(join(tmpdir(),'daily-cap-fork-'));
 const sock=Bun.serve({port:0,hostname:'127.0.0.1',fetch:()=>new Response()});const port=sock.port!;sock.stop(true);
 const pass=crypto.randomUUID();
 proc=Bun.spawn([bin,'start','--bind','127.0.0.1:'+port,'--user','root','--pass',pass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let up=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){up=true;break;}}catch{}await Bun.sleep(40);}
 if(!up)throw Error('fork not ready');
 db=new Surreal();await db.connect('ws://127.0.0.1:'+port+'/rpc');await db.signin({username:'root',password:pass});await db.use({namespace:'daily_cap',database:'db'});
 await db.query('DEFINE TABLE company_meta SCHEMALESS PERMISSIONS NONE; DEFINE TABLE audit SCHEMALESS PERMISSIONS NONE;');
 const ps=[{sub,identity:'executor',tenant},{sub:'daily-other',identity:'executor',tenant},{sub:'coord',identity:'coordinator',tenant},
 {sub:'wrong-tenant',identity:'executor',tenant:'other-tenant'}].map(p=>({sub:p.sub,label:'合成',enabled:true,providers:['cloud-agent'],cloudAgent:{identity:p.identity,scope:'product.iterate',identityKey:'key-'+p.sub,tenantId:p.tenant}}));
 await db.query('CREATE ONLY $r SET principals=$ps;',{r:MCP_PRINCIPALS_RECORD,ps});
 for(const p of ps)await db.query('CREATE ONLY $r SET subject=$sub,enabled=true,projects=["sck_company"],roles=["engineering"],codeProjects=[];',{
   r:coordinationRecord('grant',p.sub),sub:p.sub});
},60000);
afterAll(async()=>{if(!enabled)return;await db?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});

run('独立主笔：未配置默认拒绝、授予/变更/撤销/重新授予、幂等重放、两个不同 epoch、审计不可变',async()=>{
 const before=await db.select(MCP_PRINCIPALS_RECORD);
 expect(await get()).toEqual({tenantId:tenant,revision:0,bindingRevision:0,minuteOfDay:0});
 expect(await dailyReporterBinding(db,actor)).toBeNull();
 const args={reporterIdentityKey:'key-'+sub,minuteOfDay:0,expectedRevision:0,requestKey:'first'};
 let b=await set(args);expect(b).toMatchObject({reporterSub:sub,bindingRevision:1,revision:1});
 expect(await set(args)).toEqual(b);
 expect(await dailyReporterBinding(db,actor)).toEqual({revision:1,minuteOfDay:0});
 for(const a of [{...actor,sub:'daily-other'},{...actor,tenantId:'another'},{...actor,identity:'coordinator' as const},{...actor,projects:[]},{...actor,tokenExp:1}])expect(await dailyReporterBinding(db,a)).toBeNull();
 await expect(set({...args,requestKey:'stale'})).rejects.toMatchObject({code:'conflict'});
 for(const target of ['wrong-tenant','coord','missing']){
  await expect(set({reporterSub:target,expectedRevision:1,requestKey:'deny-'+target})).rejects.toMatchObject({code:'forbidden'});
 }
 b=await set({minuteOfDay:61,expectedRevision:1,requestKey:'time'});expect(b.revision).toBe(2);expect(b.bindingRevision).toBe(1);
 expect(await dailyReporterBinding(db,actor)).toEqual({revision:1,minuteOfDay:61});
 const allowed=dailyReporterWriteGuard(actor,1);
 await db.query('BEGIN; '+allowed.sql+' RETURN true; COMMIT;',allowed.vars);
 b=await set({reporterSub:null,expectedRevision:2,requestKey:'remove'});expect(b.reporterSub).toBeUndefined();expect(b.bindingRevision).toBe(2);
 expect(await dailyReporterBinding(db,actor)).toBeNull();
 await expect(Promise.resolve(db.query('BEGIN; '+allowed.sql+' RETURN true; COMMIT;',allowed.vars))).rejects.toThrow('daily forbidden');
 b=await set({reporterSub:sub,expectedRevision:3,requestKey:'restore'});expect(b.bindingRevision).toBe(3);
 await expect(Promise.resolve(db.query('BEGIN; '+allowed.sql+' RETURN true; COMMIT;',allowed.vars))).rejects.toThrow('daily forbidden');
 const good=dailyReporterWriteGuard(actor,3);await db.query('BEGIN; '+good.sql+' RETURN true; COMMIT;',good.vars);
 const grant=await db.select<Record<string,unknown>>(coordinationRecord('grant',sub));
 expect(grant?.codeProjects).toEqual([]);expect(grant?.roles).toEqual(['engineering']);expect(await db.select(MCP_PRINCIPALS_RECORD)).toEqual(before);
 // Revocation and enabled-generation are checked even for an already recognized report role.
 const fence=new RecordId('company_meta','mcp_agent_revoke:session:'+sid);
 await db.query("CREATE ONLY $f SET state='revoked',subject=$s;",{f:fence,s:sub});
 expect(await dailyReporterBinding(db,actor)).toBeNull();await expect(Promise.resolve(db.query('BEGIN; '+good.sql+' RETURN true; COMMIT;',good.vars))).rejects.toThrow('daily forbidden');
 const next={...actor,sessionId:'fresh-synthesis-session'};
 await db.query("CREATE ONLY $m SET kind='agent_enabled',enabled=true,phase='complete',sub=$s,tenantId=$t,revision=7;",{m:agentModeRecord(sub),s:sub,t:tenant});
 expect(await dailyReporterBinding(db,next)).toBeNull();expect(await dailyReporterBinding(db,{...next,authRevision:7})).toEqual({revision:3,minuteOfDay:61});
 const [rows]=await db.query<[unknown[]]>("SELECT * FROM audit WHERE kind='daily_report_config_change';");expect(rows).toHaveLength(4);
 await expect(set({minuteOfDay:1440,expectedRevision:4,requestKey:'bad-time'})).rejects.toMatchObject({code:'invalid'});
 await expect(get({tenantId:'other'})).rejects.toMatchObject({code:'invalid'});
});

run('本机 owner 走真实 HTTP 与公司库：日报只依赖已配置租户，不读取 IdP 管理秘密',async()=>{
 const {createOwnerHttp}=await import('../src/runner/owner-http.ts');
 const home=join(dir,'isolated-owner'), prior=process.env.SCK_OWNER_TOKEN;
 let server:ReturnType<typeof Bun.serve>|undefined;
 try{
  const handler=createOwnerHttp({home,company:async()=>({db:{db,config:{cloud:{idpTenantId:tenant,idpIssuer:'https://example.invalid',idpAdminTokenFile:join(dir,'intentionally-absent')}}},core:{},opsRepo:dir}) as never});
  const token=readFileSync(join(home,'private','owner-token'),'utf8').trim();
  await db.query('DEFINE TABLE IF NOT EXISTS employee SCHEMALESS; UPSERT employee:owner SET credential_digest=$digest;', {digest:createHash('sha256').update(token).digest('hex')});
  server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:handler});
  const post=async(key:string)=>await fetch(new URL('/api/owner/mcp.daily_report.config.get',server!.url),{
    method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({command:'mcp.daily_report.config.get'})});
  expect((await post('wrong-fixture')).status).toBe(401);
  const good=await post(token);expect(good.status).toBe(200);expect(await good.json()).toMatchObject({tenantId:tenant,revision:4});
 }finally{server?.stop(true);if(prior===undefined)delete process.env.SCK_OWNER_TOKEN;else process.env.SCK_OWNER_TOKEN=prior;}
});
