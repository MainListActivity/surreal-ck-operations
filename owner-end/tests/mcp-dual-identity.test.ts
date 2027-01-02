/** Real MCP SDK HTTP entrypoint with synthetic IdP and DB fixture, no production access. */
import { expect, test } from 'bun:test';
import { RecordId } from 'surrealdb';
import { coordinationRecord } from '../../src/coordination.ts';
import { installLandscapeSource } from '../../src/landscape.ts';
import { installPrivateLandscapeReader } from '../../src/landscape-private-node.ts';
import { intersectionTools, MCP_LEGACY_TOOLS, MCP_SCENARIO_SCOPES } from '../../src/mcp-scopes.ts';
import { handleCompanyMcp, type McpDeps } from '../src/mcp.ts';
import { installSessionFenceProjection, fakeDb, fakeSessions, keyFixture, signToken, testConfig } from './_support.ts';

const origin='https://company.test.invalid', resource=origin+'/api/mcp', subject='dual-fixture', tenant='dual-tenant';
const fullScope='openid company.work company.self_upgrade product.iterate product.ops';
const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'fixture-gateway',GATEWAY_CLIENT_SECRET:'fixture-gateway-only'});

async function fixture(identity?:string,scope='product.iterate',opts:{enabled?:boolean;wrongTenant?:boolean;wrongAudience?:boolean;noGrant?:boolean;revoked?:boolean;missingSession?:boolean;inactive?:boolean}={}) {
  const key=await keyFixture();
  const enrollment=identity!==undefined ? {cloudAgent:{identityKey:'fixture',tenantId:opts.wrongTenant?'other-tenant':tenant,scope,identity}} : {};
  const principal={sub:subject,enabled:opts.enabled!==false,providers:['cloud-agent'],label:'fixture',...enrollment};
  const grant={subject,enabled:true,projects:['project-one'],tasks:[],roles:['engineering'],codeProjects:['project-one']};
  const {db,calls}=fakeDb(sql=>sql.includes('FROM $record')&&sql.includes('principals')?[{principals:[principal]}]:[]);
  (db as {select?:unknown}).select=async (id:RecordId)=>{
    if(String(id)===String(coordinationRecord('grant',subject))) return opts.noGrant?undefined:grant;
    if(String(id).includes('mcp_agent_revoke')&&opts.revoked) return {state:'pending',subject};
    return undefined;
  };
  installSessionFenceProjection(db);
  const deps:McpDeps={cfg,sessions:fakeSessions(db),keys:key.keys,
    fetch:(async()=>Response.json({active:!opts.inactive,...(opts.missingSession?{}:{session_id:'fixture-session'})})) as unknown as typeof fetch};
  const credentials=new Map<string,string>();
  async function rpc(method:string,params?:unknown,tokenScope=identity===undefined?'company.work':scope,path='/api/mcp',notification=false){
    const cacheKey=JSON.stringify([tokenScope,path]);
    let auth=credentials.get(cacheKey);
    if(!auth){
      auth=await signToken(key,{sub:subject,ac:'agent',scope:tokenScope,identity:identity==='coordinator'?'executor':'coordinator',sessionId:'untrusted-session'},
        {audience:opts.wrongAudience?origin+'/other-resource':origin+path});
      credentials.set(cacheKey,auth);
    }
    const response=await handleCompanyMcp(new Request(origin+path,{method:'POST',
      headers:{authorization:'Bearer '+auth,'content-type':'application/json',accept:'application/json,text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id:1}),method,params})}),deps);
    const body=await response.text();
    return {status:response.status,body:body?JSON.parse(body) as any:null};
  }
  return {rpc,calls};
}

test('explicit coordinator tools expose only role protocol and scoped utilities; no executor/legacy transitions',async()=>{
  const {rpc,calls}=await fixture('coordinator');
  const list=await rpc('tools/list');
  expect(list.status).toBe(200);
  expect(list.body.result.tools.map((x:any)=>x.name).sort()).toEqual([
    'cloud_diagnose','company_landscape','coordination_create','coordination_dispatch','coordination_progress','coordination_seat','coordination_task','coordination_team',
    'daily_report','device_verify','repo_access','verify_auth_ticket','work_next',
  ]);
  const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}},fullScope);
  expect(init.status).toBe(200);
  expect(init.body.result.instructions).toContain('必须明确回复');
  expect(init.body.result.instructions).toContain('coordination_seat');
  for (const name of ['coordination_create','coordination_dispatch','coordination_progress','coordination_task','daily_report','work_next']) {
    expect(list.body.result.tools.find((t:any)=>t.name===name).inputSchema.required).toContain('coordinatorId');
  }
  const multi=await rpc('tools/list',{},fullScope);
  expect(multi.status).toBe(200);
  expect(multi.body.result.tools.map((x:any)=>x.name).sort()).toEqual(list.body.result.tools.map((x:any)=>x.name).sort());
  for(const name of ['report_assets_prepare','task_submit','task_block','task_review','coordination_return','coordination_takeover','company_job','docs_put']){
    const res=await rpc('tools/call',{name,arguments:{}},fullScope);
    expect(res.body.error!==undefined||res.body.result?.isError===true).toBe(true);
  }
  expect(calls.every(x=>/SELECT/.test(x.sql))).toBe(true);
});

test('explicit executor can claim and return only its own lease; product.ops utility scope is preserved',async()=>{
  const {rpc,calls}=await fixture('executor','product.ops');
  const list=await rpc('tools/list');expect(list.status).toBe(200);
  expect(list.body.result.tools.map((x:any)=>x.name).sort()).toEqual([
    'cloud_diagnose','company_landscape','device_verify','report_assets_prepare','task_block','task_submit','verify_auth_ticket','work_next',
  ]);
  const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  expect(init.body.result.instructions).toContain('claim=true');
  expect(init.body.result.instructions).toContain('asset://');
  expect(list.body.result.tools.find((t:any)=>t.name==='work_next').inputSchema.required??[]).not.toContain('coordinatorId');
  const invalidUpload=await rpc('tools/call',{name:'report_assets_prepare',arguments:{taskId:'t',leaseId:'l',requestKey:'r',files:[{filename:'x',contentType:'text/html',sizeBytes:1,sha256:'0'.repeat(64)}]}});
  expect(invalidUpload.body.error!==undefined||invalidUpload.body.result?.isError===true).toBe(true);
  for(const name of ['coordination_create','coordination_dispatch','coordination_progress','coordination_seat','coordination_task','coordination_team','task_review','repo_access','company_ops']){
    const res=await rpc('tools/call',{name,arguments:{}});
    expect(res.body.error!==undefined||res.body.result?.isError===true).toBe(true);
  }
  const refusedDaily=await rpc('tools/call',{name:'daily_report',arguments:{action:'collect',date:'2026-12-30'}});
  expect(refusedDaily.body.result?.structuredContent?.error?.code).toBe('forbidden');
  // Even schema validation should reject a client-attempted actor substitution.
  const spoof=await rpc('tools/call',{name:'work_next',arguments:{claim:true,sub:'spoofed'}});
  expect(spoof.body.error!==undefined||spoof.body.result?.isError===true).toBe(true);
  expect(calls.every(x=>/SELECT/.test(x.sql))).toBe(true);
});

test('owner-bound product executor with production-shaped five scopes completes canonical SDK handshake and readonly call',async()=>{
  const {rpc}=await fixture('executor','product.iterate');
  installLandscapeSource(()=>({version:1,updatedAt:'fixture-fullscope',rules:[],
    hosts:[{id:'host-local',kind:'vps',baselineUnits:[]}],
    repos:[{id:'approved',github:'example/approved',project:'project-one',purpose:'fixture',status:'active'},
      {id:'outside-fixture',github:'example/outside',project:'other-project',purpose:'fixture',status:'active'}],
    services:[{id:'approved-unit',repo:'approved',host:'host-local',kind:'systemd',unit:'approved.service',deploy:'fixture',rollback:'fixture',status:'active'},
      {id:'outside-unit',repo:'outside-fixture',host:'host-local',kind:'systemd',unit:'outside.service',deploy:'fixture',rollback:'fixture',status:'active'}]}));
  try{
    const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}},fullScope);
    expect(init.status).toBe(200);
    expect(init.body.result.instructions).toContain('claim=true');
    const initialized=await rpc('notifications/initialized',undefined,fullScope,'/api/mcp',true);
    expect(initialized.status).toBe(202);
    expect(initialized.body).toBeNull();
    const list=await rpc('tools/list',{},fullScope);
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((x:any)=>x.name).sort()).toEqual([
      'cloud_diagnose','company_landscape','device_verify','repo_access','report_assets_prepare',
      'task_block','task_submit','verify_auth_ticket','work_next',
    ]);
    const landscape=await rpc('tools/call',{name:'company_landscape',arguments:{}},fullScope);
    expect(landscape.status).toBe(200);
    expect(landscape.body.result.isError).not.toBe(true);
    expect(landscape.body.result.structuredContent.landscape.repos.map((x:any)=>x.id)).toEqual(['approved']);
    expect(JSON.stringify(landscape.body)).not.toContain('outside-fixture');
    for(const name of ['coordination_create','coordination_dispatch','coordination_progress','task_review','company_ops']){
      const result=await rpc('tools/call',{name,arguments:{}},fullScope);
      expect(result.body.error!==undefined||result.body.result?.isError===true).toBe(true);
    }
    const cross=await rpc('tools/call',{name:'repo_access',arguments:{project:'other-project'}},fullScope);
    expect(cross.body.result.structuredContent.error.code).toBe('forbidden');
    // A different alias with matching token audience and extra signed scope is
    // still not the scene explicitly assigned to this principal.
    for(const path of ['/api/mcp/self-upgrade','/api/mcp/product-ops']){
      expect((await rpc('tools/list',{},fullScope,path)).status).toBe(401);
    }
    expect((await rpc('tools/list',{},fullScope,'/api/mcp/product-dev')).status).toBe(200);
  }finally{installLandscapeSource(undefined);}
});

