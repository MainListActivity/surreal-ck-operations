// Explicit compatibility adapter: the old OpenAI webhook draft and SEP-3415
// Final differ in capabilities and error numbers. Authorization is independent
// of the negotiated wire profile. The modern SDK handles the transport/core.
import { z } from 'zod';
import { ProtocolError, type ServerExtension } from '@modelcontextprotocol/server';
import { EVENTS_EXTENSION_ID, EVENTS_LIST_METHOD, EVENTS_POLL_METHOD, EVENTS_SUBSCRIBE_METHOD, EVENTS_UNSUBSCRIBE_METHOD } from '@modelcontextprotocol/server/ext/events';
import type { Surreal } from 'surrealdb';
import type { DualActor } from '../../src/dual-queue.ts';
import { EventError, listEvents, pollEvents, subscribeEvent, unsubscribeEvent, type EventHost } from '../../src/dual-events.ts';
type Obj=Record<string,unknown>;
const obj=(v:unknown):Obj=>v&&typeof v==='object'&&!Array.isArray(v)?v as Obj:{};
export type EventProfile='draft'|'final';
export const MODERN_VERSION='2026-07-28';
export const isModernMcp=(req:Request,rpc:Obj)=>rpc.method==='server/discover'||req.headers.get('mcp-protocol-version')===MODERN_VERSION||obj(obj(rpc.params)._meta)['io.modelcontextprotocol/protocolVersion']===MODERN_VERSION;
export function eventProfile(modern:boolean,rpc:Obj):EventProfile {
  if(!modern)return 'draft';
  const capabilities=obj(obj(obj(rpc.params)._meta)['io.modelcontextprotocol/clientCapabilities']);
  if(Object.hasOwn(obj(capabilities.extensions),EVENTS_EXTENSION_ID))return 'final';
  // Explicit declaration only; absence is not proof that a client is ChatGPT.
  return Object.hasOwn(capabilities,'events')?'draft':'final';
}
export const isEventMethod=(method:unknown)=>typeof method==='string'&&method.startsWith('events/');
const codes={
  invalid:-32602,not_found:-32023,forbidden:-32024,resource_exhausted:-32025,unsupported:-32026,callback:-32027,unavailable:-32603,
} as const;
function safeError(error:unknown,profile:EventProfile):{code:number;message:string;data?:Obj}{
  if(!(error instanceof EventError))return {code:-32603,message:'InternalError'};
  const kind=error.kind;
  // WG sketch revisions used -32011..-32015 before SEP-3415 allocates
  // -32023..-32027. OpenAI still specifies the draft range (callback -32015).
  const draftCodes={invalid:-32602,not_found:-32011,forbidden:-32012,resource_exhausted:-32013,unsupported:-32014,callback:-32015,unavailable:-32603} as const;
  const code=profile==='draft'?draftCodes[kind]:codes[kind];
  const message={invalid:'InvalidParams',not_found:'NotFound',forbidden:'Forbidden',resource_exhausted:'ResourceExhausted',unsupported:'Unsupported',callback:'CallbackEndpointError',unavailable:'InternalError'}[kind];
  const allowed=['connection_refused','timeout','tls_error','http_4xx','http_5xx','challenge_failed'];
  const data=kind==='callback'?{reason:allowed.includes(error.reason??'')?error.reason:'challenge_failed'}:
    kind==='not_found'?{kind:error.reason==='subscription'?'subscription':'event'}:kind==='resource_exhausted'?{limit:'subscriptions'}:
    kind==='unsupported'?{feature:'deliveryMode',value:'push'}:undefined;
  return {code,message,...(data?{data}:{})};
}
async function eventCall(db:Surreal,actor:DualActor,host:EventHost,method:string,params:Obj,profile:EventProfile):Promise<Obj>{
  switch(method){
    case EVENTS_LIST_METHOD:{
      if(Object.keys(params).some(k=>k!=='_meta'&&k!=='cursor')||params.cursor!==undefined)throw new EventError('invalid');
      const res=await listEvents(db,actor);
      // Draft ChatGPT has webhook only; the Final client chooses poll or webhook.
      if(profile==='draft')return {...res,events:res.events.map(e=>({...e,delivery:['webhook']}))};
      return res;
    }
    case EVENTS_POLL_METHOD:
      if(profile==='draft')throw new ProtocolError(-32601,'Method not found');
      return pollEvents(db,actor,params);
    case EVENTS_SUBSCRIBE_METHOD:return subscribeEvent(db,actor,params,host,profile);
    case EVENTS_UNSUBSCRIBE_METHOD:return unsubscribeEvent(db,actor,params,profile);
    default:throw new ProtocolError(-32601,'Method not found');
  }
}
const envelope=(id:unknown,error:Obj,status=200)=>Response.json({jsonrpc:'2.0',id,error},{status,headers:{'cache-control':'no-store','referrer-policy':'no-referrer'}});
/** Final's extension routing header rules are not known by the legacy SDK. */
export function checkEventsRouting(req:Request,rpc:Obj,modern:boolean):Response|undefined{
  if(!modern||!isEventMethod(rpc.method))return;
  const named=rpc.method!=='events/list',name=obj(rpc.params).name;
  if(req.headers.get('mcp-method')!==rpc.method||named&&req.headers.get('mcp-name')!==name||!named&&req.headers.has('mcp-name'))
    return envelope(rpc.id??null,{code:-32020,message:'HeaderMismatch'},400);
}
/** Extension on the real MCP 2.0 server, so transport, core metadata, resultType
 * and HTTP content negotiation use the same SDK as modern tools. */
