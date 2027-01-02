import {afterAll, expect, test} from 'bun:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {RecordId,type Surreal} from 'surrealdb';
import {createOwnerHttp} from '../../src/runner/owner-http.ts';
import {installLandscapeSource} from '../../src/landscape.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {mcpAgentOwnerCommand,mcpAccessActive, type McpAgentAdminConfig} from '../../src/mcp-agent-access.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {mcpPrincipalUpsert, type McpPrincipal} from '../../src/mcp-principals.ts';
import {handleCompanyMcp} from '../src/mcp.ts';
import {runCommand, runOwnerCommandOn} from '../src/commands.ts';
import {MCP_SCOPE_TOOLS} from '../../src/mcp-scopes.ts';
import worker from '../src/worker.ts';
import { installSessionFenceProjection,testEnv,testConfig,keyFixture,signToken,fakeSessions} from './_support.ts';

const origin='https://company.maplayer.top';
const tenant='company-fixture';
const fixtureCode='x'.repeat(43);
const fixtureLink='https://auth.maplayer.top/api/agent-login?code='+fixtureCode;
const sub='fixture-cloud-agent';
const id='qa-cloud-fixture';
const sessionId='fixture-session-id';
const grantBase={identityKey:id,scope:'product.iterate',projects:['iteration_verify'],roles:['engineering','qa'],codeProjects:['iteration_verify']};
const roots:string[]=[];
afterAll(()=>{for(const root of roots)rmSync(root,{recursive:true,force:true});});
function fixture(legacyScope?: 'company.self_upgrade'|'product.iterate'|'product.ops') {
 let principals:McpPrincipal[]=legacyScope ? [{sub,providers:[legacyScope==='company.self_upgrade'?'company-coordinator':'cloud-agent'],label:id,enabled:true,
   cloudAgent:{identityKey:id,tenantId:tenant,scope:legacyScope}}] : [];
 let grant:Record<string,unknown>|undefined=legacyScope ? {subject:sub,enabled:true,projects:grantBase.projects,tasks:[],roles:grantBase.roles,
   ...(legacyScope==='product.ops'?{}:{codeProjects:grantBase.codeProjects})} : undefined;
 const fences=new Map<string,Record<string,unknown>>();
 const seededGrants=new Map<string,Record<string,unknown>>();
 let active=true, broken=false, identity='agent', failedWrite=false;
 const audit:unknown[]=[]; const paths:string[]=[];
 const db={
   async query(sql:string,vars:Record<string,unknown>={}) {
     if(sql.startsWith('SELECT id FROM project')) return [[...(vars.ids as RecordId[]).filter(r=>r.id==='iteration_verify').map(id=>({id}))]];
     if(sql.startsWith('SELECT principals FROM')) return [[{principals}]];
     if(sql.includes('cloud agent registration conflict')) {
       if(failedWrite)throw new Error('fixture db failed');
       principals=vars.principals as McpPrincipal[]; grant=vars.coordination as Record<string,unknown>; return [];
     }
     if(sql.includes('principal registration conflict')) {
       principals=vars.principals as McpPrincipal[]; if(!vars.enabled)grant={...grant,enabled:false}; return [];
     }
     if(sql.includes('UPSERT ONLY $record SET subject=')){fences.set(String(vars.record),{subject:vars.subject,state:'pending',attempt:vars.attempt});return [];}
     if(sql.startsWith('UPDATE ONLY $record SET state=')){const row=fences.get(String(vars.record));if(row?.attempt===vars.attempt)row!.state=vars.state;return [];}
     if(sql.startsWith('CREATE ops_audit')) audit.push(vars);
     return [[]];
   },
   async select(record:RecordId){if(String(record.id).startsWith('agent:enabled:'))return undefined;return String(record).includes('mcp_agent_revoke:')?fences.get(String(record)):String(record).startsWith('employee:')?undefined:seededGrants.get(String(record))??grant;},
   async close(){},
 } as unknown as Surreal;
 installSessionFenceProjection(db);
 const fetcher=async (input:RequestInfo|URL, init?:RequestInit)=>{
   const r=new Request(input,init); const u=new URL(r.url); paths.push(u.pathname);
   if(u.pathname.endsWith('/introspect')) {
     if(broken) return new Response('fixture outage',{status:503});
     return Response.json({active,...(active?{session_id:sessionId}:{})});
   }
   if(u.pathname.endsWith('/agent-identities') && r.method==='POST')return Response.json({user:{id:sub,user_id:sub,tenant_id:tenant,identity_key:id,kind:identity,status:'active'},identity_key:id});
   if(u.pathname.endsWith('/login-links')) {
     const body=await r.json() as Record<string,string>;
     if(body.destination!=='https://auth.maplayer.top/') throw new Error('unexpected destination');
     return Response.json({user_id:sub,login_url:fixtureLink,expires_at:new Date(Date.now()+600000).toISOString(),expires_in:600});
   }
   const session={session_id:sessionId,tenant_id:tenant,user_id:sub,status:active?'active':'revoked',created_at:'2026-12-28T12:00:00Z',expires_at:'2027-03-28T12:00:00Z',unexpected:'not projected'};
   if(u.pathname.endsWith('/sessions'))return Response.json({sessions:[session,{...session,user_id:'human-user'}]});
   if(u.pathname.endsWith('/sessions/'+sessionId))return Response.json({session});
   if(u.pathname.endsWith('/revoke-all')){active=false;return Response.json({revoked:true,user_id:sub,refresh_tokens_revoked:1,access_tokens_revoked:2});}
   if(u.pathname.endsWith('/revoke')){active=false;return Response.json({revoked:true,session_id:sessionId,refresh_tokens_revoked:1,access_tokens_revoked:2});}
   return new Response('not found',{status:404});
 };
 const admin:McpAgentAdminConfig={adminBase:'https://o.fixture.invalid',tenantId:tenant,adminToken:'fixture-only-admin',fetch:fetcher as typeof fetch};
 return {db,admin,audit,paths,fetcher:fetcher as typeof fetch,principals:()=>principals,grant:()=>grant,
   seedCoordinator:(principal:McpPrincipal,projects:string[])=>{
    principals.push(principal);
    seededGrants.set(String(coordinationRecord('grant',principal.sub)),{subject:principal.sub,enabled:true,projects,tasks:[],roles:['engineering','qa']});
   },
   failWrite:()=>{failedWrite=true;}, outage:()=>{broken=true;}, human:()=>{identity='human';}};
}
async function rpc(f:ReturnType<typeof fixture>,scope:string,token?:string,method='tools/list',params?:unknown) {
 const key=await keyFixture();
 const access=token??await signToken(key,{sub,scope,client_id:'fixture-client'},{audience:origin+'/api/mcp'});
 const cfg={...testConfig({IDP_TENANT_ID:tenant}),gateway:{clientId:'fixture',clientSecret:'fixture-secret'}};
 return handleCompanyMcp(new Request(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+access,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),{cfg,sessions:fakeSessions(f.db),keys:key.keys,fetch:f.fetcher});
}
test('cloud command dispatch enrollment, scope, list + revoke, no one-time material persisted, old command fails closed',async()=>{
 const f=fixture('product.iterate'), cfg={...testConfig({IDP_TENANT_ID:tenant}),admin:f.admin};
 const call=(command:string,input:Record<string,unknown>)=>runOwnerCommandOn({cfg,fetch:f.fetcher},f.db,'owner-user',command,input);
 const result=await call('mcp.agent.onboard',grantBase) as Record<string,unknown>;
 expect(result.mcpUrl).toBe(origin+'/api/mcp');expect(result.loginUrl===fixtureLink).toBe(true);
 expect(f.principals()[0]?.cloudAgent?.scope).toBe('product.iterate');
 expect(f.grant()?.codeProjects).toEqual(['iteration_verify']);
 expect(JSON.stringify([f.principals(),f.grant(),f.audit]).includes(fixtureCode)).toBe(false);
 expect((await rpc(f,'openid product.iterate')).status).toBe(200);
 expect((await rpc(f,'openid company.work')).status).toBe(401);
 expect((await rpc(f,'openid product.ops')).status).toBe(401);
 const list=await call('mcp.session.list',{}) as {sessions:unknown[]};expect(list.sessions).toHaveLength(1);
 expect(JSON.stringify(list).includes('unexpected')).toBe(false);
 await expect(call('mcp.session.revoke',{sub:'human-user'})).rejects.toMatchObject({code:'not_found'});
 await expect(call('mcp.agent.onboard',{...grantBase,roles:['engineering','qa','product']})).rejects.toMatchObject({code:'conflict'});
 const revoke=await call('mcp.session.revoke',{sessionId});
 expect(revoke).toMatchObject({revoked:true,sessionId});
 expect((await rpc(f,'openid product.iterate')).status).toBe(401);
 await expect(call('mcp.grant.issue',{})).rejects.toMatchObject({code:'not_found'});
});
test('each enrolled scene advertises exactly its existing tool matrix; no scope expansion',async()=>{
 for(const scope of ['company.self_upgrade','product.iterate','product.ops'] as const) {
  const f=fixture(scope);await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...grantBase,scope,codeProjects:scope==='product.ops'?[]:grantBase.codeProjects},f.admin,'owner:fixture');
  const accepted=await rpc(f,'openid '+scope);
  expect(accepted.status).toBe(200);
  const body=await accepted.json() as {result:{tools:{name:string}[]}};
  expect(body.result.tools.map(x=>x.name).sort()).toEqual(MCP_SCOPE_TOOLS[scope].filter(x=>!x.startsWith('docs_')).sort());
  const other=scope==='product.ops'?'product.iterate':'product.ops';
  expect((await rpc(f,'openid '+other)).status).toBe(401);
 }
});
test('new cloud subject has no shared employee lease and sees only its approved landscape',async()=>{
 const f=fixture('product.iterate');await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',grantBase,f.admin,'owner:fixture');
 installLandscapeSource(()=>({version:1,updatedAt:'synthetic',rules:[],
  hosts:[{id:'host01',kind:'vps',address:'outside-address-fixture',baselineUnits:[]}],
  repos:[{id:'prod-repo',github:'fixture/prod',project:'iteration_verify',localPath:'/private/path',purpose:'fixture',status:'active'},
         {id:'outside-repo',github:'fixture/outside',project:'outside',purpose:'outside-project-fixture',status:'active'}],
  services:[{id:'prod-svc',repo:'prod-repo',host:'host01',kind:'systemd',unit:'prod.service',deploy:'private-command',rollback:'fixture',status:'active',verified:true},
            {id:'outside-svc',repo:'outside-repo',host:'host01',kind:'systemd',unit:'outside.service',deploy:'fixture',rollback:'fixture',status:'active',verified:true}]}));
 try{
  const response=await rpc(f,'openid product.iterate',undefined,'tools/call',{name:'company_landscape',arguments:{}});
  const body=await response.json() as any;
  expect(response.status).toBe(200);expect(body.result.isError).not.toBe(true);
  const raw=JSON.stringify(body);
  expect(raw.includes('prod-repo')).toBe(true);
  for(const forbidden of ['outside-repo','outside-project-fixture','outside-address-fixture','/private/path','private-command','outside-svc'])expect(raw.includes(forbidden)).toBe(false);
  const shared=await rpc(f,'openid product.iterate',undefined,'tools/call',{name:'task_current',arguments:{}});
  expect((await shared.json() as any).result.isError).toBe(true);
 }finally{installLandscapeSource(undefined);}
});
test('registration failure, substituted human identity, missing project and invalid ops code fail before login issuance',async()=>{
 for(const mode of ['write','human','project','ops']) {
  const f=fixture();
  const input=mode==='project'?{...grantBase,projects:['unknown'],codeProjects:[]}:mode==='ops'?{...grantBase,scope:'product.ops'}:grantBase;
  if(mode==='write')f.failWrite();if(mode==='human')f.human();
  await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',input,f.admin,'owner:fixture')).rejects.toBeDefined();
  expect(f.paths.some(x=>x.endsWith('/login-links'))).toBe(false);
 }
});
test('same-head IdP logout is online-checked, outage fail-closed; legacy unrelated remains compatible',async()=>{
 const f=fixture('product.iterate');await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',grantBase,f.admin,'owner:fixture');
 f.outage();
 expect((await rpc(f,'openid product.iterate')).status).toBe(401);
 expect(await mcpAccessActive('https://o.fixture.invalid',undefined,'fixture-only')).toBe(false);
 const key=await keyFixture();
 const legacy=await signToken(key,{sub:'existing-legacy',scope:'openid company.work'},{audience:origin+'/api/mcp'});
 const cfg={...testConfig(),gateway:{clientId:'fixture',clientSecret:'fixture-secret'}};
 const reply=await handleCompanyMcp(new Request(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+legacy,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}),{cfg,sessions:fakeSessions(f.db),keys:key.keys,fetch:f.fetcher});
 expect(reply.status).toBe(200);
});
test('owner hard lock preserved: disable cannot be re-enabled by repeat enrollment',async()=>{
 const f=fixture('product.iterate');await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',grantBase,f.admin,'owner:fixture');
 await mcpPrincipalUpsert(f.db,{sub,label:'fixture',providers:['cloud-agent'],enabled:false});
 expect(f.principals()[0]?.cloudAgent?.identityKey).toBe(id);
 await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',grantBase,f.admin,'owner:fixture')).rejects.toMatchObject({code:'conflict'});
 expect((await rpc(f,'openid product.iterate')).status).toBe(401);
});
test('real sck owner subprocess -> authenticated host HTTP -> shared IdP enrollment/list/revoke, unauthorized and retired fail closed',async()=>{
 installNodeHost();
 const f=fixture('product.iterate'), home=mkdtempSync(join(tmpdir(),'mcp-agent-cli-'));roots.push(home);
 const handler=createOwnerHttp({home,mcpAgent:f.admin,company:async()=>({db:{db:f.db},core:{},opsRepo:'/fixture'}) as never});
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:handler});
 try {
   writeFileSync(join(home,'private/service.env'),'SCK_PREVIEW_PORT='+server.port+'\n');
   const cli=async(command:string,input:unknown)=>{
     const proc=Bun.spawn(['sh',resolve(import.meta.dir,'../../scripts/sck.sh'),'owner',command,JSON.stringify(input)],
       {env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:home,SCK_SERVICE_HOME:home},stdout:'pipe',stderr:'pipe'});
     const [raw,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);return {body:JSON.parse(raw),err,code};
   };
   const onboard=await cli('mcp.agent.onboard',grantBase);
   expect(onboard.code).toBe(0);expect(onboard.body.loginUrl===fixtureLink).toBe(true);
   expect(onboard.err.includes(fixtureCode)).toBe(false);
   const list=await cli('mcp.session.list',{});expect(list.code).toBe(0);expect(list.body.sessions).toHaveLength(1);
   const revoked=await cli('mcp.session.revoke',{sub});expect(revoked.code).toBe(0);expect(revoked.body.revoked).toBe(true);
   expect((await rpc(f,'openid product.iterate')).status).toBe(401);
   expect((await cli('mcp.grant.issue',{})).code).toBe(1);
   expect((await fetch('http://127.0.0.1:'+server.port+'/api/owner/mcp.session.list',{method:'POST',body:'{}'})).status).toBe(401);
 }finally{server.stop(true);}
});
test('actual Worker HTTP metadata and retired static paths: no config at retirement, no echo or OAuth challenge',async()=>{
 const meta=await worker.fetch(new Request(origin+'/.well-known/oauth-protected-resource/api/mcp'),testEnv());
 expect(await meta.json()).toMatchObject({resource:origin+'/api/mcp',scopes_supported:['openid','company.work','company.self_upgrade','product.iterate','product.ops']});
 for(const path of ['/api/mcp/g','/api/mcp/g/','/api/mcp/g/'+fixtureCode,'/api/mcp/g/'+fixtureCode+'/extra']) {
  const result=await worker.fetch(new Request(origin+path,{method:'POST',body:'{}'}),{} as never);
  expect(result.status).toBe(410);expect(result.headers.get('referrer-policy')).toBe('no-referrer');expect((await result.text()).includes(fixtureCode)).toBe(false);
 }
});

