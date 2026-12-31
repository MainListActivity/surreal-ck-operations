/** Worker-safe compute view of the owner-deployed landscape. A host's workload/service
 * inventory alone is NOT an authorization to execute on it; only explicit bindings or
 * the two known sck_company migration bindings are eligible. Never accept target fields
 * from an MCP caller. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from '../core-errors.ts';
import { deploymentLandscape, validComputeAddress, type Landscape, type LandscapeHost, type LandscapeComputeBinding, type LandscapeComputeDiagnostics } from '../landscape.ts';
import { observationRecordId } from '../landscape-report.ts';
import { MCP_SCENARIO_SCOPES, isMcpScenarioScope, type McpScenarioScope } from '../mcp-scopes.ts';
import { isoDateTimeOf } from '../iso-time.ts';
import { dualDisplayText } from '../dual-display-text.ts';
import { clip } from '../ops/redact.ts';
import { controlledHealthUrl, safeRestartUnit, safeRegisteredPath, isPublicDiagnosticAddress, type ControlledCommandPolicy } from './controlled-command.ts';

export type ComputeTarget = {kind:'ssh';nodeId:string;user:'sck-agent';address:string} | {kind:'local-runner';nodeId:string};
export interface ComputePolicy extends ControlledCommandPolicy {platform:'linux'|'darwin';services:string[];healthUrls:string[]}
export interface ComputeAsset {
  assetId:string; label:string; hostId:string; kind:'ssh'|'local-runner';
  projects:string[]; scopes:McpScenarioScope[]; target:ComputeTarget;
  policy:ComputePolicy;
}
type RegisteredAsset=Omit<ComputeAsset,'policy'>&{platform:ComputePolicy['platform'];diagnostics?:Record<string,LandscapeComputeDiagnostics>};
export interface PublicComputeAsset {
  assetId:string;label:string;kind:'ssh'|'local-runner';projects:string[];
  /** True means a recent real heartbeat (runner) or successful observation (VPS).
   * Stale/missing evidence is NOT proof that the system is powered off. */
  online:boolean|null;
  status:'online'|'stale'|'unknown';
  lastHeartbeatAt?:string;lastObservedAt?:string;
  release?:PublicNodeRelease;
  source?:'runner_heartbeat+node_release'|'runner_heartbeat'|'landscape_observation';
  capabilities:{controlledExec:'runtime-verification-required';registeredDiagnostics?:Record<string,{logServices:string[];logFiles:string[];directories:string[];repositories:string[];restartableServices:string[]}>};
}

/** Historical owner-only SSH compatibility is explicit and independent of MCP grants.
 * The MCP registry NEVER falls back to these addresses absent an actual landscape bind. */
export const LEGACY_SSH_HOSTS = Object.freeze({
  'arm-free-1': Object.freeze({user:'sck-agent',address:'129.146.179.37'}),
} as const);
const legacyAddress=LEGACY_SSH_HOSTS['arm-free-1'].address;
const migrationHosts={
  'arm-free-1':new Set(['arm-free-1','vps-data']),
  'mac-native':new Set(['mac-native','mac-node']),
};
const forbidden=():never=>{throw new CompanyError('forbidden','资产不在当前项目与场景授权内');};
const missing=():never=>{throw new CompanyError('not_configured','计算资产登记不可用');};
const scopeList=(scopes:readonly McpScenarioScope[])=>[...scopes];
const boundServices=(landscape:Landscape,host:string,project:string)=>{
  const ids=new Set(landscape.repos.flatMap(r=>r.project===project&&r.status==='active'?[r.id]:[]));
  return landscape.services.filter(s=>s.host===host&&ids.has(s.repo)&&(s.status==='active'||s.status==='review'));
};
function migrateBinding(landscape:Landscape,host:LandscapeHost):LandscapeComputeBinding|undefined {
  if(!boundServices(landscape,host.id,'sck_company').length)return undefined;
  if(migrationHosts['arm-free-1'].has(host.id)&&host.kind==='vps'&&(host.address===undefined||host.address===legacyAddress))
    return {assetId:'arm-free-1',label:'公司 VPS',kind:'ssh',nodeId:'mac-native',projects:['sck_company'],scopes:scopeList(MCP_SCENARIO_SCOPES)};
  if(migrationHosts['mac-native'].has(host.id)&&host.kind==='mac')
    return {assetId:'mac-native',label:'公司 Mac',kind:'local-runner',nodeId:'mac-native',projects:['sck_company'],scopes:scopeList(MCP_SCENARIO_SCOPES)};
}
/** Build solely from a parsed private landscape. IDs of the two old well-known assets
 * cannot be repointed to another registered host accidentally. Duplicate aliases fail closed. */
