import { test,expect } from 'bun:test';
import { sendExecutorWebhook,type WakeWebhookPorts } from '../src/runner/executor-webhook.ts';
import { MCP_EXECUTOR_WAKE_JOB,parseMcpExecutorWakeJobInput,mcpBoundJobResultAuditSafe } from '../src/mcp-bound-jobs.ts';
const channel={kind:'webhook' as const,url:'https://hooks.example.com/socket/wake?route=synth',authHeaderSecretRef:'FIXTURE'};
const event={event:'dispatch',taskId:crypto.randomUUID(),version:3,project:'sck_company',wakeId:crypto.randomUUID(),at:new Date().toISOString()};
const fresh=()=>new Date(Date.now()+15000).toISOString();
function probe(code=204,ips=[{address:'8.8.4.4',family:4}]){
  const calls:string[]=[];let posted=0,dns=0,read=0;
  const ports:WakeWebhookPorts={
    resolve:async h=>{expect(h).toBe('hooks.example.com');dns++;return ips;},
    secret:alias=>{expect(alias).toBe('FIXTURE');read++;return 'synthetic-only';},
    post:async(u,ip,body,auth,signal)=>{
      expect(ip).toEqual(ips[0]!);expect(u.host).toBe('hooks.example.com');expect(auth).toBe('synthetic-only');
      expect(signal.aborted).toBeFalse();posted++;calls.push(body);return code;
    }};
  return {ports,calls,counts:()=>[dns,read,posted]};
}
test('webhook pinned target, exact six fields, single send/no retries or redirects, no secret metadata in result',async()=>{
  for(const [code,status] of [[200,'sent'],[204,'sent'],[301,'failed'],[307,'failed'],[401,'failed'],[503,'failed']] as const){
    const q=probe(code);
    const withExtra={...event,instruction:'fixture-do-not-send',credential:'fixture-private'};
    const result=await sendExecutorWebhook(channel,withExtra,fresh(),q.ports);
    expect(result.status).toBe(status);expect(q.counts()).toEqual([1,1,1]);expect(q.calls.map(s=>JSON.parse(s))).toEqual([event]);
    expect(JSON.stringify(result)).not.toContain('socket');expect(JSON.stringify(result)).not.toContain('synthetic');
  }
});
test('mixed/private/non-standard answers and mismatched address family are refused before any header or socket',async()=>{
  for(const [address,family] of [['127.0.0.1',4],['169.254.169.254',4],['10.0.0.8',4],['100.64.0.25',4],['::ffff:7f00:1',6],['fd00::2',6],['fe80::1',6],['2002:c0a8:0001::',6],['8.8.4.4',6]] as const){
    const q=probe(200,[{address:'8.8.4.4',family:4},{address,family}]);
    expect(await sendExecutorWebhook(channel,event,fresh(),q.ports)).toMatchObject({status:'failed',reason:'webhook_destination_refused'});
    expect(q.counts()).toEqual([1,0,0]);
  }
});
test('incomplete or expired secret resolution, failed response, exhausted deadline produce no unsafe metadata or side effect',async()=>{
  const q=probe();
  const expired=await sendExecutorWebhook(channel,event,new Date(Date.now()-1000).toISOString(),q.ports);
  expect(expired.status).toBe('failed');expect(q.counts()).toEqual([0,0,0]);
  for(const value of [undefined,'\nHeader: append','',String.fromCharCode(0)]){
    const result=await sendExecutorWebhook(channel,event,fresh(),{...q.ports,secret:()=>value});
    expect(result).toMatchObject({status:'failed',reason:'webhook_secret_unavailable'});
  }
  expect(q.counts()[2]).toBe(0);
  const late=await sendExecutorWebhook(channel,event,new Date(Date.now()+30).toISOString(),{...q.ports,resolve:()=>new Promise(r=>setTimeout(()=>r([{address:'8.8.4.4',family:4}]),50))});
  expect(late).toMatchObject({status:'failed',reason:'deadline'});await Bun.sleep(50);expect(q.counts()[2]).toBe(0);
});
test('immutable MCP job includes only its binding; secret-bearing/unsafe names never make it into stored result',()=>{
  const job={subject:'agent_coord',sessionId:'fixture-session',tenantId:'fixture-company',scope:'product.iterate',executorSub:'agent_exec',taskId:event.taskId,version:3,project:event.project,projects:[event.project],roles:['qa'],expiresAt:fresh(),wakeKind:'webhook',wakeId:event.wakeId};
  expect(parseMcpExecutorWakeJobInput(job).wakeKind).toBe('webhook');
  expect(()=>parseMcpExecutorWakeJobInput({...job,wakeKind:'runner_web_bridge'})).toThrow();
  for(const extra of ['command','script','url','instruction','headers','runnerId','channel'])expect(()=>parseMcpExecutorWakeJobInput({...job,[extra]:'private-fixture'})).toThrow();
  expect(()=>parseMcpExecutorWakeJobInput({...job,projects:['other']})).toThrow();
  expect(()=>parseMcpExecutorWakeJobInput({...job,taskId:'not-an-id'})).toThrow();
  expect(mcpBoundJobResultAuditSafe(MCP_EXECUTOR_WAKE_JOB,{status:'busy_generating',at:event.at,reason:'secret=oops',url:'private-fixture'})).toEqual({status:'busy_generating',at:event.at});
});
