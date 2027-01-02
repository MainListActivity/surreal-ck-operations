/** Real MCP SDK and synthetic signed credentials. No production calls. */
import { expect,test } from 'bun:test';
import { RecordId } from 'surrealdb';
import { coordinationRecord } from '../../src/coordination.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { installSessionFenceProjection, fakeDb,fakeSessions,keyFixture,signToken,testConfig } from './_support.ts';

const origin='https://company.test.invalid',sub='fixture-agent',tenant='fixture-tenant';
const fullScopes='openid company.work company.self_upgrade product.iterate product.ops';
const accept='application/json,text/event-stream';
const paths=[['/api/mcp','product.iterate'],['/api/mcp/self-upgrade','company.self_upgrade'],
  ['/api/mcp/product-dev','product.iterate'],['/api/mcp/product-ops','product.ops']] as const;
const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',clientInfo:{name:'fixture',version:'1'},capabilities:{}}};
const notify={jsonrpc:'2.0',method:'notifications/initialized'};
const list={jsonrpc:'2.0',id:2,method:'tools/list'};
const readonly={jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'work_next',arguments:{claim:false}}};

async function fixture(scope:string,path:string,opts:{revoked?:boolean;inactive?:boolean;badAudience?:boolean;noGrant?:boolean;disabled?:boolean}={}) {
  const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-only'});
  const k=await keyFixture();
  const principal={sub,enabled:!opts.disabled,label:'fixture',providers:['cloud-agent'],
    cloudAgent:{identityKey:'fixture',tenantId:tenant,scope,identity:'executor'}};
  const grant={subject:sub,enabled:true,projects:['iteration_verify'],tasks:[],roles:['qa'],codeProjects:[]};
  const {db}=fakeDb(sql=>sql.includes('FROM $record')&&sql.includes('principals')?[{principals:[principal]}]:[]);
  // Stage2's logical default session is resolved from the enrolled executor,
  // not the client's claimed identity or OAuth sid. The test database must
  // answer these actual RETURN-object projections just like SurrealDB does.
  const previousQuery=(db as unknown as {query:(sql:string,vars?:Record<string,unknown>)=>Promise<unknown[]>}).query.bind(db);
  (db as unknown as {query:(sql:string,vars?:Record<string,unknown>)=>Promise<unknown[]>}).query=async(sql,vars={})=>{
    if(sql.includes('rows:((SELECT VALUE principals FROM ONLY $registry)')){
      expect(vars.sub).toBe(sub);expect(vars.tenant).toBe(tenant);
      return [{rows:[{sub,enabled:principal.enabled,...principal.cloudAgent}]}];
    }
    if(sql.includes('RETURN {grant:(SELECT subject,enabled,projects FROM ONLY $grant)')){
      expect(String(vars.grant)).toBe(String(coordinationRecord('grant',sub)));
      return [{grant:opts.noGrant?undefined:grant,fence:opts.revoked?{state:'pending',subject:sub}:undefined}];
    }
    return previousQuery(sql,vars);
  };
  (db as {select?:unknown}).select=async(id:RecordId)=>String(id)===String(coordinationRecord('grant',sub))
    ?opts.noGrant?undefined:grant:opts.revoked&&String(id).includes('mcp_agent_revoke')?{state:'pending',subject:sub}:undefined;
  installSessionFenceProjection(db);
  const deps:McpDeps={cfg,sessions:fakeSessions(db),keys:k.keys,
    fetch:(async()=>Response.json({active:!opts.inactive,session_id:'fixture-session'})) as unknown as typeof fetch};
  const token=await signToken(k,{sub,ac:'agent',scope:fullScopes},{audience:origin+(opts.badAudience?'/api/mcp/other':path)});
  return (method:string,header:string,body?:unknown,anonymous=false)=>handleCompanyMcp(new Request(origin+path,{
    method,headers:{accept:header,'Content-Type':'application/json',...(anonymous?{}:{authorization:'Bearer '+token})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})}),deps);
}
test('authenticated stateless GET signals no standalone SSE stream; valid POST remains reusable on all paths',async()=>{
 for(const [path,scope] of paths){
  const call=await fixture(scope,path);
  const started=await call('POST',accept,init);
  expect(started.status).toBe(200);expect(started.headers.has('mcp-session-id')).toBe(false);
  expect((await started.json()).result.protocolVersion).toBe('2025-11-25');
  expect((await call('POST',accept,notify)).status).toBe(202);
  const before=await call('POST',accept,list);
  expect(before.status).toBe(200);
  const tools=(await before.json()).result.tools;
  expect(tools.length).toBeGreaterThan(0);
  for(let i=0;i<2;i++){
   const get=await call('GET','text/event-stream');
   const bytes=(await get.arrayBuffer()).byteLength;
   expect(get.status).toBe(405);expect(get.headers.get('allow')).toBe('POST, OPTIONS');
   expect(get.headers.get('cache-control')).toBe('no-store');expect(bytes).toBe(0);
   expect(get.headers.get('content-type')?.includes('text/event-stream')??false).toBe(false);
  }
  const after=await call('POST',accept,list);
  expect(after.status).toBe(200);expect((await after.json()).result.tools).toEqual(tools);
  for(let i=0;i<2;i++){
   const read=await call('POST',accept,readonly);
   expect(read.status).toBe(200);expect((await read.json()).result.structuredContent.status).toBe('idle');
  }
  expect((await call('POST','application/json',init)).status).toBe(406);
  const anon=await call('GET','text/event-stream',undefined,true);expect(anon.status).toBe(401);
  expect(anon.headers.get('www-authenticate')).toContain('resource_metadata=');
 }
});
test('GET does not bypass wrong audience, revoked sessions, missing grants or disabled principals',async()=>{
 for(const [path,scope] of paths)for(const opts of [{revoked:true},{inactive:true},{badAudience:true},{noGrant:true},{disabled:true}]){
   const call=await fixture(scope,path,opts);
   const r=await call('GET','text/event-stream');
   expect(r.status).toBe(401);
   expect(r.headers.get('www-authenticate')).toContain('resource_metadata=');
 }
});
