// Isolated process: model a fast/slow Mac without changing wall time in
// the real DB, HTTP gateway or any concurrent test. Loopback fixtures only.
import {Surreal} from 'surrealdb';
import {OpsJobRunner} from '../../../src/cloud/ops-jobs.ts';
import {executeMcpBoundJob} from '../../../src/mcp-bound-exec.ts';
import {sendEgoExecutorWake} from '../../../src/runner/executor-wake.ts';
import {isoDateTimeOf} from '../../../src/iso-time.ts';
const [url,ns,offsetRaw,runner]=process.argv.slice(2),offset=Number(offsetRaw);
if(new URL(url!).hostname!=='127.0.0.1'||ns!=='stage3b_wake_fixture'||![-25000,25000].includes(offset))throw Error('fixture only');
const db=new Surreal(),realNow=Date.now.bind(Date);
await db.connect(url!);
try{
  await db.signin({username:'root',password:'synthetic-only-wake-fork'});await db.use({namespace:ns!,database:'main'});
  Date.now=()=>realNow()+offset;
  let delivered=0,localRemaining:number|undefined,dbRemaining:number|undefined;
  const unused=async()=>{throw Error('unused');};
  const r=new OpsJobRunner({db,runner:runner!,runnerOnlyCommands:new Set(),runnerOnly:unused,opsCall:unused,hostExec:unused,
    mcpBound:({actor,jobId,command,input})=>executeMcpBoundJob(command,input,{db,now:Date.now,ops:{mcpBoundCall:unused},
      executorWake:{runnerId:runner!,actor,jobId,deliver:async(channel,delivery)=>{
        if(channel.kind!=='runner_web_bridge')throw Error('fixture only');
        delivered++;
        const [stamp]=await db.query<[string]>('RETURN <string>time::now();');
        dbRemaining=Date.parse(String(input.expiresAt))-Date.parse(isoDateTimeOf(stamp));
        localRemaining=Date.parse(delivery.expiresAt)-Date.now();
        return sendEgoExecutorWake(channel,delivery);
      }}})});
  const drained=await r.drain();console.log(JSON.stringify({drained,delivered,localRemaining,dbRemaining}));
}finally{Date.now=realNow;await db.close();}