test('dual identities require registered scope, tenant, active session and valid grant before discovery',async()=>{
  const normal=await fixture('executor');
  for(const scope of ['company.work','company.self_upgrade','product.ops','openid company.work company.self_upgrade product.ops']){
    expect((await normal.rpc('tools/list',undefined,scope)).status).toBe(401);
  }
  for(const opts of [{enabled:false},{wrongTenant:true},{wrongAudience:true},{missingSession:true},{revoked:true},{noGrant:true},{inactive:true}]){
    expect((await (await fixture('executor','product.iterate',opts)).rpc('tools/list',{},fullScope)).status).toBe(401);
  }
});

test('old company.work remains byte-compatible tool names with no work_next',async()=>{
  const {rpc}=await fixture();
  const res=await rpc('tools/list');
  const names=res.body.result.tools.map((x:any)=>x.name).sort();
  // Docs are not enabled in this fixture.
  expect(names).toEqual(MCP_LEGACY_TOOLS.filter(name=>!name.startsWith('docs_')).sort());
  expect(names).not.toContain('work_next');
});

test('non-onboarded principal still uses ordinary multi-scene intersection, not owner-scope selection',async()=>{
  const {rpc}=await fixture();
  const res=await rpc('tools/list',{},fullScope);
  expect(res.status).toBe(200);
  expect(res.body.result.tools.map((x:any)=>x.name).sort()).toEqual(
    [...intersectionTools(MCP_SCENARIO_SCOPES)].filter(name=>!name.startsWith('docs_')).sort());
});

