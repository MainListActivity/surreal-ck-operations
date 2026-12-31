// VPS host capability. Never import this module through the Worker/browser runtime graph.
import { createHash, createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { connect, checkServerIdentity } from 'node:tls';
import { isPublicWakeAddress, parseExecutorWakeChannel, type ExecutorWakeChannel } from '../../src/executor-wake-channel.ts';
import { sendExecutorWebhook } from '../../src/runner/executor-webhook.ts';
import type { WakeResult } from '../../src/mcp-bound-jobs.ts';

type Address = {address:string;family:number};
type Headers = Record<string,string>;
type CallbackReply = {status:number;body:string};
type StaticChannel=Extract<ExecutorWakeChannel,{kind:'webhook'}>;
type StaticPayload={event:string;taskId:string;version:number;project:string;wakeId:string;at:string};
export interface EventTransportPorts {
  resolve(host:string):Promise<Address[]>;
  post(url:URL,pinned:Address,headers:Headers,body:string,signal:AbortSignal):Promise<CallbackReply>;
}
export interface McpEventsHost {
  seal(url:string,secret:string,binding:string):string;
  open(ciphertext:string,binding:string):{url:string;secret:string};
  verify(url:string,secret:string,subscriptionId:string,principal?:string):Promise<void>;
  deliver(url:string,secret:string,subscriptionId:string,eventId:string,body:Record<string,unknown>,previousSecret?:string):Promise<boolean>;
  deliverAttempt(url:string,secret:string,subscriptionId:string,eventId:string,body:Record<string,unknown>,previousSecret?:string):Promise<"accepted"|"retry"|"gone"|"oversized"|"stop">;
  staticWebhook(channel:StaticChannel,metadata:StaticPayload,expiresAt:string):Promise<WakeResult>;
}
const MAX_REPLY=8192, MAX_WIRE=32768, DEADLINE_MS=5000;
// Bounded rolling windows on the VPS. A restart clears this soft limiter, never the durable subscription cap.
const VERIFICATION_WINDOW_MS=60_000, MAX_REMEMBERED=10_000;
type VerifyCounter={at:number[];active:number};
function verificationLimiter(){
  const counters=new Map<string,VerifyCounter>();
  function hash(parts:string[]):string{return createHash('sha256').update(JSON.stringify(parts)).digest('hex');}
  function reserve(host:string,principal:string):(failed:boolean)=>void{
    const now=performance.now(),floor=now-VERIFICATION_WINDOW_MS;
    const ids=[hash(['host',host]),hash(['principal',principal]),hash(['principal-host',principal,host])];
    for(const [id,c] of counters){
      c.at=c.at.filter(t=>t>floor);
      if(!c.active&&!c.at.length)counters.delete(id);
    }
    const missing=ids.filter(id=>!counters.has(id)).length;
    const [destination,actor,pair]=ids.map(id=>counters.get(id)??{at:[],active:0}) as [VerifyCounter,VerifyCounter,VerifyCounter];
    // Reserve failure capacity as well as concurrent capacity; concurrent failures
    // cannot outrun the admitted per-principal / per-destination limits.
    if(counters.size+missing>MAX_REMEMBERED||destination.at.length>=10||actor.active>=3||
       actor.at.length+actor.active>=10||pair.at.length+pair.active>=3)throw new Error('verification_limit');
    for(const [i,c] of [destination,actor,pair].entries())counters.set(ids[i]!,c);
    destination.at.push(now);
    destination.active++;actor.active++;pair.active++;
    let released=false;
    return failed=>{
      if(released)return;released=true;
      destination.active--;actor.active--;pair.active--;
      if(failed){const at=performance.now();actor.at.push(at);pair.at.push(at);}
    };
  }
  return reserve;
}
const SAFE_ID=/^[A-Za-z0-9_.:-]{1,200}$/;
function denied():never {throw new Error('callback_endpoint_error');}
export function decodeEventsSecret(secret:string):Buffer {
  if(typeof secret!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)||secret.length>100) return denied();
  const enc=secret.slice(6),key=Buffer.from(enc,'base64');
  if(key.length<24||key.length>64||key.toString('base64')!==enc) return denied();
  return key;
}
function addressKey(value:string|undefined):string|undefined{
  if(!value)return;
  if(isIP(value)===4)return value;
  if(value.startsWith('::ffff:')&&isIP(value.slice(7))===4)return value.slice(7);
  if(isIP(value)!==6||value.includes('%'))return;
  return new URL('https://['+value+']/').hostname;
}
function decodeChunked(raw:Buffer):Buffer|undefined {
  let pos=0,total=0;const chunks:Buffer[]=[];
  for(;;){
    const line=raw.indexOf('\r\n',pos);
    if(line<0){if(raw.length-pos>128)return denied();return;}
    const m=/^([0-9a-f]{1,8})(?:;[ -~]{0,100})?$/i.exec(raw.toString('latin1',pos,line));
    if(!m)return denied();
    const len=parseInt(m[1]!,16);pos=line+2;
    if(len===0){
      // Bounded trailers. Do not accept extra messages after a complete response.
      if(raw.length-pos<2)return;
      if(raw.subarray(pos,pos+2).toString()==='\r\n')return Buffer.concat(chunks);
      const trailer=raw.indexOf('\r\n\r\n',pos);
      if(trailer<0)return;return Buffer.concat(chunks);
    }
    total+=len;if(total>MAX_REPLY)return denied();
    if(raw.length<pos+len+2)return;
    if(raw.toString('latin1',pos+len,pos+len+2)!=='\r\n')return denied();
    chunks.push(raw.subarray(pos,pos+len));pos+=len+2;
  }
}
/** Bounded HTTP/1.1 parser on a direct TLS connection. No ambient proxy or redirects.
 * DNS validation belongs to send(), before this low-level socket primitive. */
