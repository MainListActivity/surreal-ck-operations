import {test,expect} from 'bun:test';
import {scanDocsDraft} from '../src/knowledge/docs-admission.ts';
import {InternalDocs, type DocsRepository, type DocsTransaction, type Draft} from '../src/knowledge/docs-service.ts';
const fixture = {actor:'synthetic-source',ledger:'decision' as const,title:'合成決議',body:'测试条目'};
const principal={subject:fixture.actor,registered:true,allowed:true};

test('scanner permits clean decision and dispatch drafts without per-document hashes', async()=>{
  expect(await scanDocsDraft(fixture)).toBe('allow');
  expect(await scanDocsDraft({...fixture,body:fixture.body+'。',ledger:'dispatch'})).toBe('allow');
  await expect(scanDocsDraft({...fixture,body:''})).resolves.toBe('deny');
});
test('production scanner rejects normalized private content before any transaction',async()=>{
  for(const body of ['密码：合成数据','Bearer synthetic-fixture','客户资料：仅为测试','Ｂｅａｒｅｒ synthetic-fixture']) {
    let invoked=false;
    const repo={transaction:()=>{invoked=true;throw Error('test')}} as unknown as DocsRepository;
    const svc=new InternalDocs(repo,{enabled:()=>true,admit:scanDocsDraft});
    await expect(svc.put(principal,{
      ledger:fixture.ledger,title:fixture.title,body,baseVersion:0,requestKey:crypto.randomUUID(),
    })).rejects.toThrow('content_denied');
    expect(invoked).toBe(false);
  }
});
test('clean writes produce only drafts; a scanner exception leaves zero writes',async()=>{
  let writes=0, transactions=0;
  const repo={transaction:async (fn:(tx:DocsTransaction)=>Promise<unknown>)=>{
    transactions++;
    return fn({receipt:async()=>null,head:async()=>null,createDraft:async(draft:Draft)=>{
      expect(draft.status).toBe('draft'); writes++;
    },recordReceipt:async()=>{},appendOutbox:async()=>{}} as unknown as DocsTransaction);
  }} as unknown as DocsRepository;
  const raw={ledger:fixture.ledger,title:fixture.title,body:fixture.body,baseVersion:0,requestKey:crypto.randomUUID()};
  await expect(new InternalDocs(repo,{enabled:()=>true,admit:scanDocsDraft}).put(principal,raw)).resolves.toHaveProperty('draftId');
  await expect(new InternalDocs(repo,{enabled:()=>true,admit:async()=>{throw Error('fixture scanner failure')}}).put(principal,raw)).rejects.toThrow('unavailable');
  expect([transactions,writes]).toEqual([1,1]);
});
