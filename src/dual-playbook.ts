/** Owner-maintained coordination instructions. A playbook describes workflow, never authority.
 * A seat caller supplies ONLY server-resolved tenant, scope and projects after live seat/grant checks.
 * No caller-submitted identity, tenant, endpoint, or project grants enter the owner command. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { dailySafeProse, dualDisplayText } from './dual-display-text.ts';
import { isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';
import { sha256Hex } from './sha256.ts';

type Input = Record<string, unknown>;
type Command = 'mcp.playbook.get' | 'mcp.playbook.set';
type Layer = 'global' | 'scene' | 'project';
type Layers = {global:string;scenes:Partial<Record<McpScenarioScope,string>>;projects:Record<string,string>};
type Identity = 'coordinator'|'executor';
type ExecutorLayers = {global:string;projects:Record<string,string>};
type BothLayers = Layers & {executor:ExecutorLayers};
type Overrides = Omit<Layers,'global'> & {global:string|null};
type ExecutorOverrides = {global:string|null;projects:Record<string,string>};
type Stored = Overrides & {executor:ExecutorOverrides;kind:'dual_playbooks';tenantId:string;version:number;updatedAt:string;updatedBy:string};
type Actor = {kind:string;sub:string;tenantId:string};
type Choice = {scope:McpScenarioScope;projects:string[]};
export type SeatPlaybook = {playbookMarkdown:string;playbookVersion:number;playbookHash:string};
export type OwnerPlaybookView = {version:number;hash:string;updatedAt:string|null;updatedBy:string|null;
  playbookHash:string;coordinatorRules:string;current:BothLayers;defaults:BothLayers;projectIds:string[];preview:SeatPlaybook};

// Mandatory operating boundary remains visible when the owner has saved a custom global
// layer. Do not edit or overwrite their stored prose during a release.
export const TEAM_OPERATING_RULES='## 团队执行边界\n协调者绝不读取业务代码，派工前不读、验收时也不读。先通过 coordination_team 拉团再派工；Session 仅老板可建，严格独占，禁止浏览器唤醒。按可独立自验的小任务派工，执行者自行实现、发布并在生产环境确认生效后交自测报告。协调者只审报告真伪、证据完整性及逻辑漏洞，有疑点或缺证直接退回 rework。';
const GLOBAL = [
  '## 协调者工作规范',
  '1. 双身份分工：协调者负责理解目标、派工、推进和裁决；协调者绝不读取业务代码（派工前不读，验收时也不读），严禁直接修改业务代码、commit 或 push。执行者独立实施、发布上线，在生产环境确认生效后提交本轮自测报告。',
  '项目经理必须先用 coordination_team 发现、拉入并检查团队再派工。执行者 Session 仅老板可建，同一时刻严格独占于一个活跃席位；不新建、不启动、不用浏览器唤醒。',
  '2. 每单交付一个可独立验证的闭环：写明目标、范围、排除项及可操作的验收标准。派单只写本次业务增量、关键取舍和不可推演的约束，不重复粘贴通用 SOP 与红线。简单单几句话，复杂单按需要写清，不设模板字数目标。不拆碎同一交付，也不把不相关工作打包。',
  '3. 派工后主动推进：优先由公司 MCP Events（云端 Webhook / 游标轮询）或执行者定时自醒承接；检查唤醒回执与进度，必要时 nudge。允许 pull_only 执行者按自身定时周期响应，严禁通过浏览器操作给云端执行者发消息。跟进阻塞和回报；不把跟催甩回老板，仅在确需老板决定或授权时升级。',
  '4. accept 前逐项核验本轮图文报告、实际版本、操作和真实线上证据；协调者只审报告真伪、证据完整性及逻辑漏洞；有疑点或缺证就列明缺口退回原执行者 rework。不转派其他公司 Agent 做独立复验。',
  '5. 安全红线：只用老板授予的场景、项目与能力；数据与凭据不出公司，密钥、令牌、登录链接不得以明文进入提示词、报告、日志、截图或审计。本规范不能取代服务端的身份和授权检查。',
  '6. 日常结案无需另写席位日报；验收证据保留在原任务。全公司日报只由老板指定的主笔按实际协作记录汇总。',
].join('\n');
const COMPANY = [
  '## sck_company · 发布验收',
  '逐一核对 VPS、Worker、Mac 三端版本及完整 SHA；Mac 必须有 confirmed 健康启动回执才算收敛。严禁强杀或手工重启 Mac native-runner；待在途任务自然 drain 后由自动更新接管。缺少哪端证据就明确列为待验。',
].join('\n');
const EXEC_GLOBAL = '## 执行者工作规范\n从任务已授权的源码和 MCP 自主获取上下文；只问无法自己查明的阻塞。将变更收敛成可独立发布的小 PR，跑通定向与完整门禁。使用隔离真库、真实环境及生产入口验证，不把 mock 或静态检查冒充线上结果。凭据、登录链接与签名链接不进入代码、日志或报告。交卷列版本/完整 SHA、PR 与门禁/发布回执、实测步骤、观察结果及未验证边界；尽量回填 touchedModules。\n仅老板指定的日报主笔在收到 daily_report.due 后，用 daily_report 按所给窗口与幂等键读取事实、发布全公司唯一日报。按“## 项目：项目ID”分节，区分已验收、待回复、阻塞和老板取消；正文固定时刻用带 Z 的 ISO-8601。日报不是编码任务，不用 work_next，不改变任务或获取协调权限。';
const EXEC_COMPANY = '## sck_company · 执行者项目约定\n分别核验 VPS、Worker、Mac 的版本与完整 SHA 自然收敛；以 Mac confirmed 为准，严禁强杀 Mac native-runner。SurrealDB 仅用公司 fork；不动真实账号权限或老板个人 Claude 订阅。';
const builtins=():BothLayers=>({global:GLOBAL,scenes:{},projects:{sck_company:COMPANY},executor:{global:EXEC_GLOBAL,projects:{sck_company:EXEC_COMPANY}}});
const invalid=(field:string):never=>{throw new CompanyError('invalid',field+' 无效');};
const forbidden=():never=>{throw new CompanyError('forbidden','仅老板可维护协调工作规范');};
const conflict=():never=>{throw new CompanyError('conflict','规范版本或请求键冲突，请重新加载后核对');};
const unavailable=():never=>{throw new CompanyError('unavailable','无法安全确认协调规范记录');};
const obj=(v:unknown):v is Input=>!!v && typeof v==='object' && !Array.isArray(v);
const validProject=(v:unknown):v is string=>typeof v==='string' && /^[a-z][a-z0-9_-]{0,40}$/.test(v);
const validIdentity=(v:unknown):v is string=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9_:@.-]{0,255}$/.test(v) && dualDisplayText(v)===v;
const own=(o:Record<string,string|undefined>,key:string):string|undefined=>Object.hasOwn(o,key)?o[key]:undefined;
const HEAD='dual:playbooks:';
const headRef=(tenant:string)=>new RecordId('company_meta',HEAD+sha256Hex(tenant));
const receiptRef=(tenant:string,subject:string,key:string)=>new RecordId('company_meta','dual:playbook-request:'+sha256Hex(JSON.stringify([tenant,subject,key])));
const eventRef=(tenant:string,version:number)=>new RecordId('audit','dual_playbook:'+sha256Hex(tenant)+':'+String(version).padStart(16,'0'));
// Legacy project registrations are company/database-wide. If a registration explicitly carries a tenant,
// fail closed on EVERY declared tenant field; never list names, private paths, URLs or registry contents.
const projectTenant='(tenantId=NONE OR tenantId=$tenant) AND (tenant_id=NONE OR tenant_id=$tenant)';
const shortHash=(text:string)=>sha256Hex(text).slice(0,16);
const fixed=(input:Input,fields:string[])=>{
  if(!obj(input)||Object.keys(input).some(k=>!fields.includes(k)))return invalid('参数');
};
function choice(scope:unknown,projects:unknown):Choice {
  if(typeof scope!=='string'||!isMcpScenarioScope(scope))return invalid('scope');
  if(!Array.isArray(projects)||projects.length>100||Array.from(projects).some(k=>!validProject(k)))return invalid('projects');
  return {scope,projects:[...new Set(projects as string[])].sort()};
}
// Treat signed links as credentials, even when relative/Markdown/encoded or for a provider whose query keys
// the daily-report legacy scanner doesn't recognize. Never quote rejected input. Ambiguous deep encoding is denied.
function textOf(raw:unknown,layer:Layer):string {
  const limit=layer==='global'?4000:2000;
  // The UI counts Unicode code points (e.g. an astral CJK character is one 字).
  // Bound UTF-16 first so a huge rejected payload is never copied/decoded.
  if(typeof raw!=='string'||raw.length>limit*2||Array.from(raw).length>limit||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(raw))return invalid('规范正文');
  const s=dailySafeProse(raw,'规范正文',limit*2);
  let checked=s;
  for(let i=0;i<5;i++){
    if(dualDisplayText(checked)!==checked ||
      /\/api\/agent-login\b|[?&;](?:code|login_grant|ticket|sig|signature|key-pair-id|policy|awsaccesskeyid|googleaccessid|x-(?:amz|goog)-[\w-]+)\s*=|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(checked))return invalid('规范正文含敏感材料');
    const next=checked.replace(/%([a-f\d]{2})/gi,(_,x:string)=>String.fromCharCode(parseInt(x,16)))
      .replace(/&(?:amp|#0*38|#x0*26);/gi,'&');
    if(checked===next)return s;
    checked=next;
  }
  return invalid('规范正文编码');
}
function checkedHead(raw:unknown,tenant:string):Stored|null {
  if(raw==null)return null;
  if(!obj(raw)||raw.kind!=='dual_playbooks'||raw.tenantId!==tenant||!Number.isSafeInteger(raw.version)||
    Number(raw.version)<1||typeof raw.updatedAt!=='string'||!Number.isFinite(Date.parse(raw.updatedAt))||!validIdentity(raw.updatedBy)||
    !obj(raw.scenes)||!obj(raw.projects))return unavailable();
  try{
    const checked=(entries:Input,layer:'scene'|'project')=>Object.fromEntries(Object.entries(entries).map(([k,v])=>{
      if(layer==='scene'?!isMcpScenarioScope(k):!validProject(k))return unavailable();
      return [k,textOf(v,layer)];
    }));
    if(raw.executor!=null&&(!obj(raw.executor)||!obj(raw.executor.projects)))return unavailable();
    const e=obj(raw.executor)?raw.executor:{};
    return {executor:{global:e.global==null?null:textOf(e.global,'global'),projects:checked(obj(e.projects)?e.projects:{},'project')},kind:'dual_playbooks',tenantId:tenant,version:raw.version as number,updatedAt:raw.updatedAt,updatedBy:raw.updatedBy,
      global:raw.global==null?null:textOf(raw.global,'global'),scenes:checked(raw.scenes,'scene'),projects:checked(raw.projects,'project')};
  }catch{return unavailable();}
}
function effective(row:Stored|null):BothLayers {
  const defaults=builtins();
  return {executor:{global:row?.executor.global??EXEC_GLOBAL,projects:{...defaults.executor.projects,...row?.executor.projects}},global:row?.global??defaults.global,scenes:{...defaults.scenes,...row?.scenes},projects:{...defaults.projects,...row?.projects}};
}
function assemble(layers:BothLayers,view:Choice,version:number,identity:Identity='coordinator'):SeatPlaybook{
  const selected=identity==='executor'?layers.executor:layers;
  const middle=identity==='executor'?[]:[...(layers.global===GLOBAL?[]:[TEAM_OPERATING_RULES]),own(layers.scenes,view.scope)];
  const markdown=[selected.global,...middle,...view.projects.map(k=>own(selected.projects,k))]
    .filter((s):s is string=>typeof s==='string'&&s.length>0).join('\n\n');
  return {playbookMarkdown:markdown,playbookVersion:version,playbookHash:shortHash(markdown)};
}
function ownerView(row:Stored|null,projectIds:string[],view:Choice,identity:Identity):OwnerPlaybookView{
  const current=effective(row),version=row?.version??0,preview=assemble(current,view,version,identity);
  return {version,hash:preview.playbookHash,playbookHash:preview.playbookHash,coordinatorRules:TEAM_OPERATING_RULES,updatedAt:row?.updatedAt??null,updatedBy:row?.updatedBy??null,current,defaults:builtins(),projectIds,preview};
}
function ids(raw:unknown):string[] {
  if(!Array.isArray(raw))return unavailable();
  return [...new Set(raw.filter(validProject))].sort();
}
async function ownerSnapshot(db:Surreal,tenant:string){
  const [result]=await db.query<[{row:unknown;projectIds:unknown}]>(`RETURN {
    row:(SELECT kind,tenantId,version,updatedAt,updatedBy,global,scenes,projects,executor FROM ONLY $head),
    projectIds:(SELECT VALUE record::id(id) FROM project WHERE ${projectTenant})
  };`,{head:headRef(tenant),tenant});
  if(!result)return unavailable();
  return {row:checkedHead(result.row,tenant),projectIds:ids(result.projectIds)};
}
/** Only for an authorized seat (including its legacy default projection). No layer from another
 * tenant/scene/project is returned to the coordinator or even fetched across the database boundary. */
