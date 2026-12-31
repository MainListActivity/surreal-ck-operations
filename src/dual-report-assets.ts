/** Durable report index. Objects and signing material never live in the DB. All keys
 * derive from server-created UUIDs. Capacity includes pending/deleting objects. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { executorSession,seatSession,sessionChecksSql,sessionCheckVars,type SessionTask } from './dual-session-access.ts';
import type { DualActor } from './dual-queue.ts';
import { coordinationRecord } from './coordination.ts';
import { MCP_PRINCIPALS_RECORD } from './mcp-principals.ts';
import { sha256Hex } from './sha256.ts';
import { redactText } from './ops/redact.ts';
import type { ReportStore } from './r2-report-store.ts';

type Input=Record<string,unknown>;
type Actor={sub:string;sessionId:string;identity:string;projects:string[];scope:string;tenantId:string;coordinatorSub?:string;lanes?:string[]};
type FileSpec={filename:string;contentType:string;sizeBytes:number;sha256:string};
type Hint={hostId:string;path:string};
type Asset=FileSpec & {kind:'dual_asset';assetId:string;taskId:string;project:string;leaseId:string;sub:string;sid:string;objectKey:string;state:'pending'|'active'|'deleting'|'evicted';uploadUntil:number;lastAccessedAt:number;reportId?:string;localHint?:Hint;deleteSource?:'pending'|'active';readUntil?:number};
type Row={action?:string;taskId?:string;reportId?:string;message?:string;assetIds?:string[];[key:string]:unknown};
const MiB=1048576, LIMIT=2048*MiB, PUT_SECONDS=600, GRACE=120;
const range='company_meta:⟨dual:asset:⟩..⟨dual:asset;⟩';
const lock=new RecordId('company_meta','dual:asset-lock');
const ref=(id:string)=>new RecordId('company_meta','dual:asset:'+id);
const taskRef=(id:string)=>new RecordId('company_meta','dual:task:'+id);
const uuid=(v:unknown):string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)?v:fail('无效资产、任务或租约 ID');
function fail(msg:string):never{throw new CompanyError('invalid',msg)}
function deny():never{throw new CompanyError('forbidden','不在持有的执行租约范围')}
function bad():never{throw new CompanyError('conflict','报告图片状态变化；请重读并重试',true)}
const now=async(db:Surreal)=>(await db.query<[number]>('RETURN time::unix(time::now());'))[0];
const objectKey=(taskId:string,assetId:string)=>'reports/v1/'+uuid(taskId)+'/'+uuid(assetId);
const exactKey=(a:Asset)=>{const k=objectKey(a.taskId,a.assetId);if(a.objectKey!==k)return fail('对象索引不匹配');return k};
const noSecret=(s:unknown,max:number):s is string=>typeof s==='string'&&s.length>0&&s.length<=max&&!/[\u0000-\u001f\u007f]/.test(s)&&redactText(s)===s&&!/[?&](?:X-Amz-Signature|X-Amz-Credential|access_token|code)=/i.test(s);
function filesOf(v:unknown):FileSpec[]{
 if(!Array.isArray(v)||!v.length||v.length>10)return fail('files 须为 1-10 张图片');
 return v.map(x=>{
   if(!x||!noSecret(x.filename,160)||/[\\/]/.test(x.filename)||!['image/png','image/webp','image/jpeg'].includes(x.contentType)||!Number.isSafeInteger(x.sizeBytes)||x.sizeBytes<1||x.sizeBytes>2*MiB||typeof x.sha256!=='string'||!(/^[a-f0-9]{64}$/i.test(x.sha256)))return fail('图片名称、类型、大小或 SHA256 无效');
   return {filename:x.filename,contentType:x.contentType,sizeBytes:x.sizeBytes,sha256:x.sha256.toLowerCase()};
 });
}
const gateSql=`
 LET $aTask=SELECT * FROM ONLY $aTaskRef;
 LET $aGrant=SELECT * FROM ONLY $aGrantRef;
 LET $aSubFence=SELECT * FROM ONLY $aSubFenceRef;
 LET $aPrincipal=((SELECT VALUE principals FROM ONLY $aPrincipalRef) ?? []).filter(|$p| $p.sub=$aSub AND $p.enabled=true AND $p.cloudAgent.identity='executor' AND $aScope IN ($p.cloudAgent.allowedScopes ?? [$p.cloudAgent.scope]) AND $p.cloudAgent.tenantId=$aTenant);
 IF $aTask.state!='claimed' OR $aTask.lease.id!=$aLease OR $aTask.lease.sub!=$aSub OR $aTask.lease.sid!=$aSid OR $aTask.lease.expiresAt<=time::unix(time::now()) OR $aTask.tenantId!=$aTenant OR $aTask.scope!=$aScope OR $aTask.project NOT IN $aProjects OR $aGrant.enabled!=true OR $aGrant.subject!=$aSub OR $aTask.project NOT IN $aGrant.projects OR array::len($aPrincipal)!=1 OR ($aPrincipal[0].cloudAgent.coordinatorSub!=NONE AND $aTask.coordinatorSub!=$aPrincipal[0].cloudAgent.coordinatorSub) OR ($aTask.lane!=NONE AND $aTask.lane NOT IN ($aPrincipal[0].cloudAgent.lanes ?? [])) OR ($aTask.target!=NONE AND $aTask.target!=$aSub) OR ($aSubFence!=NONE AND $aSubFence.state!='confirmed') OR (SELECT * FROM ONLY $aSidFenceRef)!=NONE { THROW 'asset forbidden' };
 UPDATE ONLY $aGrantRef SET dualFence=(dualFence ?? 0)+1;
`;
function gateVars(actor:Actor,taskId:string,leaseId:string){
 if(actor.identity!=='executor')return deny();
 return {aTaskRef:taskRef(taskId),aGrantRef:coordinationRecord('grant',actor.sub),aPrincipalRef:MCP_PRINCIPALS_RECORD,aSubFenceRef:new RecordId('company_meta','mcp_agent_revoke:sub:'+actor.sub),aSidFenceRef:new RecordId('company_meta','mcp_agent_revoke:session:'+actor.sessionId),aSub:actor.sub,aSid:actor.sessionId,aScope:actor.scope,aTenant:actor.tenantId,aProjects:actor.projects,aLease:leaseId,aLock:lock};
}
async function sessionAssetGate(db:Surreal,actor:Actor,taskId:string,leaseId:string){
 const task=await db.select<SessionTask&{participantSessions?:string[];executorSessionId?:string;lease?:{id:string;sid:string;sub:string;executorSessionId?:string}}>(taskRef(taskId));
 if(!task||task.lease?.id!==leaseId||task.lease.sub!==actor.sub||task.lease.sid!==actor.sessionId)return deny();
 if(task.participantSessions===undefined&&task.executorSessionId===undefined)return {sql:gateSql,vars:gateVars(actor,taskId,leaseId)};
 const logical=await executorSession(db,actor as DualActor,task.lease.executorSessionId);
 const target=await seatSession(db,task,logical);
 if(target.sub!==actor.sub||(task.participantSessions!==undefined&&!task.participantSessions.includes(logical))||(task.executorSessionId!==undefined&&task.executorSessionId!==logical))return deny();
 return {sql:gateSql+sessionChecksSql,vars:{...gateVars(actor,taskId,leaseId),...sessionCheckVars(task,[target])}};
}
function translated(e:unknown):never{
 if(e instanceof CompanyError)throw e;
 const m=e instanceof Error?e.message:'';
 if(m.includes('asset forbidden'))return deny();
 if(m.includes('asset limit'))throw new CompanyError('limit_reached','报告图片超过容量或数量上限；请清理已结案旧图后重试',true);
 if(m.includes('asset race')||/conflict|already exists/i.test(m))return bad();
 throw new CompanyError('upstream_error','报告图片索引操作失败',true);
}
const cap=(store:ReportStore)=>Number(store.maxBytes??LIMIT);
const lockSQL='UPSERT ONLY $aLock SET seq=(seq ?? 0)+1;';
/** Keep retry rights within a single absolute signing window. No signed URLs in receipt. */
export async function reserveReportAssets(db:Surreal,actor:Actor,input:Input,store?:ReportStore){
 if(!store)throw new CompanyError('not_configured','报告图片存储未配置');
 const taskId=uuid(input.taskId),leaseId=uuid(input.leaseId),spec=filesOf(input.files);
 const requestedBytes=spec.reduce((sum,file)=>sum+file.sizeBytes,0);
 if(requestedBytes>10*MiB)return fail('单批图片超过 10 MiB');
 if(typeof input.requestKey!=='string'||!(/^[\w.:-]{1,128}$/).test(input.requestKey))return fail('requestKey 无效');
 const receipt=new RecordId('company_meta','dual:asset-request:'+sha256Hex(JSON.stringify([actor.sub,actor.sessionId,input.requestKey])));
 const digest=sha256Hex(JSON.stringify([taskId,leaseId,spec]));
 // Only an authenticated current holder may cause any storage mutation. Requests
 // perform a small synchronous sweep; no background or scheduled R2 work.
 const freshGate=()=>sessionAssetGate(db,actor,taskId,leaseId);
 const verifyGate=async()=>{const v=await freshGate();await db.query(`BEGIN; ${v.sql} COMMIT;`,v.vars);};
 await verifyGate().catch(translated);
 try{
 const previous=await db.select<{assets:Asset[];digest:string;deadline:number}>(receipt);
 if(previous&&(previous.digest!==digest||previous.deadline<await now(db)))return bad();
 const current=await total(db);
 const force=!previous&&current+requestedBytes>cap(store);
 await sweepReportAssets(db,store,cap(store),force);
 // Start the new signing window only after cleanup (which may involve network I/O).
 const stamp=await now(db);
 const assets=spec.map((f):Asset=>{const assetId=crypto.randomUUID();return {...f,kind:'dual_asset',assetId,taskId,project:'',leaseId,sub:actor.sub,sid:actor.sessionId,objectKey:objectKey(taskId,assetId),state:'pending',uploadUntil:stamp+PUT_SECONDS+GRACE,lastAccessedAt:stamp}});
 const sessionGate=await freshGate();
 if(!previous) await db.query<unknown[]>(`BEGIN; ${sessionGate.sql} ${lockSQL}
 LET $prior=SELECT * FROM ONLY $receipt;
 IF $prior!=NONE { THROW 'asset race' };
 LET $taskAssets=SELECT * FROM ${range} WHERE kind='dual_asset' AND taskId=$taskId AND (state!='evicted' OR reportId!=NONE);
 LET $live=SELECT VALUE sizeBytes FROM ${range} WHERE kind='dual_asset' AND state!='evicted';
 IF array::len($taskAssets)+array::len($assets)>10 OR (math::sum($taskAssets.map(|$x| $x.sizeBytes)) ?? 0)+$bytes>10485760 OR (math::sum($live) ?? 0)+$bytes>$max { THROW 'asset limit' };
 FOR $asset IN $assets { LET $rid=type::record('company_meta','dual:asset:'+$asset.assetId); CREATE ONLY $rid CONTENT $asset; UPDATE ONLY $rid SET project=$aTask.project; };
 CREATE ONLY $receipt CONTENT {kind:'dual_asset_request',digest:$digest,assets:$assets,deadline:$stamp+30};
 RETURN $assets; COMMIT;`,{...sessionGate.vars,receipt,digest,taskId,assets,stamp,bytes:requestedBytes,max:cap(store)});
 const committed=await db.select<{assets:Asset[];digest:string;deadline:number}>(receipt);
 const reserved=committed?.digest===digest && committed.deadline>=await now(db)? committed.assets:undefined;
 if(!reserved)return bad();
 if(await now(db)>committed!.deadline)return bad();
 await verifyGate();
 const uploads=[];
 for(const a of reserved){
  const currentAsset=await db.select<Asset>(ref(a.assetId));
  if(!currentAsset||currentAsset.state!=='pending'||currentAsset.leaseId!==leaseId||currentAsset.uploadUntil<await now(db)+PUT_SECONDS+15)return bad();
  const signed=await store.preparePut(exactKey(a),a);
 if(currentAsset.uploadUntil<await now(db)+PUT_SECONDS+15)return bad();
 uploads.push({assetId:a.assetId,filename:a.filename,...signed});
 }
 // Do not expose a freshly minted URL if the lease/session was revoked during signing.
 await verifyGate();
 return {assets:uploads,expiresIn:600};
 }catch(e){return translated(e)}
}
function idsOf(v:unknown):string[]{
 if(v===undefined)return [];
 if(!Array.isArray(v)||v.length>10)return fail('assetIds 无效');
 const ids=v.map(uuid);if(new Set(ids).size!==ids.length)return fail('assetIds 有重复');return ids;
}
function hintOf(v:unknown):Hint|undefined{
 if(v===undefined)return undefined;
 if(!v||typeof v!=='object')return fail('localHint 无效');
 const h=v as Hint;if(!noSecret(h.hostId,128)||!noSecret(h.path,1024))return fail('localHint 无效');
 return {hostId:h.hostId,path:h.path};
}
export function reportAssetInput(input:Input) {
 const assetIds=idsOf(input.assetIds);
 const md=input.reportMarkdown;
 if(typeof md!=='string')return fail('reportMarkdown 无效');
 const refs=Array.from(md.matchAll(/asset:\/\/([^\s<>()\[\]"']+)/g),m=>uuid(m[1]));
 if(refs.some(x=>!assetIds.includes(x))||assetIds.some(x=>!refs.includes(x)))return fail('报告中 asset:// 与 assetIds 必须完全一致');
 const providedHints=input.assetHints??{};
 const hints=Array.isArray(providedHints)?Object.fromEntries(providedHints.map(x=>{if(!x||typeof x!=='object'||!('assetId' in x)||!('localHint' in x))return fail('assetHints 无效');return [uuid(x.assetId),x.localHint]})):providedHints;
 if(typeof hints!=='object'||Array.isArray(hints)||hints===null)return fail('assetHints 无效');
 const localHints:Record<string,Hint>={};
 for(const [id,h] of Object.entries(hints)){if(!assetIds.includes(id))return fail('localHint 不属于报告图片');const hint=hintOf(h);if(hint)localHints[id]=hint}
 if(input.localHint!==undefined){if(assetIds.length!==1)return fail('多图请用 assetHints');const h=hintOf(input.localHint);if(h)localHints[assetIds[0]!]=h;}
 return {assetIds,localHints};
}
/** HEAD is external; activation is a guarded fragment of the report/audit CAS transaction. */
export async function prepareReportAssets(db:Surreal,actor:Actor,taskId:string,leaseId:string,reportId:string,input:Input,store?:ReportStore){
 const parsed=reportAssetInput(input), {assetIds,localHints}=parsed;
 if(!assetIds.length)return {sql:'',vars:{},...parsed};
 if(!store)throw new CompanyError('not_configured','报告图片存储未配置');
 const rows=await Promise.all(assetIds.map(id=>db.select<Asset>(ref(id))));
 for(const a of rows){
  if(!a||a.state!=='pending'||a.taskId!==taskId||a.leaseId!==leaseId||a.sub!==actor.sub||a.sid!==actor.sessionId)return deny();
  const head=await store.head(exactKey(a));
  if(!head||head.sizeBytes!==a.sizeBytes||head.contentType!==a.contentType)throw new CompanyError('invalid','图片对象不存在或大小、类型不符');
 }
 return {...parsed,vars:{...gateVars(actor,taskId,leaseId),aReportId:reportId,aAssetTaskId:taskId,aActivation:assetIds.map(id=>({id:ref(id),hint:localHints[id]}))},
 sql:`${lockSQL} FOR $activate IN $aActivation {
 LET $asset=SELECT * FROM ONLY $activate.id;
 IF $asset.state!='pending' OR $asset.taskId!=$aAssetTaskId OR $asset.leaseId!=$aLease OR $asset.sub!=$aSub OR $asset.sid!=$aSid { THROW 'asset race' };
 UPDATE ONLY $activate.id SET state='active',reportId=$aReportId,lastAccessedAt=time::unix(time::now()),localHint=$activate.hint;
 };`,
 // parent already guards task/version/lease; alias task ID bound separately.
 };
}
async function total(db:Surreal){
 const [rows]=await db.query<[number[]]>(`SELECT VALUE sizeBytes FROM ${range} WHERE kind='dual_asset' AND state!='evicted';`);
 return (rows??[]).reduce((s,x)=>s+x,0);
}
export async function sweepReportAssets(db:Surreal,store:ReportStore,maxBytes=cap(store),force=false){
 let bytes=await total(db),evicted=0,pending=0;
 const target=Math.floor(maxBytes*0.8);
 if(force||bytes>maxBytes)await db.query(`BEGIN;${lockSQL} UPDATE ONLY $aLock SET reclaimRequested=true; COMMIT;`,{aLock:lock});
 const reclaim=(await db.select<{reclaimRequested:boolean}>(lock))?.reclaimRequested===true;
 const started=Date.now();
 for(let i=0;i<8&&Date.now()-started<5000;i++){
 const [rows]=await db.query<[Asset[]]>(`SELECT * FROM ${range} WHERE kind='dual_asset' AND (state='deleting' OR (state='pending' AND uploadUntil<=time::unix(time::now()))) ORDER BY uploadUntil LIMIT 1;`);
 let candidate=rows?.[0];
 if(!candidate&&reclaim&&bytes>target){
 const [,pool]=await db.query<[string[],Asset[]]>(`LET $done=SELECT VALUE taskId FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='done'; SELECT * FROM ${range} WHERE kind='dual_asset' AND state='active' AND uploadUntil<=time::unix(time::now()) AND (readUntil ?? 0)<=time::unix(time::now()) AND taskId IN $done ORDER BY lastAccessedAt LIMIT 1;`);
 candidate=pool?.[0];
 }
 if(!candidate)break;
 const a=candidate;
 try{
 if(a.state!=='deleting'){
  await db.query(`BEGIN;${lockSQL}
  LET $row=SELECT * FROM ONLY $rid;
  LET $task=SELECT * FROM ONLY $taskRecord;
  IF $row.state!=$expected OR $row.uploadUntil>time::unix(time::now()) OR ($row.readUntil ?? 0)>time::unix(time::now()) OR ($expected='active' AND ($task.state!='done' OR $row.lastAccessedAt!=$aLastAccess)) { THROW 'asset race' };
  UPDATE ONLY $rid SET state='deleting',deleteSource=$expected; COMMIT;`,{aLock:lock,rid:ref(a.assetId),taskRecord:taskRef(a.taskId),expected:a.state,aLastAccess:a.lastAccessedAt});
 }
 await store.remove(exactKey(a));
 const changed=await db.query<unknown[]>(`BEGIN;${lockSQL} LET $current=SELECT * FROM ONLY $rid; LET $wasDeleting=$current.state='deleting'; UPDATE ONLY $rid SET state='evicted' WHERE state='deleting'; RETURN $wasDeleting; COMMIT;`,{aLock:lock,rid:ref(a.assetId)});
 if(changed.some(x=>x===true)){if((a.deleteSource??a.state)==='pending')pending++;else evicted++}; bytes=await total(db);
 }catch{break;} // Failed deletes remain counted and retryable; never subtract unconfirmed bytes.
 }
 const finalBytes=await total(db);
 if(reclaim&&finalBytes<=target)await db.query(`BEGIN;${lockSQL} LET $sizes=SELECT VALUE sizeBytes FROM ${range} WHERE kind='dual_asset' AND state!='evicted'; IF (math::sum($sizes) ?? 0)<=$target { UPDATE ONLY $aLock SET reclaimRequested=false; }; COMMIT;`,{aLock:lock,target});
 return {bytes:finalBytes,evicted,pending,protectedOrFailed:reclaim&&finalBytes>target};
}
/** Caller must already have authenticated owner/own coordinator and scoped row(s). Never reads local paths. */
export async function renderReportAssets(db:Surreal,rows:Row[],store?:ReportStore):Promise<Row[]>{
 const result:Row[]=[];
 for(const row of rows){
 if(row.action!=='report'||typeof row.message!=='string'||!row.assetIds?.length){result.push(row);continue;}
 let markdown=row.message;const assets=[];
 for(const id of row.assetIds){
 const a=await db.select<Asset>(ref(uuid(id)));
 if(!a||a.taskId!==row.taskId||a.reportId!==row.reportId)return fail('报告图片索引不匹配');
 let downloadUrl:string|undefined;
 if(a.state==='active'&&store){
 try{
 await db.query(`BEGIN;${lockSQL} LET $row=SELECT * FROM ONLY $rid; IF $row.state!='active' { THROW 'asset race' }; UPDATE ONLY $rid SET lastAccessedAt=time::unix(time::now()),readUntil=time::unix(time::now())+720; COMMIT;`,{aLock:lock,rid:ref(id)});
 downloadUrl=await store.getUrl(exactKey(a));
 }catch{/* A rendering failure cannot expose stale or partial signed links. */}
 }
 const placeholder=a.state==='evicted'||a.state==='deleting'?'[图片已淘汰，报告正文保留]':'[图片暂不可用]';
 if(downloadUrl)markdown=markdown.replaceAll('asset://'+id,downloadUrl);
 else markdown=markdown.replace(new RegExp('!\\[[^\\]]*\\]\\(asset://'+id+'\\)','g'),placeholder).replaceAll('asset://'+id,placeholder);
 assets.push({assetId:id,sha256:a.sha256,filename:a.filename,...(downloadUrl?{downloadUrl}:{}),...(a.localHint?{localHint:a.localHint}:{})});
 }
 result.push({...row,message:markdown,reportMarkdown:markdown,assets});
 }
 return result;
}
