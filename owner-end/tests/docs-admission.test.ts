import {test,expect} from 'bun:test';
import {createDocsAdmission,reviewedDocumentDigest} from '../src/knowledge/docs-admission.ts';
import {InternalDocs} from '../src/knowledge/docs-service.ts';
import type {DocsRepository} from '../src/knowledge/docs-service.ts';
const fixture = {actor:'synthetic-source',ledger:'decision' as const,title:'合成決議',body:'测试条目'};
const exact = reviewedDocumentDigest(fixture.ledger,fixture.title,fixture.body);
test('source approval requires the exact canonical content, independent of actor input', async()=>{
  const accept=createDocsAdmission(JSON.stringify([exact]));
  expect(await accept(fixture)).toBe('allow');
  expect(await accept({...fixture,body:fixture.body+'。'})).toBe('deny');
  expect(await accept({...fixture,ledger:'dispatch'})).toBe('deny');
});
test('deployment config errors and unknown sources close writes', async()=>{
  for(const value of [null,undefined,'','*','[',{},'[]','["*"]',JSON.stringify([exact,exact]),'x'.repeat(18001)])
    expect(await createDocsAdmission(value)(fixture)).toBe('deny');
});
test('even explicitly approved source is refused by credential scan before transaction',async()=>{
  for(const body of ['密码：合成数据','Bearer synthetic-fixture','客户资料：仅为测试']) {
    let invoked=false;
    const repo={transaction:()=>{invoked=true;throw Error('test')}} as unknown as DocsRepository;
    const admit=createDocsAdmission(JSON.stringify([reviewedDocumentDigest(fixture.ledger,fixture.title,body)]));
    const svc=new InternalDocs(repo,{enabled:()=>true,admit});
    await expect(svc.put({subject:fixture.actor,registered:true,allowed:true},{
      ledger:fixture.ledger,title:fixture.title,body,baseVersion:0,requestKey:crypto.randomUUID(),
    })).rejects.toThrow('content_denied');
    expect(invoked).toBe(false);
  }
});
