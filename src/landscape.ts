/**
 * 公司服务全景：只从部署侧受限配置获取登记（不新增服务/端口/定时器，新能力放进已登记服务）。
 * 本模块只做纯解析与比对：实机观测结果（HostObservation）与登记表的差异（Drift）由
 * landscape-report.ts 存库并发老板通知；实机采集在 owner-end 与插件各自的周期循环里。
 */
import { CompanyError } from './core-errors.ts';
import { MCP_SCENARIO_SCOPES, type McpScenarioScope } from './mcp-scopes.ts';
import { controlledHealthUrl, isPublicDiagnosticAddress } from './cloud/controlled-command.ts';

export type HostKind = 'vps' | 'mac' | 'cloudflare';
export type ServiceKind = 'systemd' | 'timer' | 'launchd' | 'paseo-plugin' | 'worker' | 'pages';
export type ServiceStatus = 'active' | 'review' | 'retire' | 'stale';

/** Optional owner-deployed compute binding on the SAME private host registry.
 * No request-supplied target or secret file references. SSH uses the registered host
 * address, the restricted sck-agent account and the executing node's own key policy. */
/** Explicit owner-only, per-project opt-in to non-sensitive diagnostics.
 * Paths never leave this private registry; durable plans carry registered IDs.
 * Runtime authorization still proves the exact filesystem/OS boundary. */
export interface LandscapeComputePath {root:string;path:string}
export interface LandscapeComputeDiagnostics {
  logServices?:string[];
  logFiles?:Record<string,LandscapeComputePath>;
  directories?:Record<string,LandscapeComputePath>;
  repositories?:Record<string,LandscapeComputePath>;
  restartableServices?:string[];
  healthPins?:Record<string,string>;
}
export interface LandscapeComputeBinding {
  assetId: string;
  label: string;
  kind: 'ssh' | 'local-runner';
  projects: string[];
  scopes: McpScenarioScope[];
  nodeId: string;
  diagnostics?:Record<string,LandscapeComputeDiagnostics>;
}
export interface LandscapeHost {
  id: string;
  kind: HostKind;
  address?: string;
  names?: string[];
  notes?: string;
  /** 不属于任何登记服务也不算未登记的主机自带单元；支持 * 通配。 */
  baselineUnits: string[];
  compute?: LandscapeComputeBinding;
}

export interface LandscapeRepo {
  id: string;
  github: string;
  localPath?: string;
  /** 关联的公司项目（project 表 id）；同一项目不能有两个仓库登记。 */
  project?: string;
  purpose: string;
  status: 'active' | 'unknown';
}

export interface LandscapeService {
  id: string;
  repo: string;
  host: string;
  kind: ServiceKind;
  /** systemd/launchd 的单元名或 label；worker/pages 的平台资源名；paseo-plugin 的插件 id。 */
  unit: string;
  listen?: string;
  route?: string;
  deploy: string;
  rollback: string;
  health?: string;
  /** active/review 视为应存在，retire/stale 视为应消失（见 rules）。 */
  status: ServiceStatus;
  verified: boolean;
  notes?: string;
}

export interface Landscape {
  version: 1;
  updatedAt: string;
  rules: string[];
  hosts: LandscapeHost[];
  repos: LandscapeRepo[];
  services: LandscapeService[];
}

const HOST_KINDS: readonly HostKind[] = ['vps', 'mac', 'cloudflare'];
const SERVICE_KINDS: readonly ServiceKind[] = ['systemd', 'timer', 'launchd', 'paseo-plugin', 'worker', 'pages'];
const SERVICE_STATUSES: readonly ServiceStatus[] = ['active', 'review', 'retire', 'stale'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new CompanyError('invalid', `landscape: ${field} 缺失或不是字符串`);
  return value;
};

const optionalText = (value: unknown, field: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new CompanyError('invalid', `landscape: ${field} 不是字符串`);
  return value;
};

const textArray = (value: unknown, field: string): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new CompanyError('invalid', `landscape: ${field} 不是字符串数组`);
  }
  return value as string[];
};

const oneOf = <T extends string>(value: unknown, options: readonly T[], field: string): T => {
  if (typeof value !== 'string' || !options.includes(value as T)) {
    throw new CompanyError('invalid', `landscape: ${field} 取值 ${JSON.stringify(value)} 不合法`);
  }
  return value as T;
};

