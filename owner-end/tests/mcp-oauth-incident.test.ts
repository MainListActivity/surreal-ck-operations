import { expect, test } from 'bun:test';
import { RecordId } from 'surrealdb';
import { coordinationRecord } from '../../src/coordination.ts';
import { createOAuthIncidentRunner, parseOAuthIncidentGrant, OAUTH_INCIDENT_ACTION } from '../../src/mcp-oauth-incident.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { installSessionFenceProjection, fakeDb, fakeSessions, keyFixture, signToken, testConfig } from './_support.ts';

const now = new Date('2026-12-29T14:18:00.000Z');
const sub='agent_fixture_operator', target='agent_fixture_target', tenant='fixture-tenant', sid='fixture-session';
const permit={actorSub:sub,actorSessionId:sid,tenantId:tenant,subject:target,project:'sck_company' as const,
  from:'2026-12-29T13:55:00.000Z',to:'2026-12-29T14:15:00.000Z',
  issuedAt:'2026-12-29T14:16:00.000Z',expiresAt:'2026-12-29T14:46:00.000Z'};
const auth={sub,sessionId:sid,tenantId:tenant,projects:['sck_company'],roles:['qa'],scopeIsProductOps:true,enabled:true};
const SECRET='test-dedicated-service-credential';
const payload={observed_at:now.toISOString(),events:[{at:permit.from,event_type:'oidc.authorization.succeeded',reason:'unknown-private',unsafe:'raw-private'}],
  consent_challenges:[],authorization_codes:[],client_level_token_failures:{subject_attribution:false,
  events:[{reason:'invalid_client',count:1}],truncated:false},anonymous_requests:'not_attributable',
  truncated:{events:false,consent_challenges:false,authorization_codes:false},unsafe:'raw-private'};
const calls:Array<{url:string,body:string,redirect?:RequestRedirect}>=[];
const fetcher=(async (url:RequestInfo|URL,init?:RequestInit)=>{
  calls.push({url:String(url),body:String(init?.body),redirect:init?.redirect});
  expect(init?.headers).toMatchObject({authorization:'Bearer '+SECRET});
  return Response.json(payload);
}) as typeof fetch;
const runner=()=>createOAuthIncidentRunner(parseOAuthIncidentGrant(JSON.stringify(permit))!,SECRET,fetcher);

test('fixed permit, short expiry, no caller-supplied secret or subject; strict response projection',async()=>{
  expect(parseOAuthIncidentGrant(JSON.stringify({...permit,to:'2026-12-29T14:26:00.000Z'}))).toBeUndefined();
  expect(parseOAuthIncidentGrant(JSON.stringify({...permit,expiresAt:'2026-12-29T14:46:01.000Z'}))).toBeUndefined();
  expect(parseOAuthIncidentGrant(JSON.stringify({...permit,sql:'arbitrary'}))).toBeUndefined();
  const client=runner();
  let dbCalls=0;
  const db={query:async(sql:string,vars:Record<string,unknown>)=>{
    dbCalls++;
    // Fixture would include another project's pre-existing tool audit. The
    // projection cannot safely establish event-time project and must not read it.
    return [[{command:'mcp.work_next',outcome:'ok',count:2,project:'other-project',raw:'raw-private'}]];
  }};
  calls.length=0;
  for(const actor of [{...auth,sub:target},{...auth,sessionId:'different'},{...auth,tenantId:'other'},
    {...auth,scopeIsProductOps:false},{...auth,projects:['iteration_verify']},{...auth,enabled:false},{...auth,roles:[]}]){
    await expect(client.read(actor,'sck_company',now,db)).rejects.toThrow();
  }
  await expect(client.read(auth,'iteration_verify',now,db)).rejects.toThrow();
  await expect(client.read(auth,'sck_company',new Date(permit.expiresAt),db)).rejects.toThrow();
  expect(calls.length).toBe(0);expect(dbCalls).toBe(0);
  const result=await client.read(auth,'sck_company',now,db);
  expect(result).toMatchObject({summary:{idp:{events:[{reason:null}]},operations:{toolAudit:'not_available',projectAttribution:'not_available',transportIngress:'unknown'}}});
  expect(JSON.stringify(result)).not.toContain('raw-private');
  expect(JSON.stringify(result)).not.toContain('other-project');
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(JSON.stringify(result)).not.toContain(target);
  expect(calls[0]).toEqual({url:'https://o.maplayer.top/admin/tenants/fixture-tenant/oauth-incident',
    body:JSON.stringify({project:'sck_company',subject:target,from:permit.from,to:permit.to,limit:100}),redirect:'error'});
  expect(dbCalls).toBe(0);
});