test('explicit dual identity survives persisted enrollment and rejects cross-identity reissue',async()=>{
 const c=fixture();
 const request={...grantBase,identity:'coordinator'};
 const result=await mcpAgentOwnerCommand(c.db,'mcp.agent.onboard',request,c.admin,'owner:fixture') as any;
 expect(result.permissions.identity).toBe('coordinator');
 expect(c.principals()[0]?.cloudAgent?.identity).toBe('coordinator');
 expect(c.principals()[0]?.providers).toEqual(['company-coordinator']);
 const reissued=await mcpAgentOwnerCommand(c.db,'mcp.agent.onboard',grantBase,c.admin,'owner:fixture') as any;
 expect(reissued.permissions.identity).toBe('coordinator');
 await expect(mcpAgentOwnerCommand(c.db,'mcp.agent.onboard',{...request,identity:'executor'},c.admin,'owner:fixture')).rejects.toMatchObject({code:'conflict'});
 await expect(mcpPrincipalUpsert(c.db,{sub,label:'fixture',providers:['cloud-agent'],enabled:true})).rejects.toMatchObject({code:'conflict'});
 const executor=fixture();
 const e={...grantBase,identity:'executor',lanes:['testing','development']};
 await mcpAgentOwnerCommand(executor.db,'mcp.agent.onboard',e,executor.admin,'owner:fixture');
 expect(executor.principals()[0]?.cloudAgent?.lanes).toEqual(['development','testing']);
 expect(executor.principals()[0]?.providers).toEqual(['cloud-agent']);
 await expect(mcpAgentOwnerCommand(executor.db,'mcp.agent.onboard',{...e,lanes:['other']},executor.admin,'owner:fixture')).rejects.toMatchObject({code:'conflict'});
});
test('invalid explicit identities, role mismatch and invisible coordinator fail before issuance',async()=>{
 for(const extra of [{identity:'qa'},{identity:'coordinator',lanes:['engineering']},{identity:null},{identity:'executor',coordinatorSub:'other'},{identity:'executor',lanes:['bad lane']}]) {
  const f=fixture();
  await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...grantBase,...extra},f.admin,'owner:fixture')).rejects.toMatchObject({code:'invalid'});
  expect(f.paths).toHaveLength(0);
 }
});