function registeredAssets(landscape:Landscape):RegisteredAsset[] {
  const result:RegisteredAsset[]=[];
  for(const host of landscape.hosts){
    const binding=host.compute??migrateBinding(landscape,host);
    if(!binding)continue;
    if(binding.assetId==='arm-free-1'&&(!migrationHosts['arm-free-1'].has(host.id)||binding.kind!=='ssh'))return missing();
    if(binding.assetId==='mac-native'&&(!migrationHosts['mac-native'].has(host.id)||binding.kind!=='local-runner'))return missing();
    if(result.some(a=>a.assetId===binding.assetId))return missing();
    const address=host.address??(!host.compute&&binding.assetId==='arm-free-1'?legacyAddress:undefined);
    // ops_job routing uses the runner's canonical durable identity (native:<hostId>),
    // NOT its unrelated installation UUID in node_release.
    const nodeId=binding.nodeId.startsWith('native:')?binding.nodeId:'native:'+binding.nodeId;
    const target:ComputeTarget=binding.kind==='ssh'
      ? address&&validComputeAddress(address)?{kind:'ssh',nodeId,user:'sck-agent',address}:missing()
      : {kind:'local-runner',nodeId};
    result.push({assetId:binding.assetId,label:binding.label,hostId:host.id,kind:binding.kind,projects:[...binding.projects],
      scopes:[...binding.scopes],target,platform:host.kind==='mac'?'darwin':'linux',...(binding.diagnostics?{diagnostics:binding.diagnostics}:{})});
  }
  return result.sort((a,b)=>a.assetId.localeCompare(b.assetId));
}
// Stage D explicitly approved these sources for the TWO builtin sck_company
// assets. No equivalent permissions are inferred for any other host/project.
const COMPANY_VPS_LOG_UNITS=['sck-owner-backend.service','sck-owner-minute.service','sck-owner-daily.service','caddy.service'] as const;
const COMPANY_MAC_LOG_IDS=['native-runner','dispatcher'] as const;
const COMPANY_MAC_DIRECTORY_IDS=['logs','releases','current'] as const;
const COMPANY_MAC_REPO_IDS=['operations'] as const;