export function postPinnedEventHttps(url:URL,ip:Address,headers:Headers,body:string,signal:AbortSignal):Promise<CallbackReply>{
  return new Promise((resolve,reject)=>{
    if(signal.aborted||isIP(ip.address)!==ip.family||!ip.family)return reject(new Error('timeout'));
    const host=url.hostname.replace(/^\[|\]$/g,'');
    const target=url.pathname+url.search;
    if(url.protocol!=='https:'||url.username||url.password||url.hash||/[\s\x00-\x1f\x7f]/.test(url.host+target)||
      Object.entries(headers).some(([k,v])=>!['webhook-id','webhook-timestamp','webhook-signature','X-MCP-Subscription-Id'].includes(k)||!v||v.length>4096||(k==='webhook-signature'?!/^v1,[A-Za-z0-9+/]{43}=(?: v1,[A-Za-z0-9+/]{43}=)?$/.test(v):!/^[!-~]+$/.test(v))))return reject(new Error('callback_endpoint_error'));
    const socket=connect({host:ip.address,port:Number(url.port||443),servername:isIP(host)?undefined:host,minVersion:'TLSv1.2',rejectUnauthorized:true,ALPNProtocols:['http/1.1'],checkServerIdentity:(_name,cert)=>checkServerIdentity(host,cert)});
    let done=false,sent=false,wire=Buffer.alloc(0);
    const finish=(reply?:CallbackReply,reason='connection_refused')=>{
      if(done)return;done=true;signal.removeEventListener('abort',abort);socket.destroy();
      if(reply)resolve(reply);else reject(new Error(reason));
    };
    const abort=()=>finish(undefined,'timeout');
    signal.addEventListener('abort',abort,{once:true});
    const parse=(closed:boolean)=>{
      try{
        const split=wire.indexOf('\r\n\r\n');
        if(split<0){if(closed||wire.length>MAX_REPLY)finish();return;}
        if(split>MAX_REPLY)return finish();
        const lines=wire.toString('latin1',0,split).split('\r\n');
        const match=/^HTTP\/1\.[01] ([2-5][0-9]{2})(?:[ \t].*)?$/.exec(lines.shift()??'');
        if(!match)return finish();
        const status=Number(match[1]);
        if(status<200||status>=300)return finish({status,body:''});
        let length:number|undefined,chunked=false;
        for(const line of lines){
          const h=/^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/.exec(line);if(!h)return finish();
          const name=h[1]!.toLowerCase(),value=h[2]!.trim();
          if(name==='content-length'){if(length!==undefined||!/^\d{1,8}$/.test(value))return finish();length=Number(value);}
          if(name==='transfer-encoding'){if(chunked||value.toLowerCase()!=='chunked')return finish();chunked=true;}
        }
        if(chunked&&length!==undefined||length!==undefined&&length>MAX_REPLY)return finish();
        const raw=wire.subarray(split+4);
        let payload:Buffer|undefined;
        if(status===204||status===205)payload=Buffer.alloc(0);
        else if(chunked)payload=decodeChunked(raw);
        else if(length!==undefined){if(raw.length>=length)payload=raw.subarray(0,length);}
        else {if(raw.length>MAX_REPLY)return finish();if(closed)payload=raw;}
        if(payload!==undefined)return finish({status,body:payload.toString('utf8')});
        if(closed)return finish();
      }catch{finish();}
    };
    socket.once('error',(error:NodeJS.ErrnoException)=>finish(undefined, error.code==='ETIMEDOUT'?'timeout':error.code==='ECONNREFUSED'||error.code==='ECONNRESET'||error.code==='EHOSTUNREACH'||error.code==='ENETUNREACH'?'connection_refused':'tls_error'));socket.once('end',()=>parse(true));socket.once('close',()=>parse(true));
    socket.once('secureConnect',()=>{
      try{
        if(done||signal.aborted||!socket.authorized||addressKey(socket.remoteAddress)!==addressKey(ip.address)||checkServerIdentity(host,socket.getPeerCertificate())!==undefined)return finish(undefined,'tls_error');
        sent=true;
        socket.write('POST '+target+' HTTP/1.1\r\nHost: '+url.host+'\r\nContent-Type: application/json\r\nContent-Length: '+Buffer.byteLength(body)+'\r\nConnection: close\r\n'+Object.entries(headers).map(([k,v])=>k+': '+v+'\r\n').join('')+'\r\n'+body);
      }catch{finish();}
    });
    socket.on('data',(chunk:Buffer)=>{if(done)return;if(!sent||wire.length+chunk.length>MAX_WIRE)return finish();wire=Buffer.concat([wire,chunk]);parse(false);});
    if(signal.aborted)abort();
  });
}
const nativePorts:EventTransportPorts={resolve:host=>lookup(host,{all:true,verbatim:true}),post:postPinnedEventHttps};
function signedHeaders(secret:string,subscriptionId:string,eventId:string,body:string,previousSecret?:string):Headers{
  if(!SAFE_ID.test(subscriptionId)||!SAFE_ID.test(eventId))return denied();
  const timestamp=String(Math.floor(Date.now()/1000));
  const current=decodeEventsSecret(secret), old=previousSecret===undefined?undefined:decodeEventsSecret(previousSecret);
  const sign=(key:Buffer)=>'v1,'+createHmac('sha256',key).update(eventId+'.'+timestamp+'.'+body).digest('base64');
  const signature=sign(current)+(old&&!old.equals(current)?' '+sign(old):'');
  return {'webhook-id':eventId,'webhook-timestamp':timestamp,'webhook-signature':signature,'X-MCP-Subscription-Id':subscriptionId};
}
export function createMcpEventsHost(proxyKey:string,ports:EventTransportPorts=nativePorts):McpEventsHost{
  if(typeof proxyKey!=='string'||proxyKey.trim()!==proxyKey||proxyKey.length<32)throw new Error('events_host_unavailable');
  // Separate key domain; never store the server's proxy credential or its digest.
  const key=Buffer.from(hkdfSync('sha256',Buffer.from(proxyKey),'sck-events-host-v1','subscription-aead',32));
  const reserveVerification=verificationLimiter();
  async function send(rawUrl:string,secret:string,subscriptionId:string,id:string,body:Record<string,unknown>,previousSecret?:string):Promise<CallbackReply>{
    const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),DEADLINE_MS);
    let onAbort!:()=>void;
    const timeout=new Promise<never>((_,reject)=>{onAbort=()=>reject(new Error('timeout'));abort.signal.addEventListener('abort',onAbort,{once:true});});
    try{
      const channel=parseExecutorWakeChannel({kind:'webhook',url:rawUrl});
      if(channel.kind!=='webhook')return denied();
      const url=new URL(channel.url),host=url.hostname.replace(/^\[|\]$/g,'');
      const family=isIP(host);
      const addresses=family?[{address:host,family}]:await Promise.race([ports.resolve(host),timeout]);
      if(!addresses.length||addresses.length>64||addresses.some(ip=>!ip||!isPublicWakeAddress(ip.address)||isIP(ip.address)!==ip.family))return denied();
      if(abort.signal.aborted)throw new Error('timeout');
      const payload=JSON.stringify(body);
      if(Buffer.byteLength(payload)>262144)return denied();
      return await Promise.race([ports.post(url,addresses[0]!,signedHeaders(secret,subscriptionId,id,payload,previousSecret),payload,abort.signal),timeout]);
    }catch(e){
      // Never forward peer errors (which can contain a URL, response, or signature).
      const r=e instanceof Error?e.message:'';
      throw new Error(abort.signal.aborted||r==='timeout'?'timeout':r==='tls_error'?'tls_error':r==='connection_refused'?'connection_refused':'callback_endpoint_error');
    }finally{clearTimeout(timer);abort.signal.removeEventListener('abort',onAbort);abort.abort();}
  }
  async function deliverAttempt(url:string,secret:string,subscriptionId:string,eventId:string,body:Record<string,unknown>,previousSecret?:string):Promise<"accepted"|"retry"|"gone"|"oversized"|"stop">{
    try{
      const {status}=await send(url,secret,subscriptionId,eventId,body,previousSecret);
      if(status>=200&&status<300)return "accepted";
      if(status===410)return "gone";
      if(status===413)return "oversized";
      if(status===429||status>=500)return "retry";
      return "stop";
    }catch(e){
      const reason=e instanceof Error?e.message:"";
      return reason==="timeout"||reason==="connection_refused"?"retry":"stop";
    }
  }
  return {
    seal(url,secret,binding){
      decodeEventsSecret(secret);
      parseExecutorWakeChannel({kind:'webhook',url});
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(Buffer.from('mcp-events-v1:'+binding));
      const encrypted=Buffer.concat([cipher.update(JSON.stringify({url,secret}),'utf8'),cipher.final()]);
      return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
    },
    open(ciphertext,binding){
      try{
        if(typeof ciphertext!=='string'||ciphertext.length>8192||!/^[A-Za-z0-9_-]+$/.test(ciphertext))return denied();
        const packed=Buffer.from(ciphertext,'base64url');
        const decipher=createDecipheriv('aes-256-gcm',key,packed.subarray(0,12));
        decipher.setAAD(Buffer.from('mcp-events-v1:'+binding));decipher.setAuthTag(packed.subarray(12,28));
        const value=JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)),decipher.final()]).toString('utf8'));
        decodeEventsSecret(value.secret);parseExecutorWakeChannel({kind:'webhook',url:value.url});
        return {url:value.url,secret:value.secret};
      }catch{return denied();}
    },
    async verify(url,secret,subscriptionId,principal=subscriptionId){
      const channel=parseExecutorWakeChannel({kind:'webhook',url});
      if(channel.kind!=='webhook')return denied();
      const hostname=new URL(channel.url).hostname.toLowerCase();
      const release=reserveVerification(hostname,principal);
      let failed=true;
      try{
        const challenge=randomBytes(32).toString('base64url');
        const reply=await send(url,secret,subscriptionId,'verify_'+randomBytes(16).toString('hex'),{type:'verification',challenge});
        if(reply.status<200||reply.status>=300)throw new Error(reply.status>=500?'http_5xx':'http_4xx');
        let echo:unknown;try{echo=JSON.parse(reply.body).challenge;}catch{}
        if(typeof echo!=='string'||Buffer.byteLength(echo)!==Buffer.byteLength(challenge)||!timingSafeEqual(Buffer.from(echo),Buffer.from(challenge)))throw new Error('challenge_failed');
        failed=false;
      }finally{release(failed);}
    },
    async deliver(url,secret,subscriptionId,eventId,body,previousSecret){
      return await deliverAttempt(url,secret,subscriptionId,eventId,body,previousSecret)==="accepted";
    },
    deliverAttempt,
    staticWebhook:sendExecutorWebhook,
  };
}