test('executor enrollment can bind only an enabled same-tenant coordinator covering the project',async()=>{
 const base:McpPrincipal={sub:'dedicated-coordinator',providers:['company-coordinator'],label:'fixture',enabled:true,
   cloudAgent:{tenantId:tenant,scope:'product.iterate',identityKey:'existing-coord',identity:'coordinator'}};
 for(const wrong of [
  {...base,enabled:false},
  {...base,cloudAgent:{...base.cloudAgent!,tenantId:'other-tenant'}},
  {...base,cloudAgent:{...base.cloudAgent!,identity:'executor' as const}}
 ]) {
   const f=fixture();f.seedCoordinator(wrong,['iteration_verify']);
   await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...grantBase,identity:'executor',coordinatorSub:base.sub},f.admin,'owner:fixture')).rejects.toMatchObject({code:'invalid'});
   expect(f.paths).toHaveLength(0);
 }
 const missingProject=fixture();missingProject.seedCoordinator(base,['different_project']);
 await expect(mcpAgentOwnerCommand(missingProject.db,'mcp.agent.onboard',{...grantBase,identity:'executor',coordinatorSub:base.sub},missingProject.admin,'owner:fixture')).rejects.toMatchObject({code:'invalid'});
 const f=fixture();f.seedCoordinator(base,['iteration_verify']);
 const out=await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...grantBase,identity:'executor',coordinatorSub:base.sub,lanes:['testing']},f.admin,'owner:fixture') as any;
 expect(out.permissions).toMatchObject({identity:'executor',coordinatorSub:base.sub,lanes:['testing']});
 expect(f.principals().find(p=>p.sub===sub)?.cloudAgent?.coordinatorSub).toBe(base.sub);
});

