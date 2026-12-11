// Optional real-fork transport smoke. Set SCK_TEST_SURREAL_BIN to a trusted executable.
// Starts its OWN loopback-only ephemeral mem process; never accepts an endpoint or a user's credentials.
// Synthetic minimal test tables, not the production permission/restore contract.
import { expect, test } from 'bun:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Surreal } from 'surrealdb';
import { SurrealDocsRepository } from '../src/knowledge/surreal-docs.ts';
import { InternalDocs, type DocsTransaction } from '../src/knowledge/docs-service.ts';

async function port() {
 const s=createServer(); await new Promise<void>((resolve,reject)=>s.once('error',reject).listen(0,'127.0.0.1',resolve));
 const a=s.address(); await new Promise<void>(resolve=>s.close(()=>resolve()));if(!a||typeof a==='string')throw Error('fixture_port_failed');return a.port;
}
const bin=process.env.SCK_TEST_SURREAL_BIN;
test.skipIf(!bin)('real local WS/RECORD: idempotency, CAS, publish/search/retract, and durable audit', async()=>{
 if(!bin||!isAbsolute(bin))throw Error('fixture_binary_must_be_absolute');
 const dir=await mkdtemp(join(tmpdir(),'docs-synthetic-')),host='127.0.0.1:'+await port(),pw=randomBytes(24).toString('hex');
 const proc=Bun.spawn([bin,'start','memory','--bind',host,'--user','fixture','--pass',pw,'--log','error'],{env:{HOME:dir,TMPDIR:dir},cwd:dir,stdin:'ignore',stdout:'ignore',stderr:'ignore'});
 const root=new Surreal({streaming:false});
 try {
  let ready=false;
  for(let n=0;n<100;n++){if(proc.exitCode!==null)break;try{ready=(await fetch('http://'+host+'/health',{signal:AbortSignal.timeout(250)})).ok;}catch{}if(ready)break;await Bun.sleep(50);}
  expect(ready).toBe(true);
  const url='ws://'+host;await root.connect(url,{authentication:{username:'fixture',password:pw},reconnect:false});
  await root.query('DEFINE NAMESPACE fixture; USE NS fixture; DEFINE DATABASE smoke;'); await root.use({namespace:'fixture',database:'smoke'});
  for(const tbl of ['docs_actor','docs_document','docs_review','docs_version','docs_published','docs_outbox','docs_outbox_ack']){
    await root.query(`DEFINE TABLE ${tbl} SCHEMALESS PERMISSIONS FOR select,create,update,delete WHERE $auth.id = docs_actor:synthetic;`);
  }
  await root.query('DEFINE ANALYZER fixture_words TOKENIZERS blank FILTERS lowercase; DEFINE INDEX fixture_fts ON docs_published FIELDS search_terms FULLTEXT ANALYZER fixture_words BM25; DEFINE INDEX docs_request ON docs_version FIELDS author_ref,request_key UNIQUE; CREATE docs_actor:synthetic;');
  const key=randomBytes(32).toString('hex');
  // The key is short-lived random test-only data. Avoid debug logging SDK errors or test tokens.
  await root.query("DEFINE ACCESS smoke ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS256 KEY '"+key+"';");
  const part=(o:object)=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const stem=part({alg:'HS256',typ:'JWT'})+'.'+part({ns:'fixture',db:'smoke',ac:'smoke',id:'docs_actor:synthetic',exp:Math.floor(Date.now()/1000)+60});
  const jwt=stem+'.'+createHmac('sha256',key).update(stem).digest('base64url');
  const open=async()=>{const db=new Surreal({streaming:false});try{
    await db.connect(url,{reconnect:false});await db.authenticate(jwt);await db.use({namespace:'fixture',database:'smoke'});return db;
  }catch{await db.close().catch(()=>{});throw Error('fixture_auth_failed');}};
  const repo=new SurrealDocsRepository(open);
  const svc=new InternalDocs(repo,{enabled:()=>true,admit:async()=>'allow'});
  const bot={subject:'fixture-bot',registered:true,allowed:true},owner={subject:'fixture-owner',isOwner:true};
  const arg={baseVersion:0,title:'合成纸船',body:'纸船比赛使用再生纸',ledger:'decision',requestKey:randomUUID()};
  const first=await svc.put(bot,arg);
  expect(await svc.put(bot,arg)).toEqual(first);
  class StaleFirstLookup extends SurrealDocsRepository {
    private stale=true;
    override transaction<T>(run:(tx:DocsTransaction)=>Promise<T>) {
      return super.transaction(async tx=>{
        if(this.stale) {
          this.stale=false;
          // Model the loser having already read an older snapshot. The actual failing
          // CREATE, unique check/cancel, and second authenticated read use the real fork.
          tx.receipt=async()=>null;
        }
        return run(tx);
      });
    }
  }
  const loser=()=>new InternalDocs(new StaleFirstLookup(open),{enabled:()=>true,admit:async()=>'allow'});
  expect(await loser().put(bot,arg)).toEqual(first);
  await expect(loser().put(bot,{...arg,body:'另一段合成正文'})).rejects.toMatchObject({code:'conflict'});
  expect((await svc.search(bot,{query:'纸船比赛'})).hits).toHaveLength(0);
  const other={...bot,subject:'fixture-other'};
  const isolated=await svc.put(other,arg);
  expect(isolated.docId).not.toBe(first.docId);
  expect(await svc.put(other,arg)).toEqual(isolated);
  const second=await svc.put(bot,{...arg,docId:first.docId,title:'合成纸船二号',requestKey:randomUUID()});
  expect((await svc.listDrafts(owner,{})).drafts).toHaveLength(3);
  const compete=await Promise.allSettled([first,second].map(x=>svc.publish(owner,{draftId:x.draftId,baseVersion:0})));
  expect(compete.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect((await svc.get(bot,{docId:first.docId})).body).toBe(arg.body);
  expect((await svc.search(bot,{query:'纸船比赛'})).hits.map(h=>h.docId)).toEqual([first.docId]);
  await svc.retract(owner,{docId:first.docId,version:1});
  expect((await svc.search(bot,{query:'纸船比赛'})).hits).toHaveLength(0);
  await expect(svc.get(bot,{docId:first.docId})).rejects.toMatchObject({code:'not_found'});
  await expect(svc.search(bot,{query:'纸船比赛',cursor:first.docId})).rejects.toMatchObject({code:'invalid'});
  const events=await repo.pending();expect(events).toHaveLength(5);
  await repo.acknowledge(events[0].eventId);await repo.acknowledge(events[0].eventId);expect(await repo.pending()).toHaveLength(4);
 }finally{
  await root.close().catch(()=>{});proc.kill();await proc.exited;await rm(dir,{recursive:true,force:true});
 }
},30_000);
