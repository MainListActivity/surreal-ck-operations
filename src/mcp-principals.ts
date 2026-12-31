/**
 * 公司 MCP 主体登记：哪些授权主体（token sub）可以用公司 MCP 工具、各自允许的员工 provider。
 * 存在 company_meta:mcp_principals 一条记录里；默认拒绝——没登记或 enabled=false 的主体调任何工具都是 forbidden。
 * 老板用 mcp.principal.list / mcp.principal.set 管理（见 src/owner-api.ts）；MCP 网关每次请求重读，停用立即生效。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { coordinationRecord, type CoordinationGrant } from './coordination.ts';
import { cloudAgentScopes, isMcpScenarioScope, type McpScenarioScope } from './mcp-scopes.ts';

import { parseExecutorWakeChannel, parseExecutorWakeChannelInput, executorWakeChannelView, type ExecutorWakeChannel } from './executor-wake-channel.ts';

export type DualIdentity = 'coordinator' | 'executor';
export interface DualIdentityFields {
  identity?: DualIdentity;
  coordinatorSub?: string;
  lanes?: string[];
  /** Full owner-authored wake config, not safe to return directly. */
  wakeChannel?: ExecutorWakeChannel;
}
export interface CloudAgentEnrollment extends DualIdentityFields {
  identityKey: string;
  tenantId: string;
  /** Kept equal to the canonical owner-selected default for legacy records. */
  scope: McpScenarioScope;
  defaultScope?: McpScenarioScope;
  allowedScopes?: McpScenarioScope[];
}

export function parseDualIdentityFields(input: Record<string, unknown>, fromStorage=false): DualIdentityFields {
  const {identity,coordinatorSub,lanes} = input;
  const supplied=Object.prototype.hasOwnProperty.call(input,'wakeChannel');
  if(supplied&&identity!=='executor')throw new CompanyError('invalid','仅执行者可配置唤醒渠道');
  if (identity === undefined) {
    if (coordinatorSub !== undefined || lanes !== undefined) throw new CompanyError('invalid','专属协调者及泳道仅适用于执行者');
    return {};
  }
  if (identity !== 'coordinator' && identity !== 'executor') throw new CompanyError('invalid','仅支持 coordinator / executor 身份');
  if (identity !== 'executor' && (coordinatorSub !== undefined || lanes !== undefined))
    throw new CompanyError('invalid','仅执行者可设置专属协调者及泳道');
  if (coordinatorSub !== undefined && (typeof coordinatorSub !== 'string' || !MCP_PRINCIPAL_SUB.test(coordinatorSub)))
    throw new CompanyError('invalid','coordinatorSub 无效');
  if (lanes !== undefined && (!Array.isArray(lanes) || lanes.length > 100 || lanes.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(x))))
    throw new CompanyError('invalid','lanes 无效');
  return {identity,...(supplied?{wakeChannel:(fromStorage?parseExecutorWakeChannel:parseExecutorWakeChannelInput)(input.wakeChannel)}:{}),...(typeof coordinatorSub==='string'?{coordinatorSub}:{}),...(Array.isArray(lanes)?{lanes:[...new Set(lanes as string[])].sort()}: {})};
}
export interface McpPrincipal {
  sub: string;
  providers: string[];
  label: string;
  enabled: boolean;
  updated_at?: string;
  cloudAgent?: CloudAgentEnrollment;
}

/** Safe owner / management display; never expose a webhook URL or secret alias from the directory. */
export function displayMcpPrincipal(principal:McpPrincipal) {
  if(principal.cloudAgent?.identity!=='executor')return principal;
  const a=principal.cloudAgent;
  return {...principal,cloudAgent:{...a,wakeChannel:executorWakeChannelView(a.wakeChannel)}};
}

export const MCP_PRINCIPALS_RECORD = new RecordId('company_meta', 'mcp_principals');
export const MCP_PRINCIPAL_SUB = /^[A-Za-z0-9_.:-]{1,128}$/;
export const MCP_PRINCIPAL_PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;

export const parseMcpPrincipalRow = (value: unknown): McpPrincipal | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.sub !== 'string' || !Array.isArray(item.providers)) return undefined;
  const agent = item.cloudAgent as Record<string,unknown> | undefined;
  // Malformed enrollment metadata must not silently make an enrolled agent a legacy principal.
  let cloudAgent:CloudAgentEnrollment|undefined;
  if (agent && typeof agent.identityKey === 'string' && typeof agent.tenantId === 'string' &&
      typeof agent.scope === 'string' && isMcpScenarioScope(agent.scope)) {
    try {
      const scopes = cloudAgentScopes({scope:agent.scope,defaultScope:agent.defaultScope,allowedScopes:agent.allowedScopes});
      const dual = parseDualIdentityFields(agent,true);
      if (scopes.allowedScopes.length > 1 && !dual.identity) throw new Error('invalid multi-scene identity');
      cloudAgent = {identityKey:agent.identityKey,tenantId:agent.tenantId,scope:scopes.scope,...dual,
        ...(agent.defaultScope !== undefined ? {defaultScope:scopes.defaultScope,allowedScopes:scopes.allowedScopes} : {})};
    }
    catch { /* malformed identity metadata disables principal, never falls back to legacy */ }
  }
  return {
    sub: item.sub,
    providers: item.providers.filter((provider): provider is string => typeof provider === 'string'),
    label: typeof item.label === 'string' ? item.label : '',
    enabled: item.enabled === true && (item.cloudAgent === undefined || cloudAgent !== undefined),
    ...(cloudAgent ? {cloudAgent} : {}),
    ...(typeof item.updated_at === 'string' ? { updated_at: item.updated_at } : {}),
  };
};