test('fresh omitted identity defaults to executor even for self-upgrade, legacy reissue remains exact',async()=>{
 for (const scope of ['company.self_upgrade','product.iterate','product.ops'] as const) {
  const f=fixture();
  const requested={...grantBase,scope,codeProjects:scope==='product.ops'?[]:grantBase.codeProjects};
  const result=await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',requested,f.admin,'owner:fixture') as any;
  expect(result.permissions.identity).toBe('executor');
  expect(f.principals()[0]?.providers).toEqual(['cloud-agent']);
  expect(f.principals()[0]?.cloudAgent?.identity).toBe('executor');
  await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...requested,identity:'coordinator'},f.admin,'owner:fixture')).rejects.toMatchObject({code:'conflict'});
  const old=fixture(scope);
  const before=JSON.stringify(old.principals());
  const legacy=await mcpAgentOwnerCommand(old.db,'mcp.agent.onboard',requested,old.admin,'owner:fixture') as any;
  expect(legacy.permissions.identity).toBeUndefined();
  expect(JSON.stringify(old.principals())).toBe(before);
  await expect(mcpAgentOwnerCommand(old.db,'mcp.agent.onboard',{...requested,identity:'executor'},old.admin,'owner:fixture')).rejects.toMatchObject({code:'conflict'});
 }
});
test('omitted identity reissue preserves dedicated membership, lane and grants without expanding',async()=>{
 const f=fixture();
 f.seedCoordinator({sub:'dedicated',providers:['company-coordinator'],label:'fixture',enabled:true,
   cloudAgent:{identityKey:'dedicated-coord',tenantId:tenant,scope:'product.iterate',identity:'coordinator'}},['iteration_verify']);
 await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...grantBase,identity:'executor',coordinatorSub:'dedicated',lanes:['testing']},f.admin,'owner:fixture');
 const reissue={identityKey:id,scope:'product.iterate'};
 const result=await mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',reissue,f.admin,'owner:fixture') as any;
 expect(result.permissions).toMatchObject({identity:'executor',coordinatorSub:'dedicated',lanes:['testing'],projects:grantBase.projects,codeProjects:grantBase.codeProjects,roles:grantBase.roles});
 for(const changed of [{lanes:[]},{codeProjects:[]},{identity:'coordinator'},{roles:['product']},{projects:['unknown']},{coordinatorSub:'other'}]) {
   await expect(mcpAgentOwnerCommand(f.db,'mcp.agent.onboard',{...reissue,...changed},f.admin,'owner:fixture')).rejects.toBeDefined();
 }
});