export function modernEventsExtension(db:Surreal,actor:DualActor,host:EventHost,profile:EventProfile):ServerExtension {
  return {id:EVENTS_EXTENSION_ID,setup(ctx){
    for(const method of [EVENTS_LIST_METHOD,EVENTS_POLL_METHOD,EVENTS_SUBSCRIBE_METHOD,EVENTS_UNSUBSCRIBE_METHOD]){
      ctx.setRequestHandler(method,{params:z.object({}).passthrough()},async params=>{
        try{return await eventCall(db,actor,host,method,params as Obj,profile);}
        catch(error){if(error instanceof ProtocolError)throw error;const safe=safeError(error,profile);throw new ProtocolError(safe.code,safe.message,safe.data);}
      });
    }
  }};
}
/** Only the legacy draft bypasses the old SDK, which has no custom Events
 * methods. Accept and Content-Type mirror the old StreamableHTTP transport. */
export async function legacyEvents(req:Request,rpc:Obj,db:Surreal,actor:DualActor|undefined,host:EventHost|undefined):Promise<Response>{
  const id=rpc.id;
  if(!['string','number'].includes(typeof id)||rpc.jsonrpc!=='2.0')return envelope(null,{code:-32600,message:'Invalid Request'},400);
  if(!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return envelope(id,{code:-32700,message:'Unsupported Media Type'},415);
  const accept=req.headers.get('accept')??'';
  if(!accept.includes('application/json')||!accept.includes('text/event-stream'))return envelope(id,{code:-32000,message:'Not Acceptable'},406);
  if(!actor||actor.identity!=='executor'||!host)return envelope(id,{code:-32601,message:'Method not found'});
  if(rpc.params!==undefined&&(!rpc.params||typeof rpc.params!=='object'||Array.isArray(rpc.params)))return envelope(id,{code:-32602,message:'InvalidParams'});
  try{
    const result=await eventCall(db,actor,host,String(rpc.method),obj(rpc.params),'draft');
    return Response.json({jsonrpc:'2.0',id,result},{headers:{'cache-control':'no-store','referrer-policy':'no-referrer'}});
  }catch(error){
    return envelope(id,error instanceof ProtocolError?{code:error.code,message:error.message}:safeError(error,'draft'));
  }
}
/** Add only the legacy draft discovery alias, without relying on an unknown
 * capability surviving the SDK schema. Standard extension remains SDK-owned. */
export async function appendDraftDiscovery(response:Response,rpc:Obj,active:boolean):Promise<Response>{
  if(!active||!['initialize','server/discover'].includes(String(rpc.method))||!response.headers.get('content-type')?.includes('application/json'))return response;
  const value=obj(await response.clone().json().catch(()=>null));
  if(!value.result||typeof value.result!=='object')return response;
  const result=obj(value.result);result.capabilities={...obj(result.capabilities),events:{}};
  const headers=new Headers(response.headers);headers.delete('content-length');headers.delete('etag');
  return Response.json({...value,result},{status:response.status,headers});
}
