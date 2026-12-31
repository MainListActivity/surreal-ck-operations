import { expect,test } from 'bun:test';
import type {Surreal} from 'surrealdb';
import { ownerPlaybook } from '../src/dual-playbook.ts';

// Validation and authority denials must happen before touching a storage connection or an audit.
const unreachable=new Proxy({}, {get:()=>{throw new Error('意外数据库访问');}}) as Surreal;
const who={sub:'owner:fixture',kind:'owner',tenantId:'playbook-tenant'};
const set=(args:Record<string,unknown>)=>ownerPlaybook(unreachable,'mcp.playbook.set',
  {layer:'global',value:'仅供合成测试。',expectedVersion:0,requestKey:'fixture-request',...args},who);
test('协调者/执行者不能读写原始模板或伪造 owner/tenant 身份',async()=>{
  for(const kind of ['coordinator','executor','agent','system','']){
    for(const cmd of ['mcp.playbook.get','mcp.playbook.set'] as const){
      await expect(ownerPlaybook(unreachable,cmd,{kind:'owner',tenantId:'other'},{...who,kind})).rejects.toMatchObject({code:'forbidden'});
    }
  }
  for(const extra of [{tenantId:'other'},{actor:'owner'},{kind:'owner'},{grant:{projects:[]}}])
    await expect(set(extra)).rejects.toMatchObject({code:'invalid'});
  await expect(ownerPlaybook(unreachable,'mcp.playbook.get',{}, {...who,tenantId:''})).rejects.toMatchObject({code:'forbidden'});
});
test('严格拒绝越界长度和敏感输入；错误不回显正文或凭据',async()=>{
  const denied=[
    '甲'.repeat(4001), '𠮷'.repeat(4001),'孤立代理项\uD800','   ', '含\u0000控制符', '合成链接 /api/agent-login',
    '合成 /api%252Fagent-login?c=fixture', '合成 bearer synthetic-placeholder',
    '合成 ?code=fixture', '合成 ?x-amz-signature=fictional', '合成 /a?ok=1&amp;X-Goog-Signature=synthetic',
    '?credential=x%26signature%3Dfixture', '-----BEGIN PRIVATE KEY-----\nnot-a-real-key',
    'password: synthetic-only','?sig=fixture', 'https://fixture.invalid/test?Key-Pair-Id=fixture',
  ];
  for(const value of denied){
    try{await set({value});throw new Error('unexpected acceptance');}catch(error){
      expect(error).toMatchObject({code:'invalid'});expect((error as Error).message).not.toContain(value);
    }
  }
  for(const layer of ['scene','project'])await expect(set({layer,key:layer==='scene'?'product.iterate':'registered',value:'a'.repeat(2001)})).rejects.toMatchObject({code:'invalid'});
});
test('层、项目、版本、请求键和预览选择失败时不访问数据库',async()=>{
  for(const extra of [{value:undefined},{layer:'unknown'},{key:'key-not-allowed'},{layer:'scene',key:'company.work'},
    {layer:'project',key:'../alpha'},{layer:'project',key:'__proto__'},
    {expectedVersion:'0'},{expectedVersion:-1},{expectedVersion:0.1},{expectedVersion:Number.MAX_SAFE_INTEGER},
    {requestKey:'bad key'},{requestKey:''},{scope:null},{scope:'made.up'},{projects:null},{projects:[null]},
    {projects:['space not allowed']},{projects:Array(101).fill('a')}])await expect(set(extra)).rejects.toMatchObject({code:'invalid'});
});