const ASSET_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const NODE_ID = /^(?:native:)?[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ASSET_LABEL = /^[\p{L}\p{N} _-]{1,80}$/u;
/** Owner's exact, non-sensitive absolute POSIX path registration. Reject
 * expansion, traversal, private components and excessively broad roots here;
 * the runner independently verifies actual types and resolved paths. */
const DIAG_PATH_ID=/^[a-z0-9][a-z0-9_-]{0,63}$/;
const DIAG_UNIT=/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
const invalidDiagnostic=():never=>{throw new CompanyError('invalid','landscape: 计算资产诊断登记无效');};
function diagnosticPath(value:unknown):value is string {
  if(typeof value!=='string'||value.length>1024||!/^\/[A-Za-z0-9_. /-]+$/.test(value))return false;
  const parts=value.slice(1).split('/');
  if(parts.length<2||parts.some(c=>!c||c.length>255||c.trim()!==c||c.startsWith('.')||
      /private|vault|secret|token|key|credential|password|keychain/i.test(c)))return false;
  if(/^\/(?:proc|sys|dev|etc|root)(?:\/|$)/.test(value)||
      /^\/(?:Users|home)\/[^/]+$/.test(value))return false;
  return true;
}
function parseDiagnosticPaths(raw:unknown,logs=false):Record<string,LandscapeComputePath>|undefined{
  if(raw===undefined)return undefined;
  if(!isRecord(raw)||Object.keys(raw).length>32)return invalidDiagnostic();
  return Object.fromEntries(Object.entries(raw).map(([id,entry])=>{
    if(!DIAG_PATH_ID.test(id)||!isRecord(entry)||Object.keys(entry).length!==2||
      !diagnosticPath(entry.root)||!diagnosticPath(entry.path)||
      !(entry.path===entry.root||entry.path.startsWith(entry.root+'/'))||
      (logs&&(!entry.root.endsWith('/logs')||entry.path===entry.root||!(/\.(?:log|jsonl)$/.test(entry.path)))))
      return invalidDiagnostic();
    return [id,{root:entry.root,path:entry.path}];
  }));
}
function parseDiagnosticUnits(raw:unknown):string[]|undefined{
  if(raw===undefined)return undefined;
  if(!Array.isArray(raw)||raw.length>32||
      raw.some(unit=>typeof unit!=='string'||!DIAG_UNIT.test(unit))||
      new Set(raw).size!==raw.length)return invalidDiagnostic();
  return [...raw];
}
function parseDiagnosticHealthPins(raw:unknown):Record<string,string>|undefined {
  if(raw===undefined)return undefined;
  if(!isRecord(raw)||Object.keys(raw).length>16)return invalidDiagnostic();
  return Object.fromEntries(Object.entries(raw).map(([url,address])=>{
    if(!url.startsWith('https://')||controlledHealthUrl(url)!==url||!isPublicDiagnosticAddress(address))return invalidDiagnostic();
    // Core execution policy subsequently enforces publicly routable IPs and
    // exact registered health URL membership. No private address inference.
    return [url,address];
  }));
}
function parseComputeDiagnostics(raw:unknown,projects:string[]):Record<string,LandscapeComputeDiagnostics>|undefined{
  if(raw===undefined)return undefined;
  if(!isRecord(raw)||Object.keys(raw).length>projects.length)return invalidDiagnostic();
  return Object.fromEntries(Object.entries(raw).map(([project,policy])=>{
    if(!projects.includes(project)||!isRecord(policy)||
      Object.keys(policy).some(k=>!['logServices','logFiles','directories','repositories','restartableServices','healthPins'].includes(k)))
      return invalidDiagnostic();
    const logServices=parseDiagnosticUnits(policy.logServices),restartableServices=parseDiagnosticUnits(policy.restartableServices),
      logFiles=parseDiagnosticPaths(policy.logFiles,true),directories=parseDiagnosticPaths(policy.directories),
      repositories=parseDiagnosticPaths(policy.repositories),healthPins=parseDiagnosticHealthPins(policy.healthPins);
    return [project,{...(logServices?{logServices}:{}),...(restartableServices?{restartableServices}:{}),
      ...(logFiles?{logFiles}:{}),...(directories?{directories}:{}),...(repositories?{repositories}:{}),...(healthPins?{healthPins}:{})}];
  }));
}
function parseCompute(raw: unknown, kind: HostKind, address: string | undefined): LandscapeComputeBinding | undefined {
  if (raw === undefined) return undefined;
  const invalid = ():never => {throw new CompanyError('invalid','landscape: 计算资产绑定无效');};
  if (!isRecord(raw)||Object.keys(raw).some(key=>!['assetId','label','kind','projects','scopes','nodeId','diagnostics'].includes(key))||
    typeof raw.assetId!=='string'||!ASSET_ID.test(raw.assetId)||typeof raw.label!=='string'||!ASSET_LABEL.test(raw.label)||
    typeof raw.nodeId!=='string'||!NODE_ID.test(raw.nodeId))return invalid();
  if (raw.kind!=='ssh'&&raw.kind!=='local-runner')return invalid();
  if ((raw.kind==='ssh'&&(kind!=='vps'||!address||!validComputeAddress(address))) ||
    (raw.kind==='local-runner'&&kind!=='mac'&&kind!=='vps'))return invalid();
  if(!Array.isArray(raw.projects)||raw.projects.length<1||raw.projects.length>100||
    raw.projects.some(p=>typeof p!=='string'||!PROJECT_ID.test(p))||new Set(raw.projects).size!==raw.projects.length||
    !Array.isArray(raw.scopes)||raw.scopes.length<1||raw.scopes.length>3||
    raw.scopes.some(sc=>!(MCP_SCENARIO_SCOPES as readonly unknown[]).includes(sc))||new Set(raw.scopes).size!==raw.scopes.length)return invalid();
  const projects=[...raw.projects] as string[];
  const diagnostics=parseComputeDiagnostics(raw.diagnostics,projects);
  return {assetId:raw.assetId,label:raw.label,kind:raw.kind,projects,scopes:[...raw.scopes] as McpScenarioScope[],nodeId:raw.nodeId,...(diagnostics?{diagnostics}:{})};
}
/** Addresses are read only from the private registry. Still refuse option/URI/userinfo/path
 * syntax so even a malformed deployment file cannot turn an SSH target into command arguments. */
export function validComputeAddress(v: string): boolean {
  if(v.length<1||v.length>253||v.startsWith('-')||/[\s/@\\?#%\[\]]/.test(v))return false;
  if(v.includes(':')){
    if(!/^[0-9a-fA-F:]+$/.test(v))return false;
    try{return new URL('http://['+v+']/').hostname.startsWith('[');}catch{return false;}
  }
  return v.split('.').every(part=>/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part));
}

/** 解析并校验登记表；结构不合法抛 CompanyError('invalid')。 */
export function parseLandscape(raw: unknown): Landscape {
  if (!isRecord(raw)) throw new CompanyError('invalid', 'landscape: 根必须是对象');
  if (raw.version !== 1) throw new CompanyError('invalid', 'landscape: version 必须为 1');
  const updatedAt = requireText(raw.updatedAt, 'updatedAt');
  const rules = textArray(raw.rules, 'rules');
  if (!Array.isArray(raw.hosts) || !Array.isArray(raw.repos) || !Array.isArray(raw.services)) {
    throw new CompanyError('invalid', 'landscape: hosts/repos/services 必须是数组');
  }
  const unique = (ids: string[], what: string) => {
    if (new Set(ids).size !== ids.length) throw new CompanyError('invalid', `landscape: ${what} id 重复`);
  };
  const hosts: LandscapeHost[] = raw.hosts.map((row, index) => {
    if (!isRecord(row)) throw new CompanyError('invalid', `landscape: hosts[${index}] 不是对象`);
    const kind=oneOf(row.kind, HOST_KINDS, `hosts[${index}].kind`);
    const address=optionalText(row.address, `hosts[${index}].address`);
    const compute=parseCompute(row.compute,kind,address);
    return {
      id: requireText(row.id, `hosts[${index}].id`),
      kind,
      address,
      ...(compute?{compute}:{}),
      names: row.names === undefined ? undefined : textArray(row.names, `hosts[${index}].names`),
      notes: optionalText(row.notes, `hosts[${index}].notes`),
      baselineUnits: textArray(row.baselineUnits, `hosts[${index}].baselineUnits`),
    };
  });
  const repos: LandscapeRepo[] = raw.repos.map((row, index) => {
    if (!isRecord(row)) throw new CompanyError('invalid', `landscape: repos[${index}] 不是对象`);
    return {
      id: requireText(row.id, `repos[${index}].id`),
      github: requireText(row.github, `repos[${index}].github`),
      localPath: optionalText(row.localPath, `repos[${index}].localPath`),
      project: optionalText(row.project, `repos[${index}].project`),
      purpose: requireText(row.purpose, `repos[${index}].purpose`),
      status: oneOf(row.status, ['active', 'unknown'] as const, `repos[${index}].status`),
    };
  });
  unique(hosts.map(host => host.id), 'hosts');
  unique(repos.map(repo => repo.id), 'repos');
  const projects = repos.map(repo => repo.project).filter((project): project is string => project !== undefined);
  unique(projects, 'repo.project');
  const bindings=hosts.flatMap(host=>host.compute?[host.compute]:[]);
  unique(bindings.map(binding=>binding.assetId), 'compute.assetId');
  const activeProjects=new Set(repos.flatMap(repo=>repo.project&&repo.status==='active'?[repo.project]:[]));
  if(bindings.some(binding=>binding.projects.some(project=>!activeProjects.has(project))))
    throw new CompanyError('invalid','landscape: 计算资产项目必须已登记为有效仓库项目');
  const hostIds = new Set(hosts.map(host => host.id));
  const repoIds = new Set(repos.map(repo => repo.id));
  const services: LandscapeService[] = raw.services.map((row, index) => {
    if (!isRecord(row)) throw new CompanyError('invalid', `landscape: services[${index}] 不是对象`);
    const service = {
      id: requireText(row.id, `services[${index}].id`),
      repo: requireText(row.repo, `services[${index}].repo`),
      host: requireText(row.host, `services[${index}].host`),
      kind: oneOf(row.kind, SERVICE_KINDS, `services[${index}].kind`),
      unit: requireText(row.unit, `services[${index}].unit`),
      listen: optionalText(row.listen, `services[${index}].listen`),
      route: optionalText(row.route, `services[${index}].route`),
      deploy: requireText(row.deploy, `services[${index}].deploy`),
      rollback: requireText(row.rollback, `services[${index}].rollback`),
      health: optionalText(row.health, `services[${index}].health`),
      status: oneOf(row.status, SERVICE_STATUSES, `services[${index}].status`),
      verified: row.verified === true,
      notes: optionalText(row.notes, `services[${index}].notes`),
    };
    if (!repoIds.has(service.repo)) throw new CompanyError('invalid', `landscape: ${service.id} 的 repo ${service.repo} 未登记`);
    if (!hostIds.has(service.host)) throw new CompanyError('invalid', `landscape: ${service.id} 的 host ${service.host} 未登记`);
    return service;
  });
  unique(services.map(service => service.id), 'services');
  return { version: 1, updatedAt, rules, hosts, repos, services };
}

/** 编译后的登记表：启动时校验，不合法直接失败，不把脏登记带进运行时。 */
let readPrivate: (() => unknown) | undefined;
export function installLandscapeSource(source?: () => unknown): void { readPrivate = source; }
export function deploymentLandscape(): Landscape {
  try {
    const data = parseLandscape(readPrivate?.());
    if (data.hosts.length && data.services.length && data.repos.length) return data;
  } catch { /* Never expose parser diagnostics, filesystem errors or input. */ }
  throw new CompanyError('not_configured', 'landscape_not_configured');
}
export function optionalDeploymentLandscape(): Landscape | undefined {
  try { return deploymentLandscape(); } catch { return undefined; }
}
/** Existing landscape viewers predate compute bindings. Keep their public/legacy shape;
 * the private compute target is consumed ONLY by the new registry execution path. */
export function legacyLandscapeView(landscape:Landscape):Landscape {
  return {...landscape,hosts:landscape.hosts.map(({compute:_,...host})=>host)};
}

/** 采集器注入的外部命令执行器：本机 execFile 的简化契约，测试用假实现。 */
export interface ExecResult { code: number; stdout: string; stderr: string }
export type ExecFn = (command: string, args: string[]) => Promise<ExecResult>;

/** 一次实机核对的结果；某项采集失败记 null 并在 errors 里写一条已脱敏的原因。 */
export interface HostObservation {
  host: string;
  at: string;
  source: 'owner-cron' | 'plugin';
  units: string[] | null;
  listen: string[] | null;
  caddyRoutes: string[] | null;
  errors: string[];
}

export interface Drift {
  host: string;
  /** units 采集失败（null）时为 true：这次比对不出结论，三个列表为空。 */
  unknown: boolean;
  /** 实机出现但既未登记也不属于主机基线的单元。 */
  undeclared: string[];
  /** 登记为应存在（active/review）但实机没有的单元。 */
  missing: string[];
  /** 登记为应消失（retire/stale）但实机仍在的单元。 */
  retireStillPresent: string[];
}

/** 参与实机比对的单元类服务；worker/pages 不在这类系统观测范围里。 */
const OBSERVED_KINDS: ReadonlySet<ServiceKind> = new Set(['systemd', 'timer', 'launchd', 'paseo-plugin']);

/** 声明了的单元全集；x.timer 同时声明 x.service（timer 一定拉起配套 service）。 */
export function declaredUnits(landscape: Landscape, host: string): Set<string> {
  const units = new Set<string>();
  for (const service of landscape.services) {
    if (service.host !== host || !OBSERVED_KINDS.has(service.kind)) continue;
    units.add(service.unit);
    if (service.unit.endsWith('.timer')) units.add(`${service.unit.slice(0, -'.timer'.length)}.service`);
  }
  return units;
}

/** baselineUnits 的 * 通配（只有 * 一个元字符，其余字面匹配）。 */
export function baselineMatch(patterns: readonly string[], unit: string): boolean {
  return patterns.some((pattern) => {
    const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    return regex.test(unit);
  });
}

const sorted = (items: Iterable<string>): string[] => [...new Set(items)].sort();

/** 把一次实机观测与登记表比对；只覆盖该 host 上单元类服务。 */
export function compareObservation(landscape: Landscape, obs: HostObservation): Drift {
  const base: Drift = { host: obs.host, unknown: false, undeclared: [], missing: [], retireStillPresent: [] };
  if (obs.units === null) return { ...base, unknown: true };
  const observed = new Set(obs.units);
  const declared = declaredUnits(landscape, obs.host);
  const baseline = landscape.hosts.find(host => host.id === obs.host)?.baselineUnits ?? [];
  const expected: string[] = [];
  const gone: string[] = [];
  for (const service of landscape.services) {
    if (service.host !== obs.host || !OBSERVED_KINDS.has(service.kind)) continue;
    const implied = service.unit.endsWith('.timer') ? `${service.unit.slice(0, -'.timer'.length)}.service` : undefined;
    if (service.status === 'active' || service.status === 'review') {
      expected.push(service.unit);
      if (implied) expected.push(implied);
    } else {
      gone.push(service.unit);
      if (implied) gone.push(implied);
    }
  }
  return {
    host: obs.host,
    unknown: false,
    undeclared: sorted([...observed].filter(unit => !declared.has(unit) && !baselineMatch(baseline, unit))),
    missing: sorted(expected.filter(unit => !observed.has(unit))),
    retireStillPresent: sorted(gone.filter(unit => observed.has(unit))),
  };
}

/** 项目（project 表 id）经 repo.project 关联到的服务清单；无关联仓库返回空。 */
export function servicesForProject(landscape: Landscape, projectId: string):
  Array<Pick<LandscapeService, 'id' | 'host' | 'kind' | 'unit' | 'listen' | 'route' | 'deploy' | 'rollback' | 'status'>> {
  const repoIds = new Set(landscape.repos.filter(repo => repo.project === projectId).map(repo => repo.id));
  return landscape.services
    .filter(service => repoIds.has(service.repo))
    .map(({ id, host, kind, unit, listen, route, deploy, rollback, status }) =>
      ({ id, host, kind, unit, listen, route, deploy, rollback, status }));
}

/** 服务登记的主机 id；未登记返回 undefined。 */
export function hostOfService(landscape: Landscape, serviceId: string): string | undefined {
  return landscape.services.find(service => service.id === serviceId)?.host;
}
