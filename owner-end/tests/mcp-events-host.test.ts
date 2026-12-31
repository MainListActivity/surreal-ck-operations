import { expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { createMcpEventsHost, decodeEventsSecret, type EventTransportPorts } from '../src/mcp-events-host.ts';
const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
const proxyKey=randomBytes(32).toString('hex');
const publicIp={address:'8.8.8.8',family:4};
const endpoint='https://callback.example.com/mcp?q=private-value';
const sub='sub_fixture';
const eventId='evt_fixture';
function fixture(status=200,echo=true) {
 const received:{id:string;body:string;signature:string;time:string}[]=[];
 const ports:EventTransportPorts={
   resolve:async()=>[publicIp],
   async post(url,pin,h,body){
     expect(url.href).toBe(endpoint);
     expect(pin).toEqual(publicIp);
     expect(h['X-MCP-Subscription-Id']).toBe(sub);
     const id=h['webhook-id']!,time=h['webhook-timestamp']!,signature=h['webhook-signature']!;
     const expected=createHmac('sha256',decodeEventsSecret(secret)).update(id+'.'+time+'.'+body).digest('base64');
     expect(signature).toBe('v1,'+expected);
     received.push({id,body,signature,time});
     const value=JSON.parse(body);
     return {status,body:JSON.stringify({challenge:echo?value.challenge:'incorrect'})};
   },
 };
 return {host:createMcpEventsHost(proxyKey,ports),ports,received};
}
test('challenge echo is constant-time checked; payload and event id signed exactly',async()=>{
 const {host,received}=fixture(201);
 await host.verify(endpoint,secret,sub);
 expect(JSON.parse(received[0]!.body).type).toBe('verification');
 const event={name:'dual.task.available',eventId,data:{taskId:'test',project:'project',version:1,eventKind:'dispatch',at:'2026-01-01T00:00:00.000Z'}};
 expect(await host.deliver(endpoint,secret,sub,eventId,event)).toBe(true);
 expect(received[1]!.id).toBe(eventId);
 expect(JSON.parse(received[1]!.body)).toEqual(event);
});
test('challenge mismatch/HTTP redirect/rejection never activates',async()=>{
 await expect(fixture(200,false).host.verify(endpoint,secret,sub)).rejects.toThrow('challenge_failed');
 await expect(fixture(302).host.verify(endpoint,secret,sub)).rejects.toThrow('http_4xx');
 await expect(fixture(503).host.verify(endpoint,secret,sub)).rejects.toThrow('http_5xx');
 expect(await fixture(410).host.deliver(endpoint,secret,sub,eventId,{})).toBe(false);
});
test('private targets, mixed DNS answers, and non-HTTPS refused before network send',async()=>{
 let sends=0;
 const ports:EventTransportPorts={resolve:async()=>[publicIp,{address:'127.0.0.1',family:4}],post:async()=>{sends++;return {status:200,body:'{}'};}};
 const host=createMcpEventsHost(proxyKey,ports);
 for(const url of [endpoint,'http://callback.example.com/','https://127.0.0.1/','https://[::1]/','https://169.254.169.254/','https://user:pass@callback.example.com/','https://metadata.google.internal/']){
   await expect(host.verify(url,secret,sub)).rejects.toThrow();
 }
 expect(sends).toBe(0);
});
test('AEAD encryption rejects tamper, cross-binding and other host keys',()=>{
 const {host}=fixture();
 const sealed=host.seal(endpoint,secret,sub);
 expect(sealed).not.toContain(secret);expect(sealed).not.toContain(endpoint);
 expect(host.seal(endpoint,secret,sub)).not.toBe(sealed);
 expect(host.open(sealed,sub)).toEqual({url:endpoint,secret});
 expect(()=>host.open(sealed,'sub_other')).toThrow();
 expect(()=>createMcpEventsHost(randomBytes(32).toString('hex')).open(sealed,sub)).toThrow();
 const corrupted=Buffer.from(sealed,'base64url');corrupted[30]=corrupted[30]!^1;
 expect(()=>host.open(corrupted.toString('base64url'),sub)).toThrow();
});
test('peer exception contents never escape API',async()=>{
 const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async()=>{throw new Error('PRIVATE TEST VALUE');}});
 try{await host.verify(endpoint,secret,sub);throw new Error('did not fail');}catch(e){expect((e as Error).message).toBe('callback_endpoint_error');}
});

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
test('pinned local TLS fixture preserves original hostname, parses bounded response and ignores proxy',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'events-tls-fixture-'));
 let target:ReturnType<typeof Bun.serve>|undefined,proxy:ReturnType<typeof Bun.serve>|undefined;
 let legitimate=0,unexpected=0,proxyHits=0;
 try{
  const cert=join(dir,'fixture.crt'),key=join(dir,'fixture.key'),cfg=join(dir,'fixture.cnf');
  writeFileSync(cfg,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\nCN=events-fixture.invalid\n[v3]\nsubjectAltName=DNS:events-fixture.invalid\nbasicConstraints=CA:true\n');
  expect(Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',cfg,'-keyout',key,'-out',cert],{stdout:'ignore',stderr:'ignore'}).exitCode).toBe(0);
  target=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(key),cert:Bun.file(cert)},async fetch(req){
    const path=new URL(req.url).pathname;
    if(req.method==='POST'&&req.headers.get('host')?.startsWith('events-fixture.invalid:')&&req.headers.get('webhook-id')==='fixture'&&await req.text()==='{}')legitimate++;else unexpected++;
    if(path==='/redirect')return new Response(null,{status:302,headers:{location:'https://outside.invalid/'}});
    if(path==='/large')return new Response('x'.repeat(10000));
    return Response.json({challenge:'fixture'});
  }});
  proxy=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){proxyHits++;return new Response(null,{status:500});}});
  const module=fileURLToPath(new URL('../src/mcp-events-host.ts',import.meta.url));
  const src=`import {postPinnedEventHttps as post} from ${JSON.stringify(module)};
  const run=(host,p)=>post(new URL('https://'+host+':${target.port}/'+p),{address:'127.0.0.1',family:4},{'webhook-id':'fixture'},'{}',AbortSignal.timeout(3000)).catch(()=>null);
  console.log(JSON.stringify([await run('events-fixture.invalid','ok'),await run('wrong-fixture.invalid','must-not-send'),await run('events-fixture.invalid','redirect'),await run('events-fixture.invalid','large')]));
  `;
  const px='http://127.0.0.1:'+proxy.port;
  const child=Bun.spawn([process.execPath,'-e',src],{env:{PATH:process.env.PATH,NODE_EXTRA_CA_CERTS:cert,HTTPS_PROXY:px,https_proxy:px,HTTP_PROXY:px,http_proxy:px,NO_PROXY:'',no_proxy:''},stdout:'pipe',stderr:'ignore'});
  const actual=await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(actual)).toEqual([{status:200,body:'{"challenge":"fixture"}'},null,{status:302,body:''},null]);
  expect(legitimate).toBe(3);expect(unexpected).toBe(0);expect(proxyHits).toBe(0);
 }finally{target?.stop(true);proxy?.stop(true);rmSync(dir,{recursive:true,force:true});}
},15000);