test('retained executor project utilities reject a cross-project request before GitHub signing',async()=>{
  const {rpc}=await fixture('executor','product.iterate');
  const res=await rpc('tools/call',{name:'repo_access',arguments:{project:'other-project'}});
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBe(true);
  expect(res.body.result.structuredContent.error.code).toBe('forbidden');
  // Input cannot name an actor or another subject to borrow its grant.
  const spoof=await rpc('tools/call',{name:'repo_access',arguments:{project:'project-one',subject:'other-sub'}});
  expect(spoof.body.error!==undefined||spoof.body.result?.isError===true).toBe(true);
});

test('executor landscape returns only authorized public project projection, no unrelated project or workflow data',async()=>{
  installLandscapeSource(()=>({version:1,updatedAt:'fixture-landscape',rules:[],
    hosts:[{id:'fixture-host',kind:'vps',baselineUnits:[]}],
    repos:[{id:'alpha',github:'example/alpha',project:'project-one',purpose:'fixture',status:'active'},
      {id:'other-private-marker',github:'example/other-private-marker',project:'outside',purpose:'fixture',status:'active'}],
    services:[{id:'alpha-unit',repo:'alpha',host:'fixture-host',kind:'systemd',unit:'alpha.service',deploy:'fixture',rollback:'fixture',status:'active'},
      {id:'other-private-marker-unit',repo:'other-private-marker',host:'fixture-host',kind:'systemd',unit:'other.service',deploy:'fixture',rollback:'fixture',status:'active'}]}));
  try {
    const {rpc}=await fixture('executor','product.iterate');
    const result=await rpc('tools/call',{name:'company_landscape',arguments:{}});
    expect(result.body.result.isError).not.toBe(true);
    const value=result.body.result.structuredContent;
    expect(value.landscape.repos.map((x:any)=>x.id)).toEqual(['alpha']);
    expect(value.landscape.services.map((x:any)=>x.id)).toEqual(['alpha-unit']);
    expect(value.observations).toEqual([]);
    expect(JSON.stringify(value)).not.toContain('other-private-marker');
    expect(JSON.stringify(value)).not.toContain('fixture-host');
    expect(JSON.stringify(value)).not.toContain('instruction');
  } finally { installPrivateLandscapeReader(); }
});