function policyFor(landscape:Landscape,asset:RegisteredAsset,project:string,scope:McpScenarioScope):ComputePolicy {
  // A private override can legitimately route the same display ID to a
  // different machine, but cannot inherit the owner's builtin machine grant.
  const defaultVps=project==='sck_company'&&asset.assetId==='arm-free-1'&&asset.platform==='linux'&&
    asset.kind==='ssh'&&asset.target.kind==='ssh'&&asset.target.address===legacyAddress;
  const defaultMac=project==='sck_company'&&asset.assetId==='mac-native'&&asset.platform==='darwin'&&
    asset.kind==='local-runner'&&asset.target.kind==='local-runner'&&asset.target.nodeId==='native:mac-native';
  const rows=boundServices(landscape,asset.hostId,project).filter(s=>asset.platform==='linux'
    ? s.kind==='systemd'||s.kind==='timer' : s.kind==='launchd'||s.kind==='paseo-plugin');
  const services=rows.map(s=>s.unit).filter(unit=>/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(unit));
  // These exact log sources have explicit owner approval, independent of
  // the historical completeness of the service inventory.
  if(defaultVps)services.push(...COMPANY_VPS_LOG_UNITS);
  const healthUrls=rows.flatMap(s=>{const url=controlledHealthUrl(s.health);return url?[url]:[];});
  if(defaultVps&&rows.some(s=>s.id==='sck-owner-backend'))healthUrls.push('http://127.0.0.1:39125/healthz');
  const base:ComputePolicy={platform:asset.platform,services:[...new Set(services)].sort(),healthUrls:[...new Set(healthUrls)].sort()};
  const diag=asset.diagnostics&&Object.hasOwn(asset.diagnostics,project)?asset.diagnostics[project]:undefined;
  if(!diag&&!defaultVps&&!defaultMac)return base;
  const verifiedUnits=new Set(rows.filter(r=>r.verified&&r.status==='active'&&
    (asset.platform==='linux'?r.kind==='systemd':r.kind==='launchd')).map(r=>r.unit));
  const approvedLogs=new Set([...verifiedUnits,...(defaultVps?COMPANY_VPS_LOG_UNITS:[])]);
  const logServices=asset.platform==='linux'?(diag?.logServices??(defaultVps?[...COMPANY_VPS_LOG_UNITS]:[]))
    .filter(u=>approvedLogs.has(u)&&base.services.includes(u)):[];
  // The explicitly approved restart still requires a current verified active
  // unit, exact project binding, permitted scene and independent runtime proof.
  const restartableServices=scope==='company.self_upgrade'||scope==='product.ops'
    ?(diag?.restartableServices??(defaultVps?['sck-owner-backend.service']:[]))
      .filter(u=>verifiedUnits.has(u)&&base.services.includes(u)&&safeRestartUnit(u,asset.platform,defaultVps)):[];
  const healthPins=Object.fromEntries(Object.entries(diag?.healthPins??{}).filter(([url,address])=>
    url.startsWith('https://')&&base.healthUrls.includes(url)&&isPublicDiagnosticAddress(address)));
  let repositories:Record<string,{root:string;path:string}>=diag?.repositories??{};
  // The only default repo is the exact active Operations repo with an
  // owner-supplied localPath. Otherwise the symbolic ID stays unresolved and
  // execution requests the trusted repo configuration; never infer ownership
  // from a generic agent cwd, search the filesystem or guess home.
  if(defaultMac&&diag?.repositories===undefined){
    const known=landscape.repos.find(r=>r.project==='sck_company'&&r.status==='active'&&r.github.toLowerCase().replace(/^https:\/\/github\.com\//,'').replace(/\.git$/,'')==='mainlistactivity/surreal-ck-operations'&&safeRegisteredPath(r.localPath));
    if(known?.localPath)repositories={operations:{root:known.localPath,path:known.localPath}};
  }
  const runtimeServiceHomeIds=defaultMac?{
    ...(diag?.logFiles===undefined?{logFiles:[...COMPANY_MAC_LOG_IDS]}:{}),
    ...(diag?.directories===undefined?{directories:[...COMPANY_MAC_DIRECTORY_IDS]}:{}),
    ...(diag?.repositories===undefined&&!Object.hasOwn(repositories,'operations')?{repositories:[...COMPANY_MAC_REPO_IDS]}:{}),
  }:undefined;
  return {...base,scope,logServices,logFiles:diag?.logFiles??{},directories:diag?.directories??{},
    repositories,restartableServices,healthPins,...(defaultVps?{allowOwnerBackendRestart:true as const}:{}),...(runtimeServiceHomeIds?{runtimeServiceHomeIds}:{})};
}

/** Only the target local runner supplies serviceHome/repository paths. The
 * compiler sees stable IDs; the node resolves their fixed relative targets.
 * This mapping grants no path trust: controlled-files rechecks ownership,
 * canonical roots, type, symlinks and fd identity before reading anything. */
export function resolveLocalComputePolicy(policy:ControlledCommandPolicy,serviceHome:string):ControlledCommandPolicy{
  if(policy.platform!=='darwin'||!policy.runtimeServiceHomeIds)return policy;
  const {logFiles, directories}=policy.runtimeServiceHomeIds;
  const logs={...policy.logFiles},dirs={...policy.directories};
  const safeHome=safeRegisteredPath(serviceHome)&&serviceHome.split('/').length>=3&&!/^\/(?:Users|home)\/[^/]+$/.test(serviceHome);
  if(safeHome){
    const logRoot=serviceHome+'/logs',releaseRoot=serviceHome+'/plugin-releases';
    if(logFiles?.includes('native-runner')&&!Object.hasOwn(logs,'native-runner'))logs['native-runner']={root:logRoot,path:logRoot+'/native-mac-native.log'};
    if(logFiles?.includes('dispatcher')&&!Object.hasOwn(logs,'dispatcher'))logs.dispatcher={root:logRoot,path:logRoot+'/dispatcher.log'};
    if(directories?.includes('logs')&&!Object.hasOwn(dirs,'logs'))dirs.logs={root:logRoot,path:logRoot};
    if(directories?.includes('releases')&&!Object.hasOwn(dirs,'releases'))dirs.releases={root:releaseRoot,path:releaseRoot};
    if(directories?.includes('current')&&!Object.hasOwn(dirs,'current'))dirs.current={root:serviceHome,path:serviceHome+'/current'};
  }
  // Unresolved IDs cannot access files: the runtime has no concrete entry
  // and returns not_configured from its own trusted map check.
  return {...policy,logFiles:logs,directories:dirs};
}
export function resolveComputeAsset(project:string,assetId:string,scope:McpScenarioScope):ComputeAsset {
  if(typeof project!=='string'||typeof assetId!=='string'||!isMcpScenarioScope(scope))return forbidden();
  const landscape=deploymentLandscape(),asset=registeredAssets(landscape).find(a=>a.assetId===assetId);
  if(!asset||!asset.projects.includes(project)||!asset.scopes.includes(scope))return forbidden();
  const {platform:_,diagnostics:__,...value}=asset;
  return {...value,policy:policyFor(landscape,asset,project,scope)};
}
export function computeAssetIdsForLandscapeHost(hostId:string):string[] {
  return registeredAssets(deploymentLandscape()).filter(a=>a.hostId===hostId||a.assetId===hostId).map(a=>a.assetId);
}
/** Compatibility path for the original raw host.exec. Preserve its historical exact
 * target only; adding an owner-deployed compute asset never promotes it to the less
 * restricted legacy command. Every new asset is reachable solely via scoped plans. */
export function legacySshTarget(host:string):{user:string;address:string}|undefined {
  if(Object.prototype.hasOwnProperty.call(LEGACY_SSH_HOSTS,host))return LEGACY_SSH_HOSTS[host as keyof typeof LEGACY_SSH_HOSTS];
}
const validSeen=(value:unknown,now:number):number|undefined=>{
  const ms=typeof value==='number'&&Number.isFinite(value)&&Number.isSafeInteger(value)?value*1000:Date.parse(isoDateTimeOf(value));
  if(!Number.isFinite(ms)||ms<0||ms>now+30000||ms>8640000000000000)return undefined;
  return ms;
};
export interface PublicNodeRelease {
  version?:string;sha?:string;checkedAt?:string;lastStatus?:string;lastTarget?:string;lastAt?:string;lastError?:string;
  updateState:'confirmed'|'pending'|'failed'|'unknown';
}
type ReleaseFields={version?:unknown;sha?:unknown;checked_at?:unknown;last_status?:unknown;last_target?:unknown;last_at?:unknown;last_error?:unknown};
type NodeRow=ReleaseFields&{id:RecordId;platform?:string;seen_at?:number};
const releaseVersion=(v:unknown)=>typeof v==='string'&&v===v.trim()&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v)?v:undefined;
const knownUpdateStatus=new Set(['ok','refused','failed','rolled_back','rollback_failed','pending']);
const failureStatus=new Set(['refused','failed','rolled_back','rollback_failed']);
const releaseTime=(value:unknown,now:number):string|undefined=>{
  if(typeof value!=='number'||value<=0)return undefined;
  const ms=validSeen(value,now);return ms===undefined?undefined:new Date(ms).toISOString();
};
// last_error has historically contained process stderr with unlabeled paths, IPs, hostnames
// and credentials. Project a bounded fact/reason, not arbitrary substrings of upstream text.
function publicUpdateError(raw:unknown):string|undefined {
  if(typeof raw!=='string'||!raw.trim())return undefined;
  const incident=raw.slice(0,4096);
  if(/(?:checksum|校验和|digest|sha256)/i.test(incident))return '更新校验失败（详情已脱敏）';
  if(/(?:timed?\s*out|timeout|超时)/i.test(incident))return '更新器报告超时（详情已脱敏）';
  if(/(?:permission|denied|unauthori[sz]ed|权限|授权)/i.test(incident))return '更新器报告权限问题（详情已脱敏）';
  if(/(?:schema|清单|manifest)/i.test(incident))return '更新器报告清单或结构检查问题（详情已脱敏）';
  if(/(?:rollback|回退|回滚)/i.test(incident))return '更新器报告回退问题（详情已脱敏）';
  if(/(?:download|network|connection|网络|下载)/i.test(incident))return '更新器报告连接或下载问题（详情已脱敏）';
  return '更新器报告错误（详情已脱敏）';
}
/** Only call after the installation row, registered runner, platform and heartbeat agree.
 * checked_at alone is not a queued upgrade; it also advances on normal no-op checks. */
export function publicNodeRelease(row:ReleaseFields,now:number):PublicNodeRelease {
  const version=releaseVersion(row.version),lastTarget=releaseVersion(row.last_target);
  const sha=typeof row.sha==='string'&&row.sha.length===40&&/^[0-9a-f]{40}$/.test(row.sha)?row.sha:undefined;
  const lastStatus=typeof row.last_status==='string'&&knownUpdateStatus.has(row.last_status)?row.last_status:undefined;
  const checkedAt=releaseTime(row.checked_at,now),lastAt=releaseTime(row.last_at,now),lastError=publicUpdateError(row.last_error);
  const versionParts=version?.split('.').map(Number),targetParts=lastTarget?.split('.').map(Number);
  const increasing=!!(versionParts&&targetParts&&targetParts.some((n,i)=>n>versionParts[i]!&&targetParts.slice(0,i).every((x,j)=>x===versionParts[j])));
  const updateState:PublicNodeRelease['updateState']=lastAt&&lastStatus&&failureStatus.has(lastStatus)?'failed'
    :lastAt&&lastStatus==='ok'&&version&&sha&&lastTarget===version?'confirmed'
    :lastAt&&(lastStatus==='pending'||lastStatus==='ok'&&increasing)?'pending':'unknown';
  return {updateState,...(version?{version}:{}),...(sha?{sha}:{}),...(checkedAt?{checkedAt}:{}),...(lastStatus?{lastStatus}:{}),
    ...(lastTarget?{lastTarget}:{}),...(lastAt?{lastAt}:{}),...(lastError?{lastError}:{})};
}
type BeatRow={id:RecordId;runner?:string;at?:unknown};
type RouteTelemetry={id:RecordId;runner?:string;node?:string;at?:unknown};
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type ObservationRow={id:RecordId;host?:string;at?:unknown;source?:string;units?:unknown;listen?:unknown;caddyRoutes?:unknown};
/** No addresses, private paths, source documents, other-project names or even internal
 * routing node ids are displayed. A sampled liveness signal is distinct from proof of
 * OS execution isolation: that is checked just-in-time at the runner. */
export async function listComputeAssets(db:Surreal,projects:readonly string[],scope:McpScenarioScope,filterProject?:string):Promise<PublicComputeAsset[]> {
  if(!isMcpScenarioScope(scope)||!Array.isArray(projects)||projects.some(p=>typeof p!=='string')||
    (filterProject!==undefined&&!projects.includes(filterProject)))return forbidden();
  const allowed=new Set(filterProject?[filterProject]:projects);
  if(!allowed.size)return [];
  const landscape=deploymentLandscape();
  const assets=registeredAssets(landscape).filter(a=>a.scopes.includes(scope)&&a.projects.some(p=>allowed.has(p)));
  if(!assets.length)return [];
  const local=assets.filter(a=>a.target.kind==='local-runner');
  const ssh=assets.filter(a=>a.target.kind==='ssh');
  // Exact registry-derived records only; no full heartbeat/observations table query.
  // Keep the observation payload out of memory except booleans proving successful sampling.
  let beats:BeatRow[]=[],routes:RouteTelemetry[]=[],nodeRows:NodeRow[]=[],obsRows:ObservationRow[]=[];
  try {
    [beats,routes]=await db.query<[BeatRow[],RouteTelemetry[]]>(`
      SELECT id,runner,at FROM $beats;
      SELECT id,runner,node,at FROM $routes WHERE kind='runner_telemetry';
    `,{beats:local.map(a=>new RecordId('runner_heartbeat',a.target.nodeId)),
        routes:local.map(a=>new RecordId('company_meta','telemetry:'+a.target.nodeId))});
    // A runner's beat publishes its stable route ID. Its independently persisted
    // telemetry links to the installation UUID that actually stores the OS platform.
    const approvedRoutes=routes.filter(r=>typeof r.runner==='string'&&typeof r.node==='string'&&UUID.test(r.node)&&
      String(r.id.id)==='telemetry:'+r.runner&&local.some(a=>a.target.nodeId===r.runner));
    const records=[...new Set(approvedRoutes.map(r=>r.node!))].map(node=>new RecordId('node_release',node));
    if(records.length)[nodeRows]=await db.query<[NodeRow[]]>('SELECT id,platform,seen_at,version,sha,checked_at,last_status,last_target,last_at,last_error FROM $nodes;',{nodes:records});
    routes=approvedRoutes;
  }catch{/* unconfirmed runner platform is unknown; do not invent */}
  try {
    [obsRows]=await db.query<[ObservationRow[]]>(`
      SELECT id,host,at,source,type::is_array(units) AS units,type::is_array(listen) AS listen,type::is_array(caddyRoutes) AS caddyRoutes FROM $observations;
    `,{observations:ssh.map(a=>observationRecordId(a.hostId))});
  }catch{/* unavailable sampling is unknown */}
  const beatOf=new Map(beats.map(r=>[String(r.id.id),r])),routeOf=new Map(routes.map(r=>[String(r.id.id),r])),
    nodeOf=new Map(nodeRows.map(r=>[String(r.id.id),r])),obs=new Map(obsRows.map(r=>[String(r.id.id),r]));
  const now=Date.now();
  return assets.map(a=>{
    const visibleProjects=a.projects.filter(p=>allowed.has(p));
    // Show only stable IDs, never the corresponding private paths/configuration,
    // and only for projects in the caller's actual range.
    const registeredDiagnostics=Object.fromEntries(visibleProjects.flatMap(project=>{
      const p=policyFor(landscape,a,project,scope);
      if(!a.diagnostics?.[project]&&!p.logServices&&!p.runtimeServiceHomeIds)return [];
      const sourceIds=(rows:Readonly<Record<string,unknown>>|undefined,runtimeIds:readonly string[]|undefined)=>[...new Set([...Object.keys(rows??{}),...runtimeIds??[]])];
      return [[project,{logServices:[...p.logServices??[]],logFiles:sourceIds(p.logFiles,p.runtimeServiceHomeIds?.logFiles),
        directories:sourceIds(p.directories,p.runtimeServiceHomeIds?.directories),repositories:sourceIds(p.repositories,p.runtimeServiceHomeIds?.repositories),
        restartableServices:[...p.restartableServices??[]]}]];
    }));
    const base={assetId:a.assetId,label:clip(dualDisplayText(a.label),80),kind:a.kind,projects:visibleProjects,
      capabilities:{controlledExec:'runtime-verification-required' as const,...(Object.keys(registeredDiagnostics).length?{registeredDiagnostics}:{})}};
    if(a.kind==='local-runner'){
      const row=beatOf.get(a.target.nodeId),route=routeOf.get('telemetry:'+a.target.nodeId);
      const seen=row?.runner===a.target.nodeId?validSeen(row.at,now):undefined;
      if(seen===undefined)return {...base,online:null,status:'unknown'};
      const linked=route?.runner===a.target.nodeId&&route.node?nodeOf.get(route.node):undefined;
      const routeSeen=validSeen(route?.at,now),nodeSeen=validSeen(linked?.seen_at,now);
      const confirmed=linked?.platform===a.platform&&routeSeen!==undefined&&nodeSeen!==undefined&&
        Math.abs(routeSeen-seen)<=180000&&Math.abs(nodeSeen-seen)<=180000;
      return {...base,online:confirmed&&now-seen<=180000?true:null,
        status:now-seen>180000?'stale':confirmed?'online':'unknown',
        source:confirmed?'runner_heartbeat+node_release':'runner_heartbeat',lastHeartbeatAt:new Date(seen).toISOString(),
        ...(confirmed&&linked?{release:publicNodeRelease(linked,now)}:{})};
    }
    const row=obs.get(String(observationRecordId(a.hostId).id)),seen=row?.host===a.hostId&&row.source==='owner-cron'?validSeen(row.at,now):undefined;
    if(seen===undefined)return {...base,online:null,status:'unknown'};
    const sampled=row?.units===true||row?.listen===true||row?.caddyRoutes===true;
    return {...base,online:sampled&&now-seen<=65*60000?true:null,status:sampled?(now-seen<=65*60000?'online':'stale'):'unknown',
      source:'landscape_observation',lastObservedAt:new Date(seen).toISOString()};
  });
}
/** Existing built-in project health fallback when no separate JSON health URL is registered:
 * this reports observed computing liveness, explicitly NOT application-level service health. */
export async function registeredComputeHealth(db:Surreal,project:string,scope:McpScenarioScope){
  const assets=await listComputeAssets(db,[project],scope,project);
  if(!assets.length)return missing();
  return {status:assets.every(a=>a.online===true)?'observed':'unknown',project,source:'registered-compute-observation',
    coverage:'计算资产最近真实采样/心跳；非应用探活，不证明SSH或执行隔离已就绪',assets};
}