export async function seatPlaybook(db:Surreal,seat:{tenantId:string;scope:McpScenarioScope;projects:readonly string[]}):Promise<SeatPlaybook> {
  if(!validIdentity(seat?.tenantId))return forbidden();
  const view=choice(seat.scope,seat.projects),tenant=seat.tenantId;
  const [row]=await db.query<[unknown]>(`RETURN (SELECT kind,tenantId,version,updatedAt,updatedBy,global,
    object::from_entries(object::entries(scenes).filter(|$pair| $pair[0]=$scope)) AS scenes,
    object::from_entries(object::entries(projects).filter(|$pair| $pair[0] IN $keys)) AS projects
    FROM ONLY $head);`,{head:headRef(tenant),scope:view.scope,keys:view.projects});
  const stored=checkedHead(row,tenant);
  return assemble(effective(stored),view,stored?.version??0);
}

/** Executed only for the authenticated holder's already selected task. Never fetch the owner/other project text. */
export async function executorPlaybook(db:Surreal,tenant:string,scope:McpScenarioScope,project:string,knownHash:unknown){
  if(!validIdentity(tenant)||!validProject(project))return forbidden();
  const [row]=await db.query<[unknown]>(`RETURN (SELECT kind,tenantId,version,updatedAt,updatedBy,{} AS scenes,{} AS projects,
    {global:executor.global,projects:object::from_entries(object::entries(executor.projects ?? {}).filter(|$pair| $pair[0]=$project))} AS executor
    FROM ONLY $head);`,{head:headRef(tenant),project});
  const stored=checkedHead(row,tenant),p=assemble(effective(stored),choice(scope,[project]),stored?.version??0,'executor');
  return {hash:p.playbookHash,version:p.playbookVersion,...(knownHash===p.playbookHash?{}:{markdown:p.playbookMarkdown})};
}
interface Mutation {expected:number;requestKey:string;layer:Layer;key:string|null;value:string|null}
function mutation(input:Input):Mutation {
  const {expectedVersion:expected,requestKey,layer,key,value}=input;
  if(typeof expected!=='number'||!Number.isSafeInteger(expected)||expected<0||expected>=Number.MAX_SAFE_INTEGER)return invalid('expectedVersion');
  if(typeof requestKey!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestKey)||dualDisplayText(requestKey)!==requestKey)return invalid('requestKey');
  if(layer!=='global'&&layer!=='scene'&&layer!=='project')return invalid('layer');
  if(layer==='global'?key!==undefined:layer==='scene'?(typeof key!=='string'||!isMcpScenarioScope(key)):!validProject(key))return invalid('key');
  return {expected,requestKey,layer,key:typeof key==='string'?key:null,value:value===null?null:textOf(value,layer)};
}
function updated(row:Overrides|null,m:Mutation):Overrides {
  const layers={global:row?.global??null,scenes:{...row?.scenes},projects:{...row?.projects}};
  if(m.layer==='global')layers.global=m.value;
  else{
    const field=m.layer==='scene'?'scenes':'projects', map:Record<string,string>=layers[field];
    if(m.value===null)delete map[m.key!];else Object.defineProperty(map,m.key!,{value:m.value,enumerable:true,configurable:true,writable:true});
  }
  return layers;
}
const collision=(err:unknown)=>/already exists|transaction.*(?:conflict|retry)|(?:conflict|retry).*transaction|read or write conflict/i.test(err instanceof Error?err.message:'');
interface Receipt {kind:string;tenantId:string;actorSub:string;digest:string;row:unknown;projectIds:unknown}
/** Owner authority is established OUTSIDE the request object by the authenticated gateway. The
 * runtime kind check is intentional: even callers that bypass TypeScript cannot invoke this as an Agent. */
