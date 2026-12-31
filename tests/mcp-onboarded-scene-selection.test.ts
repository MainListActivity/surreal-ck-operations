import { expect,test } from 'bun:test';
import { resolveOnboardedMcpAccess, resolveMcpAccess, mcpAccessAllows, MCP_SCOPE_TOOLS, MCP_SCENARIO_SCOPES } from '../src/mcp-scopes.ts';
const canonical='/api/mcp';
const all=['openid','company.work',...MCP_SCENARIO_SCOPES];
const multi={scope:'product.iterate',defaultScope:'product.iterate',allowedScopes:['product.iterate','product.ops','company.self_upgrade']};
const selected=(scopes:string[],path:string,binding:any)=>resolveOnboardedMcpAccess(scopes,path,binding);

test('legacy single-scene owner binding keeps its existing scene for a five-scope token',()=>{
  const singleton={scope:'product.iterate'};
  const access=selected(all,canonical,singleton);
  expect(access.scenarioScopes).toEqual(['product.iterate']);
  expect([...access.allowedTools!]).toEqual([...new Set(MCP_SCOPE_TOOLS['product.iterate'])]);
  expect(()=>selected(all,'/api/mcp/product-ops',singleton)).toThrow();
  expect(()=>selected(['openid','product.ops'],canonical,singleton)).toThrow();
  expect(()=>selected(['company.work'],canonical,singleton)).toThrow();
  expect(resolveMcpAccess(['company.work'],canonical).mode).toBe('legacy');
});

test('canonical multi-scene token pins owner default; canonical single known scene chooses explicitly permitted scene',()=>{
  const result=selected(all,canonical,multi);
  expect(result.scenarioScopes).toEqual(['product.iterate']);
  expect(mcpAccessAllows(result,'repo_access')).toBe(true);
  expect(mcpAccessAllows(result,'company_ops')).toBe(false);
  const ops=selected(['openid','company.work','product.ops','product.ops'],canonical,multi);
  expect(ops.scenarioScopes).toEqual(['product.ops']);
  expect(mcpAccessAllows(ops,'repo_access')).toBe(false);
  expect(mcpAccessAllows(ops,'docs_put')).toBe(false);
  expect(mcpAccessAllows(ops,'company_ops')).toBe(true);
  expect(()=>selected(['company.self_upgrade','product.ops'],canonical,multi)).toThrow();
  expect(()=>selected(['product.ops'],canonical,{...multi,allowedScopes:['product.iterate']})).toThrow();
});

test('aliases require exact owner-approved and token-held scene, never union',()=>{
  const access=selected(all,'/api/mcp/product-ops',multi);
  expect(access.scenarioScopes).toEqual(['product.ops']);
  expect(access.pathScope).toBe('product.ops');
  expect([...access.allowedTools!]).toEqual([...new Set(MCP_SCOPE_TOOLS['product.ops'])]);
  expect(()=>selected(['product.iterate'],'/api/mcp/product-ops',multi)).toThrow();
  expect(()=>selected(all,'/api/mcp/product-ops',{...multi,allowedScopes:['product.iterate']})).toThrow();
  expect(()=>selected(all,'/api/mcp/unknown',multi)).toThrow();
});

test('partial, duplicate, conflicting or legacy-expanded owner bindings fail closed',()=>{
  for(const invalid of [
    {scope:'company.work'}, {...multi,defaultScope:undefined},
    {...multi,allowedScopes:undefined},{...multi,allowedScopes:[]},
    {...multi,defaultScope:'product.ops'},
    {...multi,allowedScopes:['product.ops']},
    {...multi,allowedScopes:['product.iterate','product.iterate']},
    {...multi,allowedScopes:['company.work','product.iterate']},
  ]) expect(()=>selected(all,canonical,invalid)).toThrow();
});

test('principal read preserves valid multi-scene metadata and rejects malformed records and accepts owner-enrolled multi-scene coordinators',async()=>{
  const {mcpPrincipalsOf}=await import('../src/mcp-principals.ts');
  const principal=(cloudAgent:Record<string,unknown>)=>({sub:'agent_fixture',providers:['cloud-agent'],label:'fixture',enabled:true,cloudAgent:{
    identityKey:'fixture',tenantId:'fixture-tenant',scope:'product.iterate',identity:'executor',...cloudAgent,
  }});
  const read=async(cloudAgent:Record<string,unknown>)=>(await mcpPrincipalsOf({query:async()=>[[{principals:[principal(cloudAgent)]}]]} as any))[0]!;
  const valid=await read(multi);
  expect(valid.enabled).toBe(true);
  expect(valid.cloudAgent?.allowedScopes).toEqual(['product.iterate','product.ops','company.self_upgrade']);
  expect(valid.cloudAgent?.defaultScope).toBe('product.iterate');
  const singleton=await read({});
  expect(singleton.enabled).toBe(true);
  expect(singleton.cloudAgent?.defaultScope).toBeUndefined();
  expect((await read({...multi,identity:'coordinator'})).cloudAgent?.allowedScopes).toEqual(['product.iterate','product.ops','company.self_upgrade']);
  for(const malformed of [{allowedScopes:['product.iterate']},{...multi,identity:undefined},
    {...multi,defaultScope:'product.ops'},{...multi,allowedScopes:['company.work','product.iterate']}]) {
    expect((await read(malformed)).enabled).toBe(false);
  }
});
