/** Owner-only OAuth cloud Agent enrollment. No one-time URL or upstream credential is persisted. */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { ROLES } from './contracts.ts';
import { coordinationRecord, parseCoordinationGrant } from './coordination.ts';
import { MCP_PRINCIPALS_RECORD, MCP_PRINCIPAL_SUB, mcpPrincipalsOf, mcpPrincipalSnapshot, type McpPrincipal, parseDualIdentityFields } from './mcp-principals.ts';
import { ownerSetAgentEnabled, loginEnableEpoch, agentModeRecord } from './mcp-agent-enabled.ts';
import { ownerCancel, ownerOpen, ownerAudit, releaseDualLeases } from './dual-queue.ts';
import { ownerPlaybook } from './dual-playbook.ts';
import { ownerSessionRoster } from './dual-roster.ts';
import { ownerCloudRoster } from './dual-team.ts';
import { ownerDualSeat } from './dual-seats.ts';
import { ownerCoordinationList } from './owner-coordination-list.ts';
import { ownerDailyReport } from './daily-report.ts';
import { ownerDailyReporterConfig } from './daily-reporter.ts';
import { listTenantDailyRequests, requestTenantDailyReport } from './daily-report-schedule.ts';
import { cloudAgentScopes, isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';

import { executorWakeChannelView, parseExecutorWakeChannel, hasRetiredExecutorWakeChannel } from './executor-wake-channel.ts';
import { canonicalJson } from './command-guard.ts';
import { manageAgentPermissions, agentPermissionAudit, type PermissionActor, type PermissionPorts } from './mcp-agent-permissions.ts';

export const MCP_AGENT_COMMANDS = new Set(['mcp.agent.onboard', 'mcp.agent.update', 'mcp.agent.set_enabled', 'mcp.coordination.cancel', 'mcp.agent.audit', 'mcp.session.list', 'mcp.session.revoke', 'mcp.coordination.open', 'mcp.coordination.audit', 'mcp.coordination.list', 'mcp.coordination.seat.list', 'mcp.coordination.seat.rebind', 'mcp.coordination.seat.close', 'mcp.session_roster.list', 'mcp.session_roster.history', 'mcp.session_roster.register', 'mcp.session_roster.force_release', 'mcp.session_roster.set_draining', 'mcp.playbook.get', 'mcp.playbook.set', 'mcp.daily_report.list', 'mcp.daily_report.request', 'mcp.daily_report.config.get', 'mcp.daily_report.config.set']);
export const MCP_AGENT_ENDPOINT = 'https://company.maplayer.top/api/mcp';
export interface McpAgentAdminConfig {
  adminBase: string;
  adminToken: string;
  tenantId: string;
  fetch?: typeof fetch;
  ownerSubjects?: readonly string[];
}
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;

type FenceTarget = {kind:'sub'|'session';id:string;sub:string};
/** Non-secret per-target durable fence. Each target has its own record, not a shared sub-wide lock for session revoke. */
const fenceRecord = (kind:'sub'|'session', id:string) => new RecordId('company_meta','mcp_agent_revoke:'+kind+':'+id);
async function putFence(db:Surreal,target:FenceTarget):Promise<string> {
  const attempt=crypto.randomUUID();
  for(let retry=0;retry<3;retry++){
    try {
      const record=fenceRecord(target.kind,target.id);
      // The local revocation tombstone and an existing grant write share
      // one transaction, serializing against permission/claim changes.
      // Never create a grant as a side effect of revocation.
      await db.query(`BEGIN;
        UPSERT ONLY $record SET subject=$subject, target=$target, kind=$kind, state="pending", attempt=$attempt, updatedAt=time::now();
        IF (SELECT * FROM ONLY $grant) != NONE {
          UPDATE ONLY $grant SET dualFence=(dualFence ?? 0)+1;
        };
        COMMIT;`,{record,grant:coordinationRecord('grant',target.sub),subject:target.sub,target:target.id,kind:target.kind,attempt});
      const confirmed=await db.select<Record<string,unknown>>(record);
      if (!confirmed || confirmed.subject!==target.sub || confirmed.state!=='pending' || confirmed.attempt!==attempt) throw new Error('fence not committed');
      return attempt;
    } catch(error) {
      // Only retry confirmed transaction write conflicts, never ambiguous
      // external errors or unconfirmed commits. No upstream revoke yet.
      if(retry<2&&/transaction.*(conflict|retry)|conflict.*transaction|read or write conflict/i.test(error instanceof Error?error.message:''))continue;
      break;
    }
  }
  throw new CompanyError('temporarily_unavailable','无法持久登记撤销屏障，未发起上游吊销');
}
async function confirmFence(db:Surreal,target:FenceTarget,attempt:string):Promise<void> {
  // Single-session tombstone stays denied; a confirmed subject-wide revoke may allow subsequent newly authenticated sessions.
  try {
    const record=fenceRecord(target.kind,target.id),state=target.kind==='session'?'revoked':'confirmed';
    await db.query('UPDATE ONLY $record SET state=$state, updatedAt=time::now() WHERE attempt=$attempt;', {record,state,attempt});
    const confirmed=await db.select<Record<string,unknown>>(record);
    if (!confirmed || confirmed.subject!==target.sub || (confirmed.attempt===attempt && confirmed.state!==state)) throw new Error('fence not confirmed');
  } catch { throw new CompanyError('temporarily_unavailable','上游已确认；本地撤销屏障仍保留，请重试同一目标'); }
}
async function subjectBlocked(db:Surreal,sub:string):Promise<boolean> {
  const row=await db.select<Record<string,unknown>>(fenceRecord('sub',sub));
  return !!row && (row.subject!==sub || row.state!=='confirmed');
}
export async function mcpAgentSessionAllowed(db:Surreal,sub:string,sessionId:string|undefined,expectedEpoch?:number):Promise<boolean> {
  if (!sessionId || !KEY.test(sessionId)) return false;
  try {
    // Fence the three local checks to one snapshot; SID only comes from trusted issuer introspection.
    const states=await db.query<unknown[]>(`BEGIN; LET $f=SELECT subject,state FROM ONLY $fence;
      LET $m=SELECT kind,sub,enabled,phase,revision FROM ONLY $mode;
      RETURN {blocked:($f!=NONE AND ($f.subject!=$sub OR $f.state!='confirmed')) OR
        ($m!=NONE AND ($m.kind!='agent_enabled' OR $m.sub!=$sub OR $m.enabled!=true OR $m.phase!='complete')) OR ($check_epoch AND ($m.revision ?? 0)!=$epoch) OR record::exists($sid)}; COMMIT;`,
      {sub,check_epoch:expectedEpoch!==undefined,epoch:expectedEpoch??0,fence:fenceRecord('sub',sub),mode:agentModeRecord(sub),sid:fenceRecord('session',sessionId)});
    return states.some(x=>obj(x).blocked===false);
  } catch { return false; }
}

const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const requireId = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !KEY.test(v)) throw new CompanyError('invalid', field + ' 无效');
  return v;
};
const upstream = (): never => { throw new CompanyError('upstream_error', '身份服务响应不符合云 Agent 合同'); };
const sorted = (v: unknown): string[] => Array.isArray(v) && v.every(x => typeof x === 'string') ? [...new Set(v as string[])].sort() : [];
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