test('delivery classifies retryable responses but never repeats an outbound attempt itself',async()=>{
 for(const [status,expected] of [[200,'accepted'],[429,'retry'],[500,'retry'],[503,'retry'],[410,'gone'],[413,'oversized'],[400,'stop'],[403,'stop'],[302,'stop']] as const){
  const {host,received}=fixture(status);
  expect(await host.deliverAttempt(endpoint,secret,sub,eventId,{})).toBe(expected);
  expect(received.length).toBe(1);
 }
 for(const [reason,expected] of [['connection_refused','retry'],['timeout','retry'],['tls_error','stop'],['untrusted peer message','stop']] as const){
  let attempts=0;
  const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async()=>{attempts++;throw new Error(reason);}});
  expect(await host.deliverAttempt(endpoint,secret,sub,eventId,{})).toBe(expected);
  expect(attempts).toBe(1);
 }
});

test('5-minute rotation grace supplied by caller signs identical body/timestamp with both keys',async()=>{
 const next='whsec_'+Buffer.alloc(32,9).toString('base64');
 const captured:{signatures:string;id:string;time:string;body:string}[]=[];
 const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async(_url,_ip,h,body)=>{
   captured.push({signatures:h['webhook-signature']!,id:h['webhook-id']!,time:h['webhook-timestamp']!,body});
   const value=JSON.parse(body);
   return {status:200,body:JSON.stringify({challenge:value.challenge})};
 }});
 const event={eventId,data:{taskId:'test'}};
 const signature=(key:string,row:(typeof captured)[number])=>'v1,'+createHmac('sha256',decodeEventsSecret(key)).update(row.id+'.'+row.time+'.'+row.body).digest('base64');
 expect(await host.deliver(endpoint,next,sub,eventId,event,secret)).toBe(true);
 const first=captured[0]!;
 expect(first.signatures).toBe(signature(next,first)+' '+signature(secret,first));
 expect(first.body).toBe(JSON.stringify(event));
 expect(await host.deliverAttempt(endpoint,next,sub,eventId,event)).toBe('accepted');
 expect(captured[1]!.signatures).toBe(signature(next,captured[1]!));
 expect(await host.deliverAttempt(endpoint,next,sub,eventId,event,next)).toBe('accepted');
 expect(captured[2]!.signatures).toBe(signature(next,captured[2]!));
 expect(await host.deliverAttempt(endpoint,next,sub,eventId,event,'invalid-old')).toBe('stop');
 expect(captured.length).toBe(3);
 await host.verify(endpoint,next,sub);
 expect(captured[3]!.signatures).toBe(signature(next,captured[3]!));
});

