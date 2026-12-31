// Node-only native transport. The configured endpoint is a capability, never an ops_job field.
// Resolve all addresses once. Connect using the chosen numeric IP (no second DNS lookup),
// retain the registered hostname for the HTTP Host, TLS SNI and hostname verification.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { postPinnedWakeHttps } from './executor-wake-https.ts';
import { isPublicWakeAddress, type ExecutorWakeChannel } from '../executor-wake-channel.ts';
import type { WakeResult } from '../mcp-bound-jobs.ts';
type Webhook=Extract<ExecutorWakeChannel,{kind:'webhook'}>;
type Payload={event:string;taskId:string;version:number;project:string;wakeId:string;at:string};
type Address={address:string;family:number};
export interface WakeWebhookPorts {
  resolve(host:string):Promise<Address[]>;
  post(url:URL,pinned:Address,body:string,auth:string|undefined,signal:AbortSignal):Promise<number>;
  secret(alias:string):string|undefined;
}
const nativePorts:WakeWebhookPorts={
  resolve:async host=>lookup(host,{all:true,verbatim:true}),
  post:postPinnedWakeHttps,
  secret:alias=>process.env['SCK_WAKE_WEBHOOK_AUTH_'+alias],
};
const failure=(reason:string):WakeResult=>({status:'failed',at:new Date().toISOString(),reason});
export async function sendExecutorWebhook(channel:Webhook, metadata:Payload,
    expiresAt:string, ports:WakeWebhookPorts=nativePorts):Promise<WakeResult>{
  const end=Math.min(Date.now()+5_000,Date.parse(expiresAt));
  if(!Number.isFinite(end)||end<=Date.now())return failure('deadline');
  const ctl=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),Math.max(1,end-Date.now()));
  let expired!:()=>void;
  const timedOut=new Promise<never>((_,reject)=>{expired=()=>reject(new Error('deadline'));ctl.signal.addEventListener('abort',expired,{once:true});});
  try{
    const url=new URL(channel.url),host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
    if(url.protocol!=='https:'||url.username||url.password||url.hash||host.includes('%')||
      host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||
      host==='metadata.google.internal'||host.endsWith('.')||(!isIP(host)&&!host.includes('.')))
      return failure('webhook_destination_refused');
    const literal=isIP(host);
    const ips=literal?[{address:host,family:literal}]:await Promise.race([ports.resolve(host),timedOut]);
    if(!ips.length||ips.length>64||ips.some(a=>!a||!isIP(a.address)||isIP(a.address)!==a.family||!isPublicWakeAddress(a.address)))
      return failure('webhook_destination_refused');
    if(ctl.signal.aborted||Date.now()>=end)return failure('deadline');
    let authorization:string|undefined;
    if(channel.authHeaderSecretRef!==undefined){
      if(!/^[A-Z][A-Z0-9_]{0,63}$/.test(channel.authHeaderSecretRef))return failure('webhook_secret_unavailable');
      authorization=ports.secret(channel.authHeaderSecretRef);
      if(!authorization||authorization.length>4096||!/^[!-~][ -~]*$/.test(authorization))return failure('webhook_secret_unavailable');
    }
    // Explicit projection prevents future metadata additions reaching a third party.
    const {event,taskId,version,project,wakeId,at}=metadata;
    const code=await Promise.race([ports.post(url,ips[0]!,JSON.stringify({event,taskId,version,project,wakeId,at}),authorization,ctl.signal),timedOut]);
    return code>=200&&code<300?{status:'sent',at:new Date().toISOString()}:failure('upstream_refused');
  }catch{return failure(ctl.signal.aborted?'deadline':'unavailable');}
  finally{clearTimeout(timer);ctl.signal.removeEventListener('abort',expired);ctl.abort();}
}