async function admin(cfg: McpAgentAdminConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await (cfg.fetch ?? fetch)(new URL('/admin/tenants/' + encodeURIComponent(cfg.tenantId) + path, cfg.adminBase), {
      method, redirect: 'error', cache: 'no-store',
      headers: { authorization: 'Bearer ' + cfg.adminToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
  } catch { throw new CompanyError('upstream_error', '云 Agent 身份服务连接失败'); }
  if (!response.ok) {
    const code = response.status === 404 ? 'not_found' : response.status === 409 ? 'conflict' : response.status === 401 || response.status === 403 ? 'forbidden' : 'upstream_error';
    throw new CompanyError(code, '云 Agent 身份服务拒绝请求（HTTP ' + response.status + '）');
  }
  try { return obj(await response.json()); } catch { return upstream(); }
}

function binding(p: McpPrincipal, cfg: McpAgentAdminConfig) {
  return p.cloudAgent && p.cloudAgent.tenantId === cfg.tenantId ? p.cloudAgent : undefined;
}

function configOf(cfg: McpAgentAdminConfig | undefined): McpAgentAdminConfig {
  if (!cfg?.adminToken || !cfg.tenantId || !cfg.adminBase) throw new CompanyError('not_configured', '缺少云 Agent IdP 管理配置');
  const u = new URL(cfg.adminBase);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new CompanyError('not_configured', 'IdP 管理地址无效');
  return cfg;
}
function loginUrlOf(raw: Record<string, unknown>, sub: string): string {
  if (raw.user_id !== sub || raw.expires_in !== 600 || typeof raw.login_url !== 'string' ||
      typeof raw.expires_at !== 'string' || !Number.isFinite(Date.parse(raw.expires_at))) return upstream();
  try {
    const u = new URL(raw.login_url);
    if (u.origin !== 'https://auth.maplayer.top' || u.pathname !== '/api/agent-login' || u.hash || u.username || u.password ||
      [...u.searchParams.keys()].length !== 1 || !/^[A-Za-z0-9_-]{32,256}$/.test(u.searchParams.get('code') ?? '')) return upstream();
    return u.href;
  } catch { return upstream(); }
}

/** Existing IdP enrollment only; server injects origin, tenant and credentials. */
function permissionPorts(cfg:McpAgentAdminConfig,db:Surreal):PermissionPorts {
  return {tenantId:cfg.tenantId,ownerSubjects:cfg.ownerSubjects,
    async provision(identityKey,label){
      const provisioned=await admin(cfg,'POST','/agent-identities',{identity_key:identityKey,display_name:label});
      const user=obj(provisioned.user),sub=user.id;
      if(typeof sub!=='string'||!MCP_PRINCIPAL_SUB.test(sub)||user.user_id!==sub||
        user.tenant_id!==cfg.tenantId||user.kind!=='agent'||user.status!=='active'||
        user.identity_key!==identityKey||provisioned.identity_key!==identityKey)return upstream();
      return sub;
    },
    async issueLogin(identityKey,sub){
      const epoch=await loginEnableEpoch(db,cfg.tenantId,sub);
      const result=await admin(cfg,'POST','/agent-identities/'+encodeURIComponent(identityKey)+'/login-links',{destination:'https://auth.maplayer.top/'});
      if(await loginEnableEpoch(db,cfg.tenantId,sub)!==epoch)throw new CompanyError('conflict','签发期间主体已变更，登录链接未交付');
      return {mcpUrl:MCP_AGENT_ENDPOINT,loginUrl:loginUrlOf(result,sub),expiresAt:result.expires_at};
    }};
}

export function mcpExecutorManage(db:Surreal,input:Record<string,unknown>,config:McpAgentAdminConfig|undefined,actor:PermissionActor){
  if(actor.kind!=='coordinator')throw new CompanyError('forbidden','仅获授权协调者可管理专属执行者');
  return manageAgentPermissions(db,input,actor,permissionPorts(configOf(config),db));
}

/** Atomically bind new identity; existing enrollment can only be reissued with exactly the original permission set. */
async function onboard(db: Surreal, cfg: McpAgentAdminConfig, input: Record<string, unknown>, actor: string): Promise<unknown> {
  const identityKey = requireId(input.identityKey, 'identityKey');
  const scope = input.defaultScope ?? input.scope;
  if(input.defaultScope!==undefined&&input.scope!==undefined&&input.defaultScope!==input.scope)throw new CompanyError('invalid','默认场景登记不一致');
  if (typeof scope !== 'string' || !isMcpScenarioScope(scope)) throw new CompanyError('invalid', '场景无效');
  const label = typeof input.label === 'string' ? input.label.trim() : identityKey;
  if (!label || label.length > 80 || /[\r\n]/.test(label)) throw new CompanyError('invalid', '标签无效');
  // Absence of identity is a reissue of the exact persisted enrollment only when this
  // tenant/identityKey already has a principal. A fresh account always defaults to executor.
  const before = (await mcpPrincipalsOf(db)).find(p=>p.cloudAgent?.identityKey===identityKey && p.cloudAgent.tenantId===cfg.tenantId);
  const old = before?.cloudAgent;
  const hasWake=Object.hasOwn(input,'wakeChannel');
  const inherited = input.identity===undefined && old;
  let allowedScopes:McpScenarioScope[];
  try{
    const selected=input.allowedScopes===undefined&&old?.scope===scope?cloudAgentScopes(old).allowedScopes:input.allowedScopes??[scope];
    allowedScopes=cloudAgentScopes({scope,defaultScope:scope,allowedScopes:selected}).allowedScopes.sort();
  }catch{throw new CompanyError('invalid','允许场景登记无效');}
  const dual = parseDualIdentityFields({
    ...input,
    identity: input.identity===undefined ? (before ? old?.identity : 'executor') : input.identity,
    ...(inherited && input.coordinatorSub===undefined ? {coordinatorSub:old.coordinatorSub} : {}),
    ...(inherited && input.lanes===undefined ? {lanes:old.lanes} : {}),
  });
  if(allowedScopes.length>1&&!dual.identity)throw new CompanyError('invalid','仅显式双身份可登记多个场景');
  const oldGrant = inherited && before ? await db.select<Record<string,unknown>>(coordinationRecord('grant',before.sub)) : undefined;
  const requested = parseCoordinationGrant({subject:'pending', enabled:true,
    projects:input.projects ?? oldGrant?.projects, tasks:[],
    roles:input.roles ?? oldGrant?.roles ?? (dual.identity ? ['engineering','qa'] : undefined),
    codeProjects:input.codeProjects ?? oldGrant?.codeProjects});
  const validateCoordinator = async (principals: McpPrincipal[]) => {
    if (!dual.coordinatorSub) return;
    const coordinator = principals.find(p=>p.sub===dual.coordinatorSub);
    const g = await db.select<Record<string,unknown>>(coordinationRecord('grant',dual.coordinatorSub));
    if (!coordinator?.enabled || coordinator.cloudAgent?.tenantId!==cfg.tenantId || coordinator.cloudAgent.identity!=='coordinator' ||
        !g || g.subject!==coordinator.sub || g.enabled!==true ||
        !requested.projects.every(p=>Array.isArray(g.projects) && g.projects.includes(p))) {
      throw new CompanyError('invalid','专属协调者无效或未覆盖全部执行项目');
    }
  };
  if (dual.coordinatorSub) await validateCoordinator(await mcpPrincipalsOf(db));
  if (requested.roles.some(r => !(ROLES as readonly string[]).includes(r)) || requested.roles.includes('owner') ||
      (allowedScopes.every(s=>s==='product.ops') && requested.codeProjects?.length)) throw new CompanyError('invalid', '岗位或代码权限越界');
  const ids = requested.projects.map(p => new RecordId('project', p));
  const [projects] = await db.query<[Array<{id: RecordId}>]>('SELECT id FROM project WHERE id IN $ids;', { ids });
  if (projects?.length !== ids.length) throw new CompanyError('invalid', '存在未登记项目');
  const providers = [dual.identity === 'coordinator' ? 'company-coordinator' : dual.identity === 'executor' ? 'cloud-agent' : scope === 'company.self_upgrade' ? 'company-coordinator' : 'cloud-agent'];
  const provisioned = await admin(cfg,'POST','/agent-identities',{identity_key:identityKey, display_name:label});
  const user = obj(provisioned.user);
  const sub = user.id;
  if (typeof sub !== 'string' || !MCP_PRINCIPAL_SUB.test(sub) || user.user_id !== sub || user.tenant_id !== cfg.tenantId ||
      user.kind !== 'agent' || user.status !== 'active' || user.identity_key !== identityKey || provisioned.identity_key !== identityKey) return upstream();
  const {raw,principals} = await mcpPrincipalSnapshot(db);
  await validateCoordinator(principals);
  const existing = principals.find(p => p.sub === sub);
  const grantId = coordinationRecord('grant',sub);
  const beforeGrant = await db.select<Record<string,unknown>>(grantId);
  const grant = {...requested, subject:sub};
  if (before && before.sub!==sub) throw new CompanyError('conflict','已有主体登记不一致；拒绝重新入职覆盖');
  if (existing) {
    const known = binding(existing,cfg);
    if (!existing.enabled || !known || known.identityKey !== identityKey || known.scope !== scope ||
        !same(cloudAgentScopes(known).allowedScopes,allowedScopes) || known.identity !== dual.identity || known.coordinatorSub !== dual.coordinatorSub || !same(known.lanes,dual.lanes) ||
        !beforeGrant || beforeGrant.enabled !== true || beforeGrant.subject !== sub || !same(existing.providers,providers) ||
        !same(beforeGrant.projects,grant.projects) || !same(beforeGrant.roles,grant.roles) || !same(beforeGrant.codeProjects,grant.codeProjects) ||
        !Array.isArray(beforeGrant.tasks) || beforeGrant.tasks.length !== 0) throw new CompanyError('conflict','已有主体、停用锁或授权不一致；拒绝重新入职覆盖');
    // Existing permission fields must still match exactly. Only the independent owner-controlled
    // wake setting may change on a reissue; use the same CAS + immutable redacted audit as update.
    const rawExisting=obj(raw.find(value=>obj(value).sub===sub));
    const legacyWake=hasRetiredExecutorWakeChannel(obj(rawExisting.cloudAgent).wakeChannel);
    if(hasWake && (legacyWake||canonicalJson(parseExecutorWakeChannel(known.wakeChannel))!==canonicalJson(dual.wakeChannel))){
      await manageAgentPermissions(db,{action:'update',sub,wakeChannel:input.wakeChannel,
        requestKey:input.requestKey??('onboard-wake:'+crypto.randomUUID())},{kind:'owner',sub:actor},permissionPorts(cfg,db));
    }
  } else {
    if (!dual.identity || before) throw new CompanyError('conflict','仅既有历史主体可重发旧身份');
    if (beforeGrant || principals.some(p => p.cloudAgent?.identityKey === identityKey && p.cloudAgent?.tenantId === cfg.tenantId))
      throw new CompanyError('conflict','主体已存在或授权登记不一致');
    const principal: McpPrincipal = {sub, providers, label, enabled:true, updated_at:new Date().toISOString(),
      cloudAgent:{identityKey,tenantId:cfg.tenantId,scope,...dual,...(input.allowedScopes!==undefined||input.defaultScope!==undefined?{defaultScope:scope,allowedScopes}:{})}};
    const eventKey=new Date().toISOString()+':'+crypto.randomUUID();
    const wakeAudit=hasWake?{kind:'agent_permission',eventKey,actorKind:'owner',actorSub:actor,
      targetSub:sub,identityKey,tenantId:cfg.tenantId,action:'onboard',outcome:'created',at:new Date().toISOString(),
      before:null,after:{identity:'executor',wakeChannel:executorWakeChannelView(dual.wakeChannel)}}:undefined;
    try {
      await db.query(`BEGIN;
        LET $current = SELECT * FROM ONLY $record;
        IF ($current.principals ?? []) != $before { THROW 'cloud agent registration conflict' };
        IF (SELECT * FROM ONLY $grant) != NONE { THROW 'cloud agent registration conflict' };
        UPSERT ONLY $record SET principals = $principals;
        CREATE ONLY $grant CONTENT $coordination;
        UPDATE ONLY $grant SET issuedBy = $issuer, issuedAt = time::now();
        ${hasWake?'CREATE ONLY $wake_event CONTENT $wake_audit;':''}
        COMMIT;`, {record:MCP_PRINCIPALS_RECORD,before:raw,principals:[...raw,principal],
        grant:grantId,coordination:grant,issuer:actor,...(hasWake?{wake_event:new RecordId('audit','agent_permission:'+eventKey),wake_audit:wakeAudit}:{})});
    } catch { throw new CompanyError('conflict','云 Agent 授权登记失败或并发变化；不签发登录链接'); }
  }
  // Recheck after registration; permission disabling is checked on every MCP request as well.
  const current = (await mcpPrincipalsOf(db)).find(p=>p.sub===sub);
  if (!current?.enabled || binding(current,cfg)?.identityKey !== identityKey || await subjectBlocked(db,sub)) throw new CompanyError('forbidden','主体已停用或全会话撤销尚待确认');
  if (dual.coordinatorSub) await validateCoordinator(await mcpPrincipalsOf(db));
  const link = await permissionPorts(cfg,db).issueLogin(identityKey,sub);
  return {...link,
    permissions:{sub,identityKey,label:current.label,scope,...dual,...(dual.identity==='executor'?{wakeChannel:executorWakeChannelView(current.cloudAgent?.wakeChannel)}:{}),...(current.cloudAgent?.allowedScopes?{defaultScope:scope,allowedScopes}:{}),projects:grant.projects,roles:grant.roles,codeProjects:grant.codeProjects ?? []}};
}

function sessionView(raw: unknown, cfg: McpAgentAdminConfig, allowed: Set<string>) {
  const s = obj(raw);
  if (typeof s.session_id !== 'string' || !KEY.test(s.session_id) || typeof s.user_id !== 'string' || !allowed.has(s.user_id) ||
      s.tenant_id !== cfg.tenantId || (s.status !== 'active' && s.status !== 'revoked') ||
      typeof s.created_at !== 'string' || !Number.isFinite(Date.parse(s.created_at)) ||
      typeof s.expires_at !== 'string' || !Number.isFinite(Date.parse(s.expires_at))) return undefined;
  return {sessionId:s.session_id,sub:s.user_id,status:s.status,createdAt:s.created_at,expiresAt:s.expires_at};
}

export async function mcpAgentOwnerCommand(db: Surreal, command: string, input: Record<string, unknown>, config: McpAgentAdminConfig | undefined, actor: string, reportStore?: import('./r2-report-store.ts').ReportStore, trustedTenant=config?.tenantId): Promise<unknown> {
  const {command:_command,idempotencyKey:_idempotencyKey,...agentInput}=input;
  if(command.startsWith('mcp.session_roster.')){
    if(!trustedTenant)throw new CompanyError('not_configured','老板端未配置公司租户');
    return ownerSessionRoster(db,command,agentInput,{kind:'owner',sub:actor,tenantId:trustedTenant},ownerCloudRoster);
  }
  if (command === 'mcp.playbook.get' || command === 'mcp.playbook.set' || command.startsWith('mcp.coordination.seat.')) {
    // Tenant is the configured company, never an operator-supplied field.
    const tenantId=trustedTenant;
    if(!tenantId)throw new CompanyError('not_configured','老板端未配置公司租户');
    if(command==='mcp.playbook.get'||command==='mcp.playbook.set')return ownerPlaybook(db,command,agentInput,{kind:'owner',sub:actor,tenantId});
    const action=command.slice('mcp.coordination.seat.'.length);
    if(!['list','close','rebind'].includes(action))throw new CompanyError('invalid','未知席位命令');
    return ownerDualSeat(db,{actor,tenantId},{...agentInput,action});
  }
  if (command === 'mcp.agent.audit') return agentPermissionAudit(db,agentInput);
  if(['mcp.coordination.open','mcp.coordination.audit','mcp.coordination.list'].includes(command)&&!trustedTenant)throw new CompanyError('not_configured','老板端未配置公司租户');
  if(command==='mcp.coordination.cancel'){
    if(!trustedTenant)throw new CompanyError('not_configured','老板端未配置公司租户');
    return ownerCancel(db,agentInput,{kind:'owner',sub:actor,tenantId:trustedTenant});
  }
  if (command === 'mcp.coordination.list') return ownerCoordinationList(db,input,trustedTenant);
  if(command.startsWith('mcp.daily_report.')){
    if(!trustedTenant)throw new CompanyError('not_configured','老板端未配置公司租户');
    if(command==='mcp.daily_report.config.get'||command==='mcp.daily_report.config.set')return ownerDailyReporterConfig(db,command,agentInput,trustedTenant,actor);
    if(command==='mcp.daily_report.request'){
      if(Object.keys(agentInput).some(k=>!['requestKey','note'].includes(k))||typeof agentInput.requestKey!=='string'||!MCP_PRINCIPAL_SUB.test(agentInput.requestKey)||
         (agentInput.note!==undefined && (typeof agentInput.note!=='string'||agentInput.note.length>200)))throw new CompanyError('invalid','需要 requestKey，可选简短 note；不得指定其他主体、日期或租户');
      return requestTenantDailyReport(db,trustedTenant,agentInput.note as string|undefined,agentInput.requestKey);
    }
    if(command==='mcp.daily_report.list'&&agentInput.action==='requests'){
      if(Object.keys(agentInput).some(k=>k!=='action'&&k!=='limit')||(agentInput.limit!==undefined&&
        (!Number.isSafeInteger(agentInput.limit)||Number(agentInput.limit)<1||Number(agentInput.limit)>50)))throw new CompanyError('invalid','仅能读取当前租户待报');
      const requests=await listTenantDailyRequests(db,trustedTenant);
      return {...requests,items:requests.items.slice(0,Number(agentInput.limit??50))};
    }
    if(command==='mcp.daily_report.list')return ownerDailyReport(db,agentInput,trustedTenant);
  }
  if (command === 'mcp.coordination.audit') return ownerAudit(db,input,reportStore,trustedTenant);
  if (command === 'mcp.coordination.open') {
    if (input.coordinator === undefined) return ownerOpen(db,input,actor,trustedTenant);
    if (input.coordinatorSub !== undefined || !input.coordinator || typeof input.coordinator !== 'object' || Array.isArray(input.coordinator))
      throw new CompanyError('invalid','必须指定现有协调者或新建协调者，二者不可同时指定');
    const requested=obj(input.coordinator);
    if ((requested.identity!==undefined && requested.identity!=='coordinator') || input.taskId!==undefined ||
        typeof input.project!=='string' || !Array.isArray(requested.projects) || !requested.projects.includes(input.project) ||
        typeof input.title!=='string' || !input.title.trim() || typeof input.message!=='string' || !input.message.trim() ||
        typeof input.requestKey!=='string' || !KEY.test(input.requestKey)) {
      throw new CompanyError('invalid','新建协调者时须明确其授权项目、任务标题、指令及请求键');
    }
    const enrolled = obj(await onboard(db,configOf(config),{...requested,identity:'coordinator'},actor));
    const task=await ownerOpen(db,{...input,coordinatorSub:obj(enrolled.permissions).sub},actor,trustedTenant);
    return {...enrolled,task};
  }
  const cfg = configOf(config);
  if(command==='mcp.agent.set_enabled')return ownerSetAgentEnabled(db,agentInput,{kind:'owner',tenant:cfg.tenantId,sub:actor,ownerSubjects:cfg.ownerSubjects},async(sub,identityKey,permit)=>{
    await releaseDualLeases(db,{kind:'sub',id:sub,sub});await permit();
    const result=await admin(cfg,'POST','/agent-identities/'+encodeURIComponent(identityKey)+'/sessions/revoke-all');
    if(result.revoked!==true||result.user_id!==sub)return upstream();
  });
  if (command === 'mcp.agent.onboard') return onboard(db,cfg,input,actor);
  if (command === 'mcp.agent.update') return manageAgentPermissions(db,agentInput,{kind:'owner',sub:actor},permissionPorts(cfg,db));
  const known = (await mcpPrincipalsOf(db)).filter(p=>binding(p,cfg));
  const allowed = new Set(known.map(p=>p.sub));
  if (command === 'mcp.session.list') {
    const sub = input.sub === undefined ? undefined : requireId(input.sub,'sub');
    if (sub && !allowed.has(sub)) throw new CompanyError('not_found','未登记云 Agent');
    const data = await admin(cfg,'GET','/sessions'+(sub ? '?user_id='+encodeURIComponent(sub) : ''));
    if (!Array.isArray(data.sessions)) return upstream();
    const views=data.sessions.map(s=>sessionView(s,cfg,allowed)).filter((s):s is NonNullable<typeof s>=>s?.status==='active' && (!sub || s.sub===sub));
    // An IdP session can still be active while a local revocation is pending; distinguish that honestly.
    const sessions=await Promise.all(views.slice(0,200).map(async s=>({...s,localAccessBlocked:!await mcpAgentSessionAllowed(db,s.sub,s.sessionId)})));
    return {sessions,limit:200};
  }
  if (command === 'mcp.session.revoke') {
    if ((input.sub === undefined) === (input.sessionId === undefined)) throw new CompanyError('invalid','必须且只能指定 sub 或 sessionId');
    let expected:string, field:string, target:FenceTarget, path:string;
    if (input.sub !== undefined) {
      expected = requireId(input.sub,'sub'); field = 'user_id';
      const agent = known.find(p=>p.sub===expected);
      if (!agent?.cloudAgent) throw new CompanyError('not_found','未登记云 Agent');
      target={kind:'sub',id:expected,sub:expected};
      path='/agent-identities/'+encodeURIComponent(agent.cloudAgent.identityKey)+'/sessions/revoke-all';
    } else {
      expected=requireId(input.sessionId,'sessionId'); field='session_id';
      const detailPath='/sessions/'+encodeURIComponent(expected);
      const data=await admin(cfg,'GET',detailPath);
      const session=sessionView(data.session,cfg,allowed);
      if (!session || session.sessionId!==expected) throw new CompanyError('not_found','未登记云 Agent 会话');
      target={kind:'session',id:expected,sub:session.sub};
      path=detailPath+'/revoke';
    }
    const attempt=await putFence(db,target);
    if (known.find(p=>p.sub===target.sub)?.cloudAgent?.identity) await releaseDualLeases(db,target);
    // Leave the exact durable target blocked on timeout, error, malformed response or uncertain commit.
    const result=await admin(cfg,'POST',path);
    if (result.revoked!==true || result[field]!==expected) return upstream();
    await confirmFence(db,target,attempt);
    return {revoked:true,[field==='user_id'?'sub':'sessionId']:expected,
      ...Object.fromEntries(['sessions_revoked','refresh_tokens_revoked','access_tokens_revoked','login_grants_invalidated'].filter(k=>typeof result[k]==='number' && Number.isSafeInteger(result[k]) && Number(result[k])>=0).map(k=>[k,result[k]]))};
  }
  throw new CompanyError('not_found','未知云 Agent 管理命令');
}

/** Do not let the one-time browser credential enter generic command auditing. */
export function mcpAgentAuditSafe(result: unknown): unknown {
  const r=obj(result); return {mcpUrl:r.mcpUrl,expiresAt:r.expiresAt,permissions:r.permissions};
}

/** New-scene access is checked with the same-tenant confidential gateway, no positive cache.
 * Session identity is accepted only from the verified access-issuance ledger at the IdP.
 * A missing/unusable session identifier is not sufficient for an enrolled Agent.
 */
export async function mcpIntrospection(issuer: string, gateway: {clientId:string;clientSecret:string} | undefined, credential: string, doFetch: typeof fetch = fetch): Promise<{active:boolean;sessionId?:string}> {
  if (!gateway) return {active:false};
  try {
    const body = new URLSearchParams({token:credential});
    const response=await doFetch(issuer.replace(/\/+$/,'')+'/introspect',{method:'POST',redirect:'error',cache:'no-store',
      headers:{authorization:'Basic '+btoa(encodeURIComponent(gateway.clientId)+':'+encodeURIComponent(gateway.clientSecret)),
        'content-type':'application/x-www-form-urlencoded'},body,signal:AbortSignal.timeout(8000)});
    if (!response.ok) return {active:false};
    const value=obj(await response.json());
    if (value.active!==true) return {active:false};
    return {active:true,...(typeof value.session_id==='string' && KEY.test(value.session_id)?{sessionId:value.session_id}:{})};
  } catch { return {active:false}; }
}
export async function mcpAccessActive(issuer: string, gateway: {clientId:string;clientSecret:string} | undefined, credential: string, doFetch: typeof fetch = fetch): Promise<boolean> {
  return (await mcpIntrospection(issuer,gateway,credential,doFetch)).active;
}