test('IdP error text never returned, no raw audit query on denial; missing audit marked unknown',async()=>{
  const rejected=createOAuthIncidentRunner(permit,SECRET,(async()=>new Response('PRIVATE-RAW',{status:403})) as unknown as typeof fetch);
  await expect(rejected.read(auth,'sck_company',now,{query:async()=>{throw new Error('must not query')}})).rejects.toThrow('OAuth incident IdP permit unavailable');
  const value=await runner().read(auth,'sck_company',now,{query:async()=>{throw new Error('PRIVATE-RAW')}});
  expect(value).toMatchObject({summary:{operations:{toolAudit:'not_available',transportIngress:'unknown'}}});
  expect(JSON.stringify(value)).not.toContain('PRIVATE-RAW');
});

async function fixture(scope:string, enabled=true, configured=true, revoked=false) {
  const key=await keyFixture();
  const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-only'});
  const principal={sub,enabled,providers:['cloud-agent'],label:'fixture',
    cloudAgent:{identityKey:'fixture',tenantId:tenant,scope,identity:'executor'}};
  const grant={subject:sub,enabled:true,projects:['sck_company'],tasks:[],roles:['qa']};
  const {db}=fakeDb(sql=>sql.includes('FROM $record')&&sql.includes('principals')?[{principals:[principal]}]:
    sql.includes('SELECT command, outcome, count()')?[{command:'mcp.work_next',outcome:'ok',count:1}]:[]);
  (db as {select?:unknown}).select=async(id:RecordId)=>String(id)===String(coordinationRecord('grant',sub))?grant:
    revoked && String(id).includes('mcp_agent_revoke')?{state:'revoked',subject:sub}:undefined;
  installSessionFenceProjection(db);
  const deps:McpDeps={cfg,sessions:fakeSessions(db),keys:key.keys,
    fetch:(async()=>Response.json({active:true,session_id:sid})) as unknown as typeof fetch,
    now:()=>new Date(now),...(configured?{oauthIncident:runner()}:{}),
  };
  const resource='https://company.test.invalid/api/mcp';
  const rpc=async(action:string,args?:unknown)=>{
    const token=await signToken(key,{sub,ac:'agent',scope},{audience:resource,issuer:cfg.idp.issuer});
    const r=await handleCompanyMcp(new Request(resource,{method:'POST',headers:{authorization:'Bearer '+token,
      'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:action,params:args})}),deps);
    return {status:r.status,body:await r.json() as any};
  };
  return rpc;
}
test('MCP SDK real entry: only product.ops invokes installed fixed action; no tool expansion',async()=>{
  calls.length=0;
  const rpc=await fixture('product.ops');
  const list=await rpc('tools/list',{});
  expect(list.status).toBe(200);
  expect(list.body.result.tools.map((x:any)=>x.name)).toContain('cloud_diagnose');
  expect(list.body.result.tools.map((x:any)=>x.name)).not.toContain(OAUTH_INCIDENT_ACTION);
  for(const callerProject of ['iteration_verify','other']){
    const blocked=await rpc('tools/call',{name:'cloud_diagnose',arguments:{project:callerProject,action:OAUTH_INCIDENT_ACTION}});
    expect(blocked.body.result?.isError || blocked.body.error!==undefined).toBe(true);
  }
  const arbitrary=await rpc('tools/call',{name:'cloud_diagnose',arguments:{project:'sck_company',action:OAUTH_INCIDENT_ACTION,grep:'private'}});
  expect(arbitrary.body.result?.isError || arbitrary.body.error!==undefined).toBe(true);
  for(const scope of ['product.iterate','company.self_upgrade']){
    const wrong=await fixture(scope);
    const blocked=await wrong('tools/call',{name:'cloud_diagnose',arguments:{project:'sck_company',action:OAUTH_INCIDENT_ACTION}});
    expect(blocked.body.result?.isError || blocked.body.error!==undefined || blocked.status===401).toBe(true);
  }
  const revoked=await fixture('product.ops',true,true,true);
  expect((await revoked('tools/call',{name:'cloud_diagnose',arguments:{project:'sck_company',action:OAUTH_INCIDENT_ACTION}})).status).toBe(401);
  const closed=await fixture('product.ops',true,false);
  const absent=await closed('tools/call',{name:'cloud_diagnose',arguments:{project:'sck_company',action:OAUTH_INCIDENT_ACTION}});
  expect(absent.body.result?.isError || absent.body.error!==undefined).toBe(true);
  expect(calls.length).toBe(0);
  const valid=await rpc('tools/call',{name:'cloud_diagnose',arguments:{project:'sck_company',action:OAUTH_INCIDENT_ACTION}});
  expect(valid.status).toBe(200);
  expect(valid.body.result?.isError).not.toBe(true);
  expect(valid.body.result?.structuredContent).toMatchObject({summary:{operations:{transportIngress:'unknown'}}});
  expect(calls.length).toBe(1);
});