export async function ownerPlaybook(db:Surreal,command:Command,input:Input,actor:Actor):Promise<OwnerPlaybookView>{
  if(actor?.kind!=='owner'||!validIdentity(actor.sub)||!validIdentity(actor.tenantId))return forbidden();
  if(command!=='mcp.playbook.get'&&command!=='mcp.playbook.set')return invalid('命令');
  const isSet=command==='mcp.playbook.set';
  fixed(input,isSet?['identity','scope','projects','expectedVersion','requestKey','layer','key','value']:[ 'identity','scope','projects']);
  const identity=input.identity??'coordinator';if(identity!=='coordinator'&&identity!=='executor')return invalid('identity');
  const tenant=actor.tenantId,subject=actor.sub;
  const view=choice(input.scope===undefined?'company.self_upgrade':input.scope,input.projects===undefined?[]:input.projects);
  const m=isSet?mutation(input):undefined;
  if(identity==='executor'&&m?.layer==='scene')return invalid('executor 没有场景层');
  const previewChoice=(ids:string[])=>!isSet&&input.projects===undefined&&view.scope==='company.self_upgrade'&&ids.includes('sck_company')?{...view,projects:['sck_company']}:view;
  const registered=(projectIds:string[],key:string|null)=> {
    if(!view.projects.every(k=>projectIds.includes(k))||(key!==null&&!projectIds.includes(key)))return invalid('未登记项目');
  };
  if(!m){const {row,projectIds}=await ownerSnapshot(db,tenant);registered(projectIds,null);return ownerView(row,projectIds,previewChoice(projectIds),identity);}

  const ref=receiptRef(tenant,subject,m.requestKey),digest=sha256Hex(JSON.stringify([m.expected,m.layer,m.key,m.value,view.scope,view.projects,...(identity==='executor'?['executor']:[])]));
  const replay=async()=>{
    const receipt=await db.select<Receipt>(ref);
    if(!receipt)return undefined;
    if(receipt.kind!=='dual_playbook_receipt'||receipt.tenantId!==tenant||receipt.actorSub!==subject)return unavailable();
    if(receipt.digest!==digest)return conflict();
    const previously=checkedHead(receipt.row,tenant);
    if(!previously||previously.version!==m.expected+1)return unavailable();
    return ownerView(previously,ids(receipt.projectIds),previewChoice(ids(receipt.projectIds)),identity);
  };
  const prior=await replay();if(prior)return prior;
  const {row,projectIds}=await ownerSnapshot(db,tenant);
  const requested=m.layer==='project'?m.key:null;
  registered(projectIds,requested);
  if((row?.version??0)!==m.expected)return (await replay())??conflict();
  const eo=row?.executor??{global:null,projects:{}};
  const coord=identity==='coordinator'?updated(row,m):{global:row?.global??null,scenes:row?.scenes??{},projects:row?.projects??{}};
  const exe=identity==='executor'?updated({...eo,scenes:{}},m):eo;
  const next={...coord,executor:{global:exe.global,projects:exe.projects}},version=m.expected+1;
  const vars={head:headRef(tenant),receipt:ref,event:eventRef(tenant,version),tenant,subject,expected:m.expected,version,digest,
    identity,layer:m.layer,key:m.key,reset:m.value===null,valueHash:m.value===null?null:shortHash(m.value),
    wanted:[...new Set([...view.projects,...(requested?[requested]:[])])],
    data:{...next,kind:'dual_playbooks',tenantId:tenant,updatedBy:subject,version}};
  // The journal is append-only and contains only operation metadata and a text fingerprint.
  // The immutable private receipt stores only already-validated overrides for exact replay, even
  // after a later edit. A single transaction creates receipt+event+head or rolls all three back.
  const sql=`BEGIN;
    LET $old=SELECT kind,tenantId,version FROM ONLY $head;
    IF $old!=NONE AND ($old.kind!='dual_playbooks' OR $old.tenantId!=$tenant) { THROW 'playbook inaccessible' };
    IF ($old.version ?? 0)!=$expected { THROW 'playbook changed' };
    LET $registered=(SELECT VALUE record::id(id) FROM project WHERE ${projectTenant});
    IF array::len(array::intersect($registered,$wanted))!=array::len($wanted) { THROW 'playbook project' };
    LET $row=object::extend($data,{updatedAt:<string>time::now()});
    UPSERT ONLY $head CONTENT $row;
    CREATE ONLY $event CONTENT {kind:'dual_playbook_event',tenantId:$tenant,actorSub:$subject,action:'set',identity:$identity,layer:$layer,
      layerKey:$key,reset:$reset,fromVersion:$expected,version:$version,valueHash:$valueHash,at:$row.updatedAt};
    CREATE ONLY $receipt CONTENT {kind:'dual_playbook_receipt',tenantId:$tenant,actorSub:$subject,digest:$digest,row:$row,projectIds:$registered};
    RETURN {committed:$row,projectIds:$registered}; COMMIT;`;
  try{
    const results=await db.query<unknown[]>(sql,vars);
    const result=results.find(v=>obj(v)&&Object.hasOwn(v,'committed'));
    if(!obj(result))return unavailable();
    const committed=checkedHead(result.committed,tenant);
    if(!committed||committed.version!==version)return unavailable();
    return ownerView(committed,ids(result.projectIds),previewChoice(ids(result.projectIds)),identity);
  }catch(error){
    // A response may be lost after the transaction committed; never apply it a second time.
    const already=await replay();if(already)return already;
    const msg=error instanceof Error?error.message:'';
    if(msg.includes('playbook project'))return invalid('未登记项目');
    if(msg.includes('playbook changed')||collision(error))return conflict();
    return unavailable();
  }
}
