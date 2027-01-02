import {legacyOwnerTask} from './fixtures/legacy-owner-task.ts';
/** Real fork + real HTTP /api/cmd + actual sck owner CLI. IdP is a synthetic protocol fixture, not production. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {RecordId} from 'surrealdb';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {createOwnerHttp} from '../../src/runner/owner-http.ts';
import {mcpPrincipalsOf,MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {registeredPaseoSessions,observePaseoSession} from '../../src/dual-roster.ts';
import worker from '../src/worker.ts';
import type {Env} from '../src/env.ts';

const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
const issuer='https://cloud-agent-idp.fixture.invalid/t/company', tenant='fixture-company';
const toggleId='cloud-agent-toggle-fixture';
const key='cloud-agent-fork-fixture', sub='cloud-agent-sub-fixture', session='cloud-agent-session-fixture', sibling='cloud-agent-sibling-fixture';
const dualKey='cloud-agent-dual-fixture',dualSub='cloud-agent-dual-fixture-sub';
const freshKey='fresh-omitted-fixture',freshSub='fresh-omitted-fixture-sub';
const managedKey='managed-executor-fixture',managedSub='managed-executor-fixture-sub';
const wakeExec='stage3b-wake-executor-fixture',wakeCoord='stage3b-wake-coordinator-fixture',wakeOther='post-retirement-other-fixture';
const slowKey='slow-executor-fixture',slowSub='slow-executor-fixture-sub';
let delayedProvision:{entered:()=>void;wait:Promise<void>}|undefined;
let failManagedProvision=false;
const secret='y'.repeat(43); // synthetic only, never printed
const link='https://auth.maplayer.top/api/agent-login?code='+secret;
const ownerInput={identityKey:key,scope:'product.iterate',projects:['prod'],roles:['engineering','qa'],codeProjects:['prod']};
let db:CompanyDatabase, dir:string, proc:ReturnType<typeof Bun.spawn>, jwks:ReturnType<typeof Bun.serve>, gateway:ReturnType<typeof Bun.serve>, local:ReturnType<typeof Bun.serve>, priv:CryptoKey;
let originalFetch:typeof fetch, minted=0, failSessionRevoke=false, failedAllRevoke=false;
const tokenSessions=new Map<string,string>(), revokedSessions=new Set<string>();
let origin:string;
const rootPass='sck-cloud-agent-fork-fixture-only';
const fixtureFetch=async(input:RequestInfo|URL,init?:RequestInit):Promise<Response>=>{
 const req=new Request(input,init), url=new URL(req.url);
 if(url.hostname!=='cloud-agent-idp.fixture.invalid')return originalFetch(input,init);
 if(url.pathname.endsWith('/introspect')){
  const raw=(await req.formData()).get('token'); const sid=tokenSessions.get(String(raw));
  return Response.json(sid ? (revokedSessions.has(sid)?{active:false}:{active:true,session_id:sid}) : {active:true});
 }
 if(url.pathname.endsWith('/agent-identities')){
  const identityKey=(await req.json() as {identity_key:string}).identity_key;
  if(identityKey===slowKey&&delayedProvision){delayedProvision.entered();await delayedProvision.wait;}
  if(failManagedProvision&&identityKey===managedKey)return Response.json({error:'fixture-upstream'},{status:503});
  const userSub=[wakeExec,wakeCoord,wakeOther,toggleId].includes(identityKey)?identityKey:identityKey===dualKey?dualSub:identityKey===freshKey?freshSub:identityKey===managedKey?managedSub:identityKey===slowKey?slowSub:sub;
  return Response.json({identity_key:identityKey,user:{id:userSub,user_id:userSub,identity_key:identityKey,tenant_id:tenant,kind:'agent',status:'active'}},{status:201});
 }
 if(url.pathname.endsWith('/login-links')){minted++;const userSub=[wakeExec,wakeCoord,wakeOther,toggleId].find(k=>url.pathname.includes('/'+k+'/'))??(url.pathname.includes('/'+dualKey+'/')?dualSub:url.pathname.includes('/'+freshKey+'/')?freshSub:url.pathname.includes('/'+managedKey+'/')?managedSub:sub);return Response.json({grant_id:'fixture-grant',user_id:userSub,login_url:link,expires_at:new Date(Date.now()+600000).toISOString(),expires_in:600},{status:201});}
 const view=(sid:string)=>({session_id:sid,user_id:sid.startsWith('fixture-coord-')?dualSub:sid.startsWith('fixture-managed-')?managedSub:sub,tenant_id:tenant,status:revokedSessions.has(sid)?'revoked':'active',created_at:'2026-12-28T12:00:00Z',expires_at:'2027-03-28T12:00:00Z'});
 if(url.pathname.endsWith('/sessions'))return Response.json({sessions:[session,sibling].filter(sid=>!revokedSessions.has(sid)).map(view)});
 for(const sid of [session,sibling,'fixture-coord-active','fixture-coord-sibling','fixture-managed-active','fixture-managed-revoke']) {
  if(url.pathname.endsWith('/sessions/'+sid))return Response.json({session:view(sid)});
  if(url.pathname.endsWith('/sessions/'+sid+'/revoke')){
   if(failSessionRevoke)return Response.json({error:'fixture_upstream_failure'},{status:503});
   revokedSessions.add(sid);return Response.json({revoked:true,session_id:sid,refresh_tokens_revoked:1,access_tokens_revoked:1});
  }
 }
 if(url.pathname.endsWith('/revoke-all')){
  if(failedAllRevoke)return Response.json({error:'fixture_upstream_failure'},{status:503});
  if(url.pathname.includes('/'+toggleId+'/')){
    revokedSessions.add('toggle-session-a');revokedSessions.add('toggle-session-b');
    return Response.json({revoked:true,user_id:toggleId,sessions_revoked:2});
  }
  revokedSessions.add(session);revokedSessions.add(sibling);return Response.json({revoked:true,user_id:sub,sessions_revoked:2,refresh_tokens_revoked:2,access_tokens_revoked:2});
 }
 return new Response('fixture route not found',{status:404});
};
async function token(subject:string,scope:string,owner=false,sid:string|null=session,path='/api/mcp') {
 const result=await new SignJWT({sub:subject,scope,ac:owner?'owner':'agent',rl:owner?['Owner']:[],ns:'mcp_agent_fixture',db:'main',client_id:'fixture-client'})
 .setProtectedHeader({alg:'RS256',kid:'fixture-key'}).setIssuer(issuer).setAudience(owner?'company':origin+path).setIssuedAt().setJti(crypto.randomUUID()).setExpirationTime('15m').sign(priv);
 if(!owner && sid)tokenSessions.set(result,sid);return result;
}
beforeAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 installNodeHost();dir=mkdtempSync(join(tmpdir(),'mcp-agent-fork-'));
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});const port=probe.port!;probe.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',rootPass,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;
 for(let i=0;i<250;i++) {try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
 if(!ready)throw new Error('fixture fork unavailable');
 db=new CompanyDatabase({url:'ws://127.0.0.1:'+port+'/rpc',rootUser:'root',rootPassword:rootPass,namespace:'mcp_agent_fixture',database:'main'});
 await db.connect();await db.db.use({namespace:'mcp_agent_fixture',database:'main'});await db.bootstrap();
 await db.db.query("UPSERT ONLY $p CONTENT { name: 'prod', repo_path:'fixture/prod', default_branch:'main', release:'fixture', rollback:'fixture', red_lines:[], runbooks:[] };",{p:new RecordId('project','prod')});
 const keys=await generateKeyPair('RS256',{extractable:true});priv=keys.privateKey;
 const jwk={...await exportJWK(keys.publicKey),kid:'fixture-key',alg:'RS256',use:'sig'};
 jwks=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>Response.json({keys:[jwk]})});
 originalFetch=globalThis.fetch;globalThis.fetch=fixtureFetch as typeof fetch;
 const env={ASSETS:{fetch:async()=>new Response('asset')},IDP_ISSUER:issuer,IDP_JWKS_URL:'http://127.0.0.1:'+jwks.port+'/jwks.json',
  IDP_TENANT_ID:tenant,IDP_ADMIN_TOKEN:'fixture-admin-only',CONSOLE_CLIENT_ID:'fixture-console',GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-value',
  COMPANY_DB_URL:'ws://127.0.0.1:'+port+'/rpc',COMPANY_NS:'mcp_agent_fixture',COMPANY_DB:'main',DEV_DB_ROOT_USER:'root',DEV_DB_ROOT_PASS:rootPass,OWNER_SUBJECTS:'fixture-owner'} as Env;
 gateway=Bun.serve({hostname:'127.0.0.1',port:0,fetch:req=>worker.fetch(req,env)});origin='http://127.0.0.1:'+gateway.port;
 local=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createOwnerHttp({home:dir,mcpAgent:{adminBase:new URL(issuer).origin,tenantId:tenant,adminToken:'fixture-admin-only',fetch:fixtureFetch as typeof fetch},company:async()=>({db,core:{},opsRepo:'/fixture'}) as never})});
 writeFileSync(join(dir,'private/service.env'),'SCK_PREVIEW_PORT='+local.port+'\n');
},90000);
afterAll(async()=>{
 if(process.env.RUN_COORDINATION_FORK_TESTS!=='1')return;
 if(originalFetch)globalThis.fetch=originalFetch;
 gateway?.stop(true);local?.stop(true);jwks?.stop(true);await db?.close().catch(()=>undefined);proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});
});
async function cloud(command:string,input:unknown,subject='fixture-owner'){
 const auth=await token(subject,'openid',true);
 const response=await fetch(origin+'/api/cmd',{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:JSON.stringify({command,input})});
 return {status:response.status,body:await response.json() as any};
}
async function cli(command:string,input:unknown) {
 const child=Bun.spawn(['sh',resolve(import.meta.dir,'../../scripts/sck.sh'),'owner',command,JSON.stringify(input)],{env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:dir,SCK_SERVICE_HOME:dir},stdout:'pipe',stderr:'pipe'});
 const [raw,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 return {code,body:JSON.parse(raw),leak:err.includes(secret)};
}
async function rpc(auth:string,method:string,params?:unknown,path='/api/mcp'){
 const response=await fetch(origin+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
 return {status:response.status,body:await response.json() as any};
}
run('real DB+HTTP cloud and CLI enrollment/reissue/list/revoke, same credential next request401, no plaintext database',async()=>{
 await db.db.query('UPSERT ONLY $r SET principals=$p; CREATE ONLY $g CONTENT $grant;', {
  r:MCP_PRINCIPALS_RECORD,p:[{sub,providers:['cloud-agent'],label:key,enabled:true,cloudAgent:{identityKey:key,tenantId:tenant,scope:'product.iterate'}}],
  g:coordinationRecord('grant',sub),grant:{subject:sub,enabled:true,projects:ownerInput.projects,tasks:[],roles:ownerInput.roles,codeProjects:ownerInput.codeProjects},
 });
 const denied=await cloud('mcp.agent.onboard',ownerInput,'not-owner');expect(denied.status).toBe(403);expect(minted).toBe(0);
 const first=await cloud('mcp.agent.onboard',ownerInput);
 expect(first.status).toBe(200);expect(first.body.result.loginUrl===link).toBe(true);
 const second=await cli('mcp.agent.onboard',ownerInput);
 expect(second.code).toBe(0);expect(second.body.loginUrl===link).toBe(true);expect(second.leak).toBe(false);expect(minted).toBe(2);
 const principal=(await mcpPrincipalsOf(db.db)).find(p=>p.sub===sub);expect(principal?.cloudAgent).toMatchObject({scope:'product.iterate',identityKey:key,tenantId:tenant});expect(principal?.cloudAgent?.identity).toBeUndefined();
 expect(await db.db.select(coordinationRecord('grant',sub))).toMatchObject({enabled:true,projects:['prod'],codeProjects:['prod']});
 const auth=await token(sub,'openid product.iterate');
 const list=await rpc(auth,'tools/list');expect(list.status).toBe(200);
 expect(list.body.result.tools.map((x:any)=>x.name)).toContain('repo_access');expect(list.body.result.tools.map((x:any)=>x.name)).not.toContain('coordination_create');
 const cross=await rpc(auth,'tools/call',{name:'repo_access',arguments:{project:'outside'}});
 expect(cross.status).toBe(200);expect(cross.body.result.isError).toBe(true);
 expect(JSON.stringify(cross.body).includes('forbidden')).toBe(true);
 const wrong=await rpc(await token(sub,'openid product.ops'),'tools/list');expect(wrong.status).toBe(401);
 expect((await cloud('mcp.session.list',{})).body.result.sessions).toHaveLength(2);
 expect((await cli('mcp.session.list',{})).body.sessions).toHaveLength(2);
 const siblingAuth=await token(sub,'openid product.iterate',false,sibling);
 expect((await rpc(siblingAuth,'tools/list')).status).toBe(200);
 expect((await rpc(await token(sub,'openid product.iterate',false,null),'tools/list')).status).toBe(401);
 // Only the single-session revoke POST fails. Introspection still returns active+session_id for both.
 failSessionRevoke=true;
 expect((await cloud('mcp.session.revoke',{sessionId:session})).status).toBe(502);
 expect((await rpc(auth,'tools/list')).status).toBe(401);
 expect((await rpc(siblingAuth,'tools/list')).status).toBe(200);
 const pending=await cloud('mcp.session.list',{sub});
 expect(pending.body.result.sessions.find((x:any)=>x.sessionId===session).localAccessBlocked).toBe(true);
 expect(pending.body.result.sessions.find((x:any)=>x.sessionId===sibling).localAccessBlocked).toBe(false);
 failSessionRevoke=false;
 expect((await cloud('mcp.session.revoke',{sessionId:session})).body.result.revoked).toBe(true);
 expect((await rpc(auth,'tools/list')).status).toBe(401);
 expect((await rpc(siblingAuth,'tools/list')).status).toBe(200);
 failedAllRevoke=true;
 expect((await cli('mcp.session.revoke',{sub})).code).toBe(1);
 expect((await rpc(siblingAuth,'tools/list')).status).toBe(401);
 expect((await cloud('mcp.agent.onboard',ownerInput)).status).toBe(403);
 failedAllRevoke=false;
 expect((await cli('mcp.session.revoke',{sub})).body.revoked).toBe(true);
 expect((await cloud('mcp.grant.issue',{})).status).toBe(404);
 expect((await fetch(origin+'/api/mcp/g/'+secret,{method:'POST',body:'{}'})).status).toBe(410);
 const dbState=await db.db.query('SELECT * FROM company_meta; SELECT * FROM ops_audit;');
 expect(JSON.stringify(dbState).includes(secret)).toBe(false);
},60000);

run('real fork owner API and local CLI open coordinator task, append owner dialogue, replay immutable journal and guard non-owner',async()=>{
 const onboarding={...ownerInput,identity:'coordinator',identityKey:dualKey};
 const one={coordinator:onboarding,project:'prod',title:'dual fixture',message:'initial synthetic instruction',requestKey:'owner-dual-open-1'};
 const denied=await cloud('mcp.coordination.open',one,'not-owner');expect(denied.status).toBe(403);
 const opened=await cloud('mcp.coordination.open',one);
 expect(opened.status).toBe(200);expect(opened.body.result.permissions).toMatchObject({sub:dualSub,identity:'coordinator'});
 expect(opened.body.result.loginUrl===link).toBe(true);
 const taskId=opened.body.result.task.taskId;expect(typeof taskId).toBe('string');
 const openedAgain=await cloud('mcp.coordination.open',one);
 expect(openedAgain.body.error).toBeUndefined();expect(openedAgain.status).toBe(200);expect(openedAgain.body.result.task.taskId).toBe(taskId);
 const follow={coordinatorSub:dualSub,project:'prod',taskId,title:'dual fixture',message:'additional synthetic owner dialogue',requestKey:'owner-dual-dialogue-1'};
 const continued=await cli('mcp.coordination.open',follow);
 expect(continued.code).toBe(0);expect(continued.body.taskId).toBe(taskId);
 const query={coordinatorSub:dualSub,project:'prod',taskId,limit:1};
 const overview=await cloud('mcp.coordination.list',query);
 expect(overview.status).toBe(200);expect(overview.body.result.counts).toMatchObject({all:1,open:1});
 expect(overview.body.result.tasks[0]).toMatchObject({taskId,title:'dual fixture',state:'open',coordinatorSub:dualSub,latestAction:{action:'owner_message'}});
 expect(JSON.stringify(overview.body)).not.toContain(link);expect(JSON.stringify(overview.body)).not.toContain(follow.message);
 const localList=await cli('mcp.coordination.list',query);
 expect(localList.code).toBe(0);expect(localList.body.tasks.map((r:any)=>r.taskId)).toEqual([taskId]);
 expect((await cloud('mcp.coordination.list',query,'not-owner')).status).toBe(403);
 const unauth=await fetch(origin+'/api/cmd',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:'mcp.coordination.list',input:query})});
 expect(unauth.status).toBe(401);
 const list=await cloud('mcp.coordination.audit',query);
 expect(list.status).toBe(200);expect(list.body.result.events).toHaveLength(1);
 expect(list.body.result.events[0].message).toBe(one.message);
 const next=await cli('mcp.coordination.audit',{...query,after:list.body.result.nextCursor});
 expect(next.code).toBe(0);expect(next.body.events).toHaveLength(1);
 expect(next.body.events[0].message).toBe(follow.message);
 expect((await cloud('mcp.coordination.audit',query,'not-owner')).status).toBe(403);
 expect((await cloud('mcp.coordination.audit',{...query,project:'outside'})).body.result.events).toEqual([]);
 const wrong=await cli('mcp.coordination.open',{...follow,project:'outside',requestKey:'owner-dual-outside'});
 expect(wrong.code).toBe(1);
 const state=await db.db.query('SELECT * FROM company_meta; SELECT * FROM ops_audit; SELECT * FROM audit;');
 expect(JSON.stringify(state).includes(secret)).toBe(false);
},60000);

run('fresh real fork default executor and omission reissue of existing coordinator preserve identities',async()=>{
 const fresh=await cloud('mcp.agent.onboard',{...ownerInput,identityKey:freshKey,scope:'company.self_upgrade'});
 expect(fresh.status).toBe(200);expect(fresh.body.result.permissions).toMatchObject({sub:freshSub,identity:'executor'});
 const stored=(await mcpPrincipalsOf(db.db)).find(p=>p.sub===freshSub);
 expect(stored?.cloudAgent?.identity).toBe('executor');expect(stored?.providers).toEqual(['cloud-agent']);
 const coord=await cli('mcp.agent.onboard',{identityKey:dualKey,scope:'product.iterate'});
 expect(coord.code).toBe(0);expect(coord.body.permissions).toMatchObject({sub:dualSub,identity:'coordinator',projects:['prod'],codeProjects:['prod']});
 expect((await cloud('mcp.agent.onboard',{...ownerInput,identityKey:freshKey,scope:'company.self_upgrade',identity:'coordinator'})).status).toBe(409);
},60000);

run('owner CLI and cloud update live scenes, explicit delegation and executor management with immutable audit',async()=>{
 const coordAuth=await token(dualSub,'openid company.work company.self_upgrade product.iterate product.ops',false,'fixture-coord-active');
 const rpcList=async(auth:string,path='/api/mcp')=>{const r=await rpc(auth,'tools/list',{},path);expect(r.status).toBe(200);return r.body.result.tools.map((x:any)=>x.name) as string[];};
 const manage=async(auth:string,args:unknown)=>rpc(auth,'tools/call',{name:'executor_manage',arguments:args});
 const ok=(r:{status:number;body:any})=>{expect(r.status).toBe(200);expect(r.body.error).toBeUndefined();expect(r.body.result.isError).not.toBe(true);return r.body.result.structuredContent;};
 const bad=(r:{status:number;body:any})=>expect(r.status!==200||r.body.error!==undefined||r.body.result?.isError===true).toBe(true);
 expect(await rpcList(coordAuth)).not.toContain('executor_manage');
 bad(await manage(coordAuth,{action:'inspect',sub:freshSub}));
 const roles=['engineering','qa'],projects=['prod'];
 await db.db.query("UPSERT ONLY $p CONTENT {name:'extra',repo_path:'fixture/extra',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project','extra')});
 const cap={scenes:{'product.iterate':{projects,roles,codeProjects:projects,lanes:['lane-a']},'product.ops':{projects:['prod','extra'],roles,codeProjects:[],lanes:['lane-a']}}};
 const patch={sub:dualSub,requestKey:'delegate-once',expectedRevision:0,executorDelegation:cap};
 expect((await cloud('mcp.agent.update',patch,'not-owner')).status).toBe(403);
 const set=await cli('mcp.agent.update',patch);
 expect(set.code).toBe(0);expect(set.body.permissions.revision).toBe(1);
 expect((await cli('mcp.agent.update',patch)).body.replayed).toBe(true);
 expect((await cloud('mcp.agent.update',{sub:dualSub,action:'inspect'})).body.result.permissions.revision).toBe(1);
 expect(await rpcList(coordAuth)).toContain('executor_manage');
 bad(await manage(coordAuth,{action:'inspect',sub:dualSub}));
 bad(await manage(coordAuth,{action:'inspect',sub:'fixture-owner'}));
 bad(await manage(coordAuth,{action:'inspect',sub:secret}));
 bad(await manage(coordAuth,{action:'inspect',sub:dualSub,unexpected:'denied by schema'}));
 bad(await manage(coordAuth,{action:'inspect',sub:freshSub}));
 const base={action:'onboard',identityKey:managedKey,requestKey:'management-create-001',scope:'product.iterate',identity:'executor',projects,roles,codeProjects:projects,allowedScopes:['product.iterate','product.ops'],lanes:['lane-a']};
 bad(await manage(coordAuth,{...base,requestKey:'reject-coordinator',identity:'coordinator'}));
 bad(await manage(coordAuth,{...base,requestKey:'reject-project',projects:['outside'],codeProjects:[]}));
 bad(await manage(coordAuth,{...base,requestKey:'reject-lane',lanes:['lane-b']}));
 failManagedProvision=true;
 bad(await manage(coordAuth,{...base,requestKey:'provision-fails-001'}));
 expect((await mcpPrincipalsOf(db.db)).some(p=>p.sub===managedSub)).toBe(false);
 expect(await db.db.select(coordinationRecord('grant',managedSub))).toBeUndefined();
 failManagedProvision=false;
 const created=ok(await manage(coordAuth,base));expect(created.status).toBe('created');expect(created.permissions.sub).toBe(managedSub);expect(created.permissions.coordinatorSub).toBe(dualSub);expect(created.loginUrl===link).toBe(true);
 const replay=ok(await manage(coordAuth,base));expect(replay.replayed).toBe(true);expect(replay.loginUrl).toBeUndefined();
 const managedAuth=await token(managedSub,'openid company.work company.self_upgrade product.iterate product.ops',false,'fixture-managed-active');
 const opsAuth=await token(managedSub,'openid product.ops',false,'fixture-managed-active');
 const aliasAuth=await token(managedSub,'openid company.self_upgrade product.iterate product.ops',false,'fixture-managed-active','/api/mcp/product-ops');
 expect(await rpcList(managedAuth)).toContain('repo_access');
 expect(await rpcList(managedAuth)).not.toContain('executor_manage');
 expect(await rpcList(opsAuth)).not.toContain('repo_access');
 expect(await rpcList(aliasAuth,'/api/mcp/product-ops')).not.toContain('repo_access');
 expect((await rpc(managedAuth,'tools/list',{},'/api/mcp/product-ops')).status).toBe(401);
 const task=(await cloud('mcp.coordination.open',{coordinatorSub:dualSub,project:'prod',title:'permission fixture',message:'synthetic owner task',requestKey:'permission-fixture-task-001'})).body.result;
 await legacyOwnerTask(db.db,task.taskId);
 const dispatched=ok(await rpc(coordAuth,'tools/call',{name:'coordination_dispatch',arguments:{coordinatorId:task.coordinatorId,taskId:task.taskId,expectedVersion:task.version,action:'dispatch',message:'synthetic permission fixture',requestKey:'permission-fixture-dispatch',executorSub:managedSub,lane:'lane-a'}}));
 // Race a genuine HTTP claim against an owner session revoke. Either
 // order is legal, but after the revoke wins no old lease or session is usable.
 const revokedAuth=await token(managedSub,'openid product.iterate',false,'fixture-managed-revoke');
 const beforeFence=await db.db.select<any>(coordinationRecord('grant',managedSub));
 const coordinatorFence=await db.db.select<any>(coordinationRecord('grant',dualSub));
 const race=await Promise.all([rpc(revokedAuth,'tools/call',{name:'work_next',arguments:{claim:true}}),
   cloud('mcp.session.revoke',{sessionId:'fixture-managed-revoke'})]);
 expect(race[1].status).toBe(200);expect(race[1].body.result.revoked).toBe(true);
 expect((await rpc(revokedAuth,'tools/list')).status).toBe(401);
 const afterFence=await db.db.select<any>(coordinationRecord('grant',managedSub));
 expect(Number(afterFence?.dualFence??0)).toBeGreaterThan(Number(beforeFence?.dualFence??0));
 expect((await db.db.select<any>(coordinationRecord('grant',dualSub)))?.dualFence).toBe(coordinatorFence?.dualFence);
 const afterRace=await db.db.select<any>(new RecordId('company_meta','dual:task:'+task.taskId));
 expect(afterRace?.state).toBe('queued');expect(afterRace?.lease).toBeUndefined();
 const claimed=ok(await rpc(managedAuth,'tools/call',{name:'work_next',arguments:{claim:true}}));
 expect(claimed.next.taskId).toBe(task.taskId);
 expect(claimed.next.version).toBeGreaterThan(dispatched.version);
 // A real DB trigger forces the immutable update audit write to fail. The
 // authorization row and lease must remain unchanged; denial audit still works.
 await db.db.query("DEFINE EVENT permission_audit_fail ON TABLE audit WHEN $after.kind='agent_permission' AND $after.action='update' THEN { THROW 'synthetic audit write refused'; };");
 try{
   bad(await manage(coordAuth,{action:'update',sub:managedSub,requestKey:'audit-fails-001',expectedRevision:1,lanes:[]}));
   expect(await db.db.select(coordinationRecord('grant',managedSub))).toMatchObject({permissionRevision:1});
   expect(await db.db.select(new RecordId('company_meta','dual:task:'+task.taskId))).toMatchObject({state:'claimed'});
 }finally{await db.db.query('REMOVE EVENT permission_audit_fail ON TABLE audit;');}
 const shrink={action:'update',sub:managedSub,requestKey:'shrink-once',expectedRevision:1,defaultScope:'product.ops',allowedScopes:['product.ops'],codeProjects:[]};
 const shrunk=ok(await manage(coordAuth,shrink));expect(shrunk.permissions.revision).toBe(2);
 expect(await rpcList(managedAuth)).not.toContain('repo_access');
 const released=await db.db.select<any>(new RecordId('company_meta','dual:task:'+task.taskId));
 expect(released?.state).toBe('queued');expect(released?.lease).toBeUndefined();
 bad(await rpc(managedAuth,'tools/call',{name:'task_submit',arguments:{taskId:task.taskId,leaseId:claimed.next.leaseId,requestKey:'old-lease-submit',reportMarkdown:'synthetic stale report'}}));

 expect((await rpc(await token(managedSub,'openid product.iterate',false,'fixture-managed-active'),'tools/list')).status).toBe(401);
 bad(await manage(coordAuth,{...shrink,requestKey:'stale-revision'}));
 const noopInput={action:'update',sub:managedSub,requestKey:'noop-update',expectedRevision:2};
 const both=await Promise.all([manage(coordAuth,noopInput),manage(coordAuth,noopInput)]);
 expect(both.some(r=>r.status===200&&!r.body.error&&!r.body.result.isError)).toBe(true);
 const noop=ok(await manage(coordAuth,noopInput));
 expect(noop.status).toBe('unchanged');expect(noop.permissions.revision).toBe(2);
 const extra=ok(await manage(coordAuth,{action:'update',sub:managedSub,requestKey:'explicit-extra-project',expectedRevision:2,projects:['extra']}));
 expect(extra.permissions.projects).toEqual(['extra']);expect(extra.permissions.revision).toBe(3);
 expect(await db.db.select(coordinationRecord('grant',dualSub))).toMatchObject({projects:['prod']});
 const rejectedAlias=await token(managedSub,'openid product.iterate product.ops',false,'fixture-managed-active','/api/mcp/product-dev');
 expect((await rpc(rejectedAlias,'tools/list',{},'/api/mcp/product-dev')).status).toBe(401);
 expect((await cloud('mcp.agent.update',{sub:dualSub,requestKey:'coordinator-orphan-denied',identity:'executor'})).status).toBe(409);

 const deniedBefore=await cloud('mcp.agent.audit',{sub:managedSub,limit:1},'not-owner');expect(deniedBefore.status).toBe(403);
 const auditPage=await cloud('mcp.agent.audit',{sub:managedSub,limit:1});expect(auditPage.status).toBe(200);expect(auditPage.body.result.events).toHaveLength(1);
 const page2=await cli('mcp.agent.audit',{sub:managedSub,after:auditPage.body.result.nextCursor,limit:100});expect(page2.code).toBe(0);
 expect(page2.body.events.some((x:any)=>x.action==='update'&&x.before?.revision===1&&x.after?.revision===2)).toBe(true);
 expect(page2.body.events.some((x:any)=>x.outcome==='denied'||x.outcome==='error')).toBe(true);
 // During external enrollment a same-sub sibling must stay active, but the
 // revoked coordinator session cannot authorize the later local commit.
 let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(r=>{entered=r;}),hold=new Promise<void>(r=>{release=r;});
 delayedProvision={entered,wait:hold};
 const inflight=manage(coordAuth,{...base,identityKey:slowKey,requestKey:'revoke-during-enrollment'});
 const siblingAuth=await token(dualSub,'openid product.iterate',false,'fixture-coord-sibling');
 try{
   await Promise.race([started,Bun.sleep(4000).then(()=>{throw new Error('fixture provider did not start');})]);
   const beforeRevoke=await db.db.select<any>(coordinationRecord('grant',dualSub));
   const verdict=await cloud('mcp.session.revoke',{sessionId:'fixture-coord-active'});
   expect(verdict.status).toBe(200);expect(verdict.body.result.revoked).toBe(true);
   expect(Number((await db.db.select<any>(coordinationRecord('grant',dualSub)))?.dualFence??0)).toBeGreaterThan(Number(beforeRevoke?.dualFence??0));
 }finally{release();delayedProvision=undefined;}
 bad(await inflight);
 expect((await mcpPrincipalsOf(db.db)).some(p=>p.sub===slowSub)).toBe(false);
 expect(await db.db.select(coordinationRecord('grant',slowSub))).toBeUndefined();
 expect((await rpc(coordAuth,'tools/list')).status).toBe(401);
 expect(await rpcList(siblingAuth)).toContain('executor_manage');
 const revoked=await cloud('mcp.agent.update',{identityKey:dualKey,requestKey:'remove-delegation-1',expectedRevision:1,executorDelegation:null});
 expect(revoked.status).toBe(200);expect(await rpcList(siblingAuth)).not.toContain('executor_manage');
 bad(await manage(siblingAuth,{action:'inspect',sub:managedSub}));
 const state=await db.db.query('SELECT * FROM company_meta; SELECT * FROM ops_audit; SELECT * FROM audit;');
 expect(JSON.stringify(state).includes(secret)).toBe(false);
},90000);


run('owner wake channel: real fork + cloud /api/cmd + sck owner + dedicated coordinator MCP; no raw delivery addresses in views, receipts or audit',async()=>{
 const marker='credential-like-fixture-private-path',alias='SYNTH_WAKE_FIXTURE';
 const hook={kind:'webhook',url:'https://wake.example.org/'+marker+'?binding=synthetic-only',authHeaderSecretRef:alias} as const;
 const safe={kind:'webhook',configured:true,host:'wake.example.org'};
 const pull={kind:'pull_only'} as const;
 const bridge={kind:'runner_web_bridge',adapter:'ego_browser',runnerId:'native:mac-native',spaceName:'test room',tabTitleIncludes:'test tab',urlPrefix:'https://example.org/isolated/'} as const;
 const coord={...ownerInput,identity:'coordinator',identityKey:wakeCoord};
 const executor={...ownerInput,identity:'executor',identityKey:wakeExec,coordinatorSub:wakeCoord};
 expect((await cloud('mcp.agent.onboard',{...coord,wakeChannel:null})).status).toBe(400);
 expect((await cloud('mcp.agent.onboard',coord)).status).toBe(200);
 expect((await cli('mcp.agent.update',{sub:wakeCoord,wakeChannel:null,requestKey:'no-coordinator-wake'})).code).toBe(1);
 expect((await cloud('mcp.agent.update',{sub:wakeCoord,requestKey:'allow-fixture-only',expectedRevision:0,
   executorDelegation:{scenes:{'product.iterate':{projects:ownerInput.projects,roles:ownerInput.roles,codeProjects:ownerInput.codeProjects,lanes:[]}}}})).status).toBe(200);
 const opened=await cli('mcp.agent.onboard',{...executor,wakeChannel:hook});
 expect(opened.code).toBe(0);expect(opened.body.permissions.wakeChannel).toEqual(safe);
 const inspect=async()=> (await cloud('mcp.agent.update',{sub:wakeExec,action:'inspect'})).body.result.permissions;
 expect((await inspect()).wakeChannel).toEqual(safe);
 const directory=await cli('mcp.principal.list',{});
 expect(directory.code).toBe(0);expect(directory.body.principals.find((p:any)=>p.sub===wakeExec).cloudAgent.wakeChannel).toEqual(safe);
 const outsider=await cloud('mcp.agent.update',{sub:wakeExec,requestKey:'unauthorized-wake-change',wakeChannel:null},'not-owner');
 expect(outsider.status).toBe(403);
 const live=()=>mcpPrincipalsOf(db.db).then(ps=>ps.find(p=>p.sub===wakeExec)?.cloudAgent);
 expect((await live())?.wakeChannel).toEqual(hook);
 const coordAuth=await token(wakeCoord,'openid product.iterate',false,'fixture-wake-owner');
 const manage=async(args:unknown)=>rpc(coordAuth,'tools/call',{name:'executor_manage',arguments:args});
 const view=await manage({action:'inspect',sub:wakeExec});
 expect(view.body.result.structuredContent.permissions.wakeChannel).toEqual(safe);
 for(const action of ['onboard','update'])for(const wakeChannel of [null,bridge]){
  const res=await manage({action,sub:wakeExec,requestKey:'denied-wake-'+action,wakeChannel});
  expect(res.body.result.isError).toBe(true);expect(JSON.stringify(res.body.result)).toContain('forbidden');
 }
 const one={sub:wakeExec,requestKey:'change-destination-same-host',wakeChannel:{...hook,url:hook.url.replace(marker,marker+'-new')}};
 const result=await cloud('mcp.agent.update',one);
 expect(result.status).toBe(200);expect(result.body.result.permissions.wakeChannel).toEqual(safe);
 expect(result.body.result.status).toBe('updated');expect((await live())?.wakeChannel).toEqual(one.wakeChannel);
 expect((await cloud('mcp.agent.update',one)).body.result.replayed).toBe(true);
 // Neither the owner CLI nor the cloud management endpoint can write the retired type.
 const b=await cli('mcp.agent.update',{sub:wakeExec,requestKey:'retired-bridge-denied',wakeChannel:bridge});
 expect(b.code).toBe(1);expect(b.body.error).toContain('invalid');
 expect((await cloud('mcp.agent.update',{sub:wakeExec,requestKey:'retired-bridge-cloud',wakeChannel:bridge})).status).toBe(400);
 const mintBefore=minted;
 expect((await cloud('mcp.agent.onboard',{...executor,wakeChannel:bridge})).status).toBe(400);
 const rejectOnboard=await cli('mcp.agent.onboard',{...executor,wakeChannel:bridge});
 expect(rejectOnboard.code).toBe(1);expect(rejectOnboard.body.error).toContain('invalid');
 expect(minted).toBe(mintBefore);expect((await live())?.wakeChannel).toEqual(one.wakeChannel);
 // Only fixture DB writes may seed a legacy row. All live read and owner paths
 // must tolerate it without exposing selectors or mutating unrelated raw data.
 await db.db.query('UPDATE ONLY $record SET principals=principals.map(|$p| IF $p.sub=$sub {object::extend($p,{cloudAgent:object::extend($p.cloudAgent,{wakeChannel:$bridge})})} ELSE {$p});',{record:MCP_PRINCIPALS_RECORD,sub:wakeExec,bridge});
 const rawWake=async()=>{
   const row=await db.db.select<{principals:{sub:string;cloudAgent?:{wakeChannel?:unknown}}[]}>(MCP_PRINCIPALS_RECORD);
   return row?.principals.find(p=>p.sub===wakeExec)?.cloudAgent?.wakeChannel;
 };
 expect(await rawWake()).toEqual(bridge);expect((await live())?.wakeChannel).toEqual(pull);
 expect((await inspect()).wakeChannel).toEqual(pull);
 const legacyList=await cli('mcp.principal.list',{});
 expect(legacyList.code).toBe(0);expect(legacyList.body.principals.find((p:any)=>p.sub===wakeExec).cloudAgent.wakeChannel).toEqual(pull);
 const legacyView=await manage({action:'inspect',sub:wakeExec});
 expect(legacyView.body.result.structuredContent.permissions.wakeChannel).toEqual(pull);
 expect(await rawWake()).toEqual(bridge);
 const legacyExecAuth=await token(wakeExec,'openid product.iterate',false,'fixture-wake-exec');
 const next=await rpc(legacyExecAuth,'tools/call',{name:'work_next',arguments:{project:'prod',claim:false}});
 expect(next.status).toBe(200);expect(next.body.result.isError).not.toBe(true);
 expect(await rawWake()).toEqual(bridge);

 const unrelated=await cloud('mcp.agent.onboard',{...ownerInput,identity:'executor',identityKey:wakeOther});
 expect(unrelated.status).toBe(200);expect(await rawWake()).toEqual(bridge);
 const legacyUpsert=await cli('mcp.principal.set',{sub:'separate-legacy-fixture',providers:['cloud-agent'],label:'synthetic',enabled:true});
 expect(legacyUpsert.code).toBe(0);expect(await rawWake()).toEqual(bridge);
 // Explicit null via owner reissue clears only this retired row and leaves the
 // historical immutable audit entries intact.
 const clear=await cloud('mcp.agent.onboard',{...executor,wakeChannel:null});
 expect(clear.status).toBe(200);expect(clear.body.result.permissions.wakeChannel).toEqual(pull);
 expect((await inspect()).wakeChannel).toEqual(pull);expect(await rawWake()).toBeUndefined();
 const audit=await db.db.query("SELECT * FROM ops_audit; SELECT * FROM audit WHERE targetSub=$sub; SELECT * FROM company_meta WHERE kind='agent_permission_receipt';",{sub:wakeExec});
 const all=JSON.stringify([opened.body,view.body,result.body,audit]);
 expect(all).not.toContain(marker);expect(all).not.toContain(alias);
 expect(all).not.toContain('binding=synthetic-only');
},60000);

run('名册命令真实 HTTP 和 sck owner CLI 双端互通，未确认/撤登后均不暴露，非老板确实 403',async()=>{
 const sessionId='paseo:'+crypto.randomUUID(),runnerId='mac-synthetic-roster';
 const args={sessionId,runnerId,enabled:true,projects:['prod'],scopes:['product.iterate'],title:'隔离测试会话'};
 try {
   for(const name of ['list','register','force_release','set_draining']){
     const denied=await cloud('mcp.session_roster.'+name,name==='register'?args:name==='list'?{}:{sessionId},'not-owner');
     expect(denied.status).toBe(403);
   }
   const put=await cli('mcp.session_roster.register',args);
   expect(put.code).toBe(0);expect(put.body).toMatchObject({sessionId,registrationRevision:1,enabled:true});
   expect((await cloud('mcp.session_roster.register',args)).body.result).toMatchObject({registrationRevision:1,changed:false});
   const initial=await cloud('mcp.session_roster.list',{});
   expect(initial.status).toBe(200);expect(initial.body.result.sessions.some((s:any)=>s.sessionId===sessionId)).toBe(false);
   const registered=(await registeredPaseoSessions(db.db,runnerId)).find(r=>r.sessionId===sessionId);
   expect(registered).toBeDefined();
   await observePaseoSession(db.db,runnerId,registered!,{archived:false,online:true,status:'ready',provider:'synthetic',pendingCount:0});
   const drain=await cloud('mcp.session_roster.set_draining',{sessionId,draining:true,drainReason:'quota_low'});
   expect(drain.status).toBe(200);expect(drain.body.result).toMatchObject({sessionId,draining:true,changed:true});
   const cliList=await cli('mcp.session_roster.list',{});
   expect(cliList.code).toBe(0);
   expect(cliList.body.sessions.find((s:any)=>s.sessionId===sessionId)).toMatchObject({kind:'paseo',status:'ready',online:true,draining:true,drainReason:'quota_low'});
   const resume=await cli('mcp.session_roster.set_draining',{sessionId,draining:false});
   expect(resume.code).toBe(0);expect(resume.body).toMatchObject({draining:false,drainReason:null});
   expect((await cloud('mcp.session_roster.force_release',{sessionId})).body.result.released).toBe(false);
   const free=await cli('mcp.session_roster.force_release',{sessionId});expect(free.code).toBe(0);expect(free.body.released).toBe(false);
 } finally {
   const off=await cloud('mcp.session_roster.register',{sessionId,enabled:false});expect(off.status).toBe(200);
 }
 expect((await registeredPaseoSessions(db.db,runnerId)).length).toBe(0);
 const after=await cloud('mcp.session_roster.list',{});
 expect(after.body.result.sessions.some((r:any)=>r.sessionId===sessionId)).toBe(false);
},60000);

run('启停与取消：真实 HTTP、公司 fork、CLI，共享老板边界、审计；上游不确定时保持本地禁用且允许同键重试',async()=>{
 const requestKey=()=>crypto.randomUUID(), action='mcp.agent.set_enabled',cancel='mcp.coordination.cancel';
 const make=(enabled:boolean)=>({sub:toggleId,enabled,requestKey:requestKey()});
 const onboard={identityKey:toggleId,identity:'executor',scope:'product.iterate',projects:['prod'],roles:['engineering']};
 expect((await cloud('mcp.agent.onboard',onboard)).status).toBe(200);
 const old=await token(toggleId,'openid product.iterate',false,'toggle-session-a');
 const {assertMcpBoundStillAuthorized}=await import('../../src/mcp-bound-exec.ts');
 const {loginEnableEpoch}=await import('../../src/mcp-agent-enabled.ts');
 const bound={subject:toggleId,projects:['prod'],roles:['engineering'],expiresAt:new Date(Date.now()+100_000).toISOString()};
 expect(await assertMcpBoundStillAuthorized(db.db,bound,'prod')).toMatchObject({role:'engineering'});
 expect((await rpc(old,'tools/list')).status).toBe(200);
 for(const cmd of [action,cancel])expect((await cloud(cmd,{},'not-owner')).status).toBe(403);
 for(const forbidden of ['fixture-owner','unknown-fixture'])expect((await cloud(action,{...make(false),sub:forbidden})).status).toBeGreaterThanOrEqual(400);
 const off=make(false);
 failedAllRevoke=true;
 try{expect((await cloud(action,off)).status).toBeGreaterThanOrEqual(400);
   expect((await rpc(old,'tools/list')).status).toBe(401);
   expect((await cloud('mcp.agent.onboard',onboard)).status).toBeGreaterThanOrEqual(400);
   expect((await cloud(action,make(true))).status).toBeGreaterThanOrEqual(400);
 }finally{failedAllRevoke=false;}
 const disabled=await cloud(action,off);expect(disabled.status).toBe(200);expect(disabled.body.result).toMatchObject({enabled:false,upstreamRevoked:true});
 expect((await cloud(action,off)).body.result).toEqual(disabled.body.result);
 const cliNoop=await cli(action,make(false));expect(cliNoop.code).toBe(0);expect(cliNoop.body.changed).toBe(false);
 expect((await cloud('mcp.session_roster.list',{})).body.result.sessions.some((x:any)=>x.sessionId==='cloud:'+toggleId)).toBe(false);
 const on=make(true);expect((await cloud(action,on)).body.result).toMatchObject({enabled:true,changed:true});
 // A previously admitted job has not expired. Re-enabling can't authorize the queued copy or an
 // already-running result even if both grants look identical again. A newly authenticated job can run.
 await expect(assertMcpBoundStillAuthorized(db.db,bound,'prod')).rejects.toMatchObject({code:'forbidden'});
 const epoch=await loginEnableEpoch(db.db,(await mcpPrincipalsOf(db.db)).find(p=>p.sub===toggleId)!.cloudAgent!.tenantId,toggleId);
 expect(epoch).toBeGreaterThan(0);
 expect(await assertMcpBoundStillAuthorized(db.db,{...bound,authRevision:epoch},'prod')).toMatchObject({role:'engineering'});
 expect((await rpc(old,'tools/list')).status).toBe(401);
 expect((await rpc(await token(toggleId,'openid product.iterate',false,'toggle-new-session'),'tools/list')).status).toBe(200);
 expect((await cloud('mcp.session_roster.list',{})).body.result.sessions.some((x:any)=>x.sessionId==='cloud:'+toggleId)).toBe(true);
 const audit=await cloud('mcp.agent.audit',{sub:toggleId});expect(audit.body.result.events.filter((e:any)=>e.action==='set_enabled'&&e.outcome==='applied')).toHaveLength(2);
 expect((await cloud('mcp.agent.onboard',{...ownerInput,identity:'coordinator',identityKey:wakeCoord})).status).toBe(200);
 const open=await cloud('mcp.coordination.open',{coordinatorSub:wakeCoord,project:'prod',title:'待取消的合成冒烟单',message:'只用于隔离回归',requestKey:requestKey()});
 expect(open.status).toBe(200);
 const args={taskId:open.body.result.taskId,expectedVersion:open.body.result.version,reason:'合成清理测试',requestKey:requestKey()};
 const cancelled=await cli(cancel,args);expect(cancelled.code).toBe(0);
 expect(cancelled.body).toMatchObject({state:'done',resolution:'cancelled',version:args.expectedVersion+1});
 expect((await cli(cancel,args)).body).toEqual(cancelled.body);
 expect((await cloud(cancel,{...args,expectedVersion:args.expectedVersion+1,requestKey:requestKey()})).status).toBe(409);
 const [events]=await db.db.query<[Array<{action:string;message:string}>]>("SELECT action,message FROM audit WHERE kind='dual_event' AND taskId=$id AND action='owner_cancel';",{id:args.taskId});
 expect(events).toEqual([{action:'owner_cancel',message:args.reason}]);
},90000);