test('verification limiter caps 10 attempts per destination regardless of path/principal',async()=>{
 let sends=0;
 const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async(_u,_a,_h,body)=>{sends++;return {status:200,body:JSON.stringify({challenge:JSON.parse(body).challenge})};}});
 for(let i=0;i<10;i++)await host.verify('https://callback.example.com/'+i,secret,sub,'principal'+i);
 await expect(host.verify('https://callback.example.com/other',secret,sub,'other')).rejects.toThrow('verification_limit');
 expect(sends).toBe(10);
});
test('verification limiter reserves at most 3 in-flight slots per principal and releases on failure',async()=>{
 let sends=0;
 let release!:()=>void;
 const hold=new Promise<void>(resolve=>{release=resolve;});
 const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async(_u,_a,_h,body)=>{sends++;await hold;return {status:200,body:JSON.stringify({challenge:JSON.parse(body).challenge+'wrong'})};}});
 const jobs=[0,1,2].map(i=>host.verify('https://callback'+i+'.example.com/',secret,sub,'principal').catch(error=>error.message));
 await expect(host.verify('https://callback3.example.com/',secret,sub,'principal')).rejects.toThrow('verification_limit');
 release();
 expect(await Promise.all(jobs)).toEqual(['challenge_failed','challenge_failed','challenge_failed']);
 expect(await host.verify('https://callback3.example.com/',secret,sub,'principal').catch(error=>error.message)).toBe('challenge_failed');
 expect(sends).toBe(4);
});
test('verification limiter counts three principal-host failures and ten global failures',async()=>{
 let sends=0;
 const host=createMcpEventsHost(proxyKey,{resolve:async()=>[publicIp],post:async()=>{sends++;return {status:403,body:'{}'};}});
 for(let i=0;i<3;i++)await expect(host.verify('https://callback.example.com/'+i,secret,sub,'principal')).rejects.toThrow('http_4xx');
 await expect(host.verify('https://callback.example.com/new',secret,sub,'principal')).rejects.toThrow('verification_limit');
 for(let i=0;i<7;i++)await expect(host.verify('https://other'+i+'.example.com/',secret,sub,'principal')).rejects.toThrow('http_4xx');
 await expect(host.verify('https://fresh.example.com/',secret,sub,'principal')).rejects.toThrow('verification_limit');
 expect(sends).toBe(10);
});