/** 当前登记的全部主体；记录缺失或形状不符都视为空清单（= 全部拒绝）。 */
/** Writers compare the exact stored array, not its read-normalized projection.
 * Otherwise a single retired wake record blocks every unrelated registration. */
export async function mcpPrincipalSnapshot(db:Surreal):Promise<{raw:unknown[];principals:McpPrincipal[]}>{
  const [rows]=await db.query<[Array<{principals?:unknown}>]>('SELECT principals FROM $record;',{record:MCP_PRINCIPALS_RECORD});
  const value=rows?.[0]?.principals;
  const raw=Array.isArray(value)?value:[];
  return {raw,principals:raw.map(parseMcpPrincipalRow).filter((item):item is McpPrincipal=>item!==undefined)};
}
export async function mcpPrincipalsOf(db: Surreal): Promise<McpPrincipal[]> {
  return (await mcpPrincipalSnapshot(db)).principals;
}

/** 校验一条登记输入；不合格抛 CompanyError('invalid')。 */
export function parseMcpPrincipal(input: Record<string, unknown>): McpPrincipal {
  const sub = typeof input.sub === 'string' ? input.sub : '';
  if (!MCP_PRINCIPAL_SUB.test(sub)) throw new CompanyError('invalid', 'sub invalid');
  const providers = Array.isArray(input.providers) ? input.providers : undefined;
  if (!providers || providers.length < 1 || providers.length > 8
    || providers.some((provider) => typeof provider !== 'string' || !MCP_PRINCIPAL_PROVIDER.test(provider))) {
    throw new CompanyError('invalid', 'providers invalid');
  }
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length > 80) throw new CompanyError('invalid', 'label invalid');
  return {
    sub,
    providers: [...new Set(providers as string[])],
    label,
    enabled: input.enabled === true,
  };
}

/** upsert 一条主体登记（按 sub），返回更新后的完整清单。 */
export async function mcpPrincipalUpsert(db: Surreal, principal: McpPrincipal, coordination?: CoordinationGrant, issuer = 'owner'): Promise<McpPrincipal[]> {
  if (coordination && (coordination.subject !== principal.sub || principal.providers.length !== 1 || principal.providers[0] !== 'company-coordinator')) {
    throw new CompanyError('invalid', '协调身份必须为专用 company-coordinator 主体');
  }
  const {raw,principals}=await mcpPrincipalSnapshot(db);
  const rest=raw.filter(item=>!(item!==null&&typeof item==='object'&&(item as Record<string,unknown>).sub===principal.sub));
  const existing = principals.find(p=>p.sub===principal.sub);
  const cloudAgent = existing?.cloudAgent;
  if (cloudAgent?.identity && principal.enabled === true) {
    throw new CompanyError('conflict','双身份主体不得通过旧主体接口重新授权，请使用云 Agent 入职链路');
  }
  const next = [...rest, { ...principal, ...(cloudAgent ? {cloudAgent} : {}), updated_at: new Date().toISOString() }];
  try {
    await db.query(`BEGIN;
      LET $current = SELECT * FROM ONLY $record;
      IF ($current.principals ?? []) != $before { THROW 'principal registration conflict' };
      UPSERT ONLY $record SET principals = $principals;
      IF $coordination != NONE {
        UPSERT ONLY $grant CONTENT $coordination;
        UPDATE ONLY $grant SET enabled = $enabled, issuedBy = $issuer, issuedAt = time::now();
      } ELSE {
        UPDATE ONLY $grant SET enabled = false;
      };
      COMMIT;`, { record: MCP_PRINCIPALS_RECORD, principals: next, before: raw,
      grant: coordinationRecord('grant', principal.sub), coordination,
      enabled: principal.enabled && coordination?.enabled === true, issuer });
  } catch (error) {
    if (/principal registration conflict|transaction conflict/i.test((error as Error).message)) {
      throw new CompanyError('conflict', '主体登记已更新，请重试');
    }
    throw error;
  }
  return next.map(parseMcpPrincipalRow).filter((item):item is McpPrincipal=>item!==undefined);
}
