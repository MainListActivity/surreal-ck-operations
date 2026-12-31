/** Owner-controlled configuration. Pure Web APIs only: this module is shared with the Worker.
 * DNS checks below are lexical only; the sender must also check, pin and verify its actual peer. */
import { CompanyError } from './core-errors.ts';

export type ExecutorWakeChannel =
  | {kind:'pull_only'}
  | {kind:'webhook';url:string;authHeaderSecretRef?:string};
export type ExecutorWakeChannelView =
  | {kind:'pull_only'}
  | {kind:'webhook';configured:true;host:string};

const invalid=():never=>{throw new CompanyError('invalid','invalid: 执行者唤醒渠道配置无效');};
const exact=(obj:Record<string,unknown>,keys:string[])=>Object.keys(obj).every(k=>keys.includes(k));
/** A conservative subset of public, routable addresses. Documentation, shared, transition,
 * loopback, IPv4-mapped and other special space are deliberately unavailable to webhooks. */
export function isPublicWakeAddress(value:string):boolean {
  if(value.includes(':')){
    const host=value.startsWith('[')&&value.endsWith(']')?value.slice(1,-1):value;
    if(host.includes('%')||!host.includes(':')||!/^[a-f0-9:.]+$/i.test(host))return false;
    let normalized:string;
    try{normalized=new URL('https://['+host+']/').hostname.slice(1,-1).toLowerCase();}catch{return false;}
    const first=parseInt(normalized.split(':')[0]!,16);
    if(!(first>=0x2000&&first<=0x3fff))return false;
    // 2001::/23 special-purpose (incl. Teredo), benchmarking/docs/6to4 & 3fff::/20 docs.
    const second=parseInt(normalized.split(':')[1]||'0',16);
    return !(first===0x2001&&(second<0x200||second===0xdb8))&&first!==0x2002&&!(first===0x3fff&&second<0x1000);
  }
  if(!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value))return false;
  const [a,b,c,d]=value.split('.').map(Number);
  if(a===undefined||b===undefined||c===undefined||d===undefined||[a,b,c,d].some(n=>n>255))return false;
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||
    (a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||
    (a===192&&b===0&&(c===0||c===2))||(a===192&&b===88&&c===99)||
    (a===198&&(b===18||b===19||b===51&&c===100))||(a===203&&b===0&&c===113)||
    value==='168.63.129.16');
}

function publicHttps(raw:unknown):string {
  if(typeof raw!=='string'||raw.length>2048||!/^https:\/\//i.test(raw)||
    /[\s\\\p{Cc}\p{Cf}\p{Cs}]/u.test(raw)||raw.includes('#')||/%(?:00|0a|0d)/i.test(raw))return invalid();
  let u:URL;try{u=new URL(raw);}catch{return invalid();}
  if(u.protocol!=='https:'||u.username||u.password||raw.slice(8).split(/[/?#]/,1)[0]?.includes('@'))return invalid();
  const h=u.hostname.toLowerCase().replace(/\.$/,'');
  if(u.hostname.endsWith('.'))u.hostname=h;
  if(h.startsWith('[')||/^\d+(?:\.\d+){3}$/.test(h)){if(!isPublicWakeAddress(h))return invalid();}
  else if(h.length>253||!h.includes('.')||h.split('.').some(l=>!/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(l))||
    /(?:^|\.)(?:localhost|local|internal|intranet|lan|corp|home|home\.arpa|localdomain)$/.test(h)||
    /^(?:metadata|instance-data)(?:\.|$)/.test(h))return invalid();
  return u.href;
}

/** Recognition only: never parse or expose retired delivery selectors. */
export function hasRetiredExecutorWakeChannel(raw:unknown):boolean {
  return raw!==null&&typeof raw==='object'&&!Array.isArray(raw)&&(raw as Record<string,unknown>).kind==='runner_web_bridge';
}

/** Writes must be explicit. A retired channel is invalid, even if shaped like old stored data. */
export function parseExecutorWakeChannelInput(raw:unknown):ExecutorWakeChannel {
  if(raw===undefined||raw===null)return {kind:'pull_only'};
  if(typeof raw!=='object'||Array.isArray(raw))return invalid();
  const v=raw as Record<string,unknown>;
  if(v.kind==='pull_only'&&exact(v,['kind']))return {kind:'pull_only'};
  if(v.kind==='webhook'&&exact(v,['kind','url','authHeaderSecretRef'])){
    if(v.authHeaderSecretRef!==undefined&&(typeof v.authHeaderSecretRef!=='string'||!/^[A-Z][A-Z0-9_]{0,63}$/.test(v.authHeaderSecretRef)))return invalid();
    return {kind:'webhook',url:publicHttps(v.url),...(typeof v.authHeaderSecretRef==='string'?{authHeaderSecretRef:v.authHeaderSecretRef}:{})};
  }
  return invalid();
}

/** Rollout-compatible read parser. Only the known retired kind degrades to pull-only. */
export function parseExecutorWakeChannel(raw:unknown):ExecutorWakeChannel {
  if(hasRetiredExecutorWakeChannel(raw))return {kind:'pull_only'};
  return parseExecutorWakeChannelInput(raw);
}

export function executorWakeChannelView(raw:unknown):ExecutorWakeChannelView {
  const value=parseExecutorWakeChannel(raw);
  if(value.kind==='pull_only')return value;
  return {kind:value.kind,configured:true,host:new URL(value.url).host};
}
