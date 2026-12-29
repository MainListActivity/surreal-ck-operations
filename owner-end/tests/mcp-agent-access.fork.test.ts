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
import worker from '../src/worker.ts';
import type {Env} from '../src/env.ts';

const run=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
const issuer='https://cloud-agent-idp.fixture.invalid/t/company', tenant='fixture-company';
const key='cloud-agent-fork-fixture', sub='cloud-agent-sub-fixture', session='cloud-agent-session-fixture', sibling='cloud-agent-sibling-fixture';
const dualKey='cloud-agent-dual-fixture',dualSub='cloud-agent-dual-fixture-sub';
const freshKey='fresh-omitted-fixture',freshSub='fresh-omitted-fixture-sub';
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
  const userSub=identityKey===dualKey?dualSub:identityKey===freshKey?freshSub:sub;
  return Response.json({identity_key:identityKey,user:{id:userSub,user_id:userSub,identity_key:identityKey,tenant_id:tenant,kind:'agent',status:'active'}},{status:201});
 }
 if(url.pathname.endsWith('/login-links')){minted++;const userSub=url.pathname.includes('/'+dualKey+'/')?dualSub:url.pathname.includes('/'+freshKey+'/')?freshSub:sub;return Response.json({grant_id:'fixture-grant',user_id:userSub,login_url:link,expires_at:new Date(Date.now()+600000).toISOString(),expires_in:600},{status:201});}
 const view=(sid:string)=>({session_id:sid,user_id:sub,tenant_id:tenant,status:revokedSessions.has(sid)?'revoked':'active',created_at:'2026-12-28T12:00:00Z',expires_at:'2027-03-28T12:00:00Z'});
 if(url.pathname.endsWith('/sessions'))return Response.json({sessions:[session,sibling].filter(sid=>!revokedSessions.has(sid)).map(view)});
 for(const sid of [session,sibling]) {
  if(url.pathname.endsWith('/sessions/'+sid))return Response.json({session:view(sid)});
  if(url.pathname.endsWith('/sessions/'+sid+'/revoke')){
   if(failSessionRevoke)return Response.json({error:'fixture_upstream_failure'},{status:503});
   revokedSessions.add(sid);return Response.json({revoked:true,session_id:sid,refresh_tokens_revoked:1,access_tokens_revoked:1});
  }
 }
 if(url.pathname.endsWith('/revoke-all')){
  if(failedAllRevoke)return Response.json({error:'fixture_upstream_failure'},{status:503});
  revokedSessions.add(session);revokedSessions.add(sibling);return Response.json({revoked:true,user_id:sub,sessions_revoked:2,refresh_tokens_revoked:2,access_tokens_revoked:2});
 }
 return new Response('fixture route not found',{status:404});
};
async function token(subject:string,scope:string,owner=false,sid:string|null=session) {
 const result=await new SignJWT({sub:subject,scope,ac:owner?'owner':'agent',rl:owner?['Owner']:[],ns:'mcp_agent_fixture',db:'main',client_id:'fixture-client'})
 .setProtectedHeader({alg:'RS256',kid:'fixture-key'}).setIssuer(issuer).setAudience(owner?'company':origin+'/api/mcp').setIssuedAt().setJti(crypto.randomUUID()).setExpirationTime('15m').sign(priv);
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
async function rpc(auth:string,method:string,params?:unknown){
 const response=await fetch(origin+'/api/mcp',{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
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
 expect(openedAgain.body.result.task.taskId).toBe(taskId);
 const follow={coordinatorSub:dualSub,project:'prod',taskId,title:'dual fixture',message:'additional synthetic owner dialogue',requestKey:'owner-dual-dialogue-1'};
 const continued=await cli('mcp.coordination.open',follow);
 expect(continued.code).toBe(0);expect(continued.body.taskId).toBe(taskId);
 const query={coordinatorSub:dualSub,project:'prod',taskId,limit:1};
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
