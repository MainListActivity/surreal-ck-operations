// Native transport only, behind URL and DNS public-address policy. Bun's node:https.request
// can honor ambient HTTPS_PROXY even with agent:false. A direct numeric TLS socket does not
// consult HTTP proxy configuration or resolver state. Verify both the actual peer and the
// original URL's server certificate BEFORE writing any header, authorization value or body.
import {isIP} from 'node:net';
import {connect,checkServerIdentity} from 'node:tls';
type Address={address:string;family:number};
function addressKey(value:string|undefined):string|undefined{
  if(!value)return;
  if(isIP(value)===4)return value;
  if(value.startsWith('::ffff:')&&isIP(value.slice(7))===4)return value.slice(7);
  if(isIP(value)!==6||value.includes('%'))return;
  return new URL('https://['+value+']/').hostname;
}
/** Low-level pinned transport; the MCP sender rejects local addresses BEFORE reaching this
 * function. No redirects, keep-alive, request retries or response body consumption. */
export function postPinnedWakeHttps(url:URL,ip:Address,body:string,auth:string|undefined,signal:AbortSignal):Promise<number>{
 return new Promise((resolve,reject)=>{
   if(signal.aborted||!isIP(ip.address)||isIP(ip.address)!==ip.family)return reject(new Error('unavailable'));
   const host=url.hostname.replace(/^\[|\]$/g,'');
   // Keep all request-line/header bytes constrained even if this primitive is ever reused.
   const target=url.pathname+url.search;
   if(url.protocol!=='https:'||url.username||url.password||url.hash||/[\s\u0000-\u001f\u007f]/.test(url.host+target)||
      auth!==undefined&&(!auth||auth.length>4096||!/^[!-~][ -~]*$/.test(auth)))return reject(new Error('unavailable'));
   const socket=connect({host:ip.address,port:Number(url.port||443),servername:isIP(host)?undefined:host,
     minVersion:'TLSv1.2',rejectUnauthorized:true,ALPNProtocols:['http/1.1'],checkServerIdentity:(_name,cert)=>checkServerIdentity(host,cert)});
   let done=false,sent=false,head=Buffer.alloc(0);
   const finish=(code?:number)=>{
     if(done)return;done=true;signal.removeEventListener('abort',stop);socket.destroy();
     if(code===undefined)reject(new Error('unavailable'));else resolve(code);
   };
   const stop=()=>finish();signal.addEventListener('abort',stop,{once:true});
   socket.once('error',stop);socket.once('end',stop);socket.once('close',stop);
   socket.once('secureConnect',()=>{
     try{
       if(done||signal.aborted||!socket.authorized||addressKey(socket.remoteAddress)!==addressKey(ip.address)||
           checkServerIdentity(host,socket.getPeerCertificate())!==undefined)return finish();
       sent=true;
       socket.write('POST '+target+' HTTP/1.1\r\nHost: '+url.host+
         '\r\nContent-Type: application/json\r\nContent-Length: '+Buffer.byteLength(body)+'\r\nConnection: close\r\n'+
         (auth?'Authorization: '+auth+'\r\n':'')+'\r\n'+body);
     }catch{finish();}
   });
   socket.on('data',(chunk:Buffer)=>{
     if(!sent||done)return finish();
     head=Buffer.concat([head,chunk.subarray(0,Math.max(0,512-head.length))]);
     const newline=head.indexOf('\r\n');
     if(newline<0){if(head.length>=512)finish();return;}
     const m=/^HTTP\/1\.[01] ([2-5][0-9]{2})(?:[ \t].*)?$/.exec(head.toString('latin1',0,newline));
     if(!m)return finish();finish(Number(m[1]));
   });
   if(signal.aborted)finish();
 });
}
