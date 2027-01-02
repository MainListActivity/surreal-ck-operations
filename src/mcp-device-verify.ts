/**
 * MCP device_verify（v0.13.157）。
 *
 * 唯一新增的模型 MCP 工具：在经老板批准的确切隔离测试设备上，对服务端选定的固定发布源
 * 执行固定的下载/安装/启动/synthetic-登录验证/清理动作，并只用服务端批准的独立合成账号。
 *
 * 边界（与既有 verify_auth_ticket / cloud_diagnose 同构，且更严）：
 * - 动作枚举固定；调用方只能选动作与环境，不能给 URL/路径/主机/命令/shell/包名/身份；
 * - 发布源、版本、可校验摘要与隔离设备全部来自 company_meta:device_verify_config（老板专属命令写入）；
 * - 每次调用重新核验主体启用、grant 有效、项目与岗位授权；员工任务租约不是豁免条件；
 * - 缺执行端 / 缺安全测试配置 / 缺合成账号映射一律 fail-closed（not_configured），
 *   仿真或占位结果不会被当作实际通过；
 * - 真实 GUI 证据只回执给合法调用方，审计经 deviceVerifyAuditSafe 剥除秘密与截图正文。
 *
 * 本模块不 import node:fs / child_process / origin，保持 Worker 依赖图干净。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { SYNTHETIC_ALIAS_PREFIX } from './mcp-verify-auth-ticket.ts';

export const DEVICE_VERIFY_CONFIG_RECORD = new RecordId('company_meta', 'device_verify_config');

const PROJECT_ID = /^[a-z][a-z0-9_-]{0,40}$/;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/;
/** 固定发布源只允许 https，且必须是不可变的发布产物地址（不含查询/片段）。 */
const RELEASE_URL = /^https:\/\/[A-Za-z0-9._-]+(?::\d{1,5})?(?:\/[^\s?#]*)?$/;
const DIGEST = /^[a-f0-9]{64}$/;

/** 固定动作白名单；调用方不能自造步骤。 */
export const DEVICE_VERIFY_ACTIONS = {
  download_install: 'download_install',
  launch: 'launch',
  verify_login: 'verify_login',
  cleanup: 'cleanup',
} as const;

export type DeviceVerifyAction = keyof typeof DEVICE_VERIFY_ACTIONS;
export const DEVICE_VERIFY_ACTION_NAMES = [
  'download_install', 'launch', 'verify_login', 'cleanup',
] as const satisfies readonly DeviceVerifyAction[];

/** 允许发起设备验证的最小场景与岗位矩阵（显式、可审计，不自动扩大）。 */
export const DEVICE_VERIFY_ROLES = ['qa'] as const;

export interface DeviceVerifyRelease {
  version: string;
  artifactUrl: string;
  sha256: string;
}

export interface DeviceVerifyDevice {
  /** 隔离测试设备标识（不含主机名/IP/路径）。 */
  deviceId: string;
  /** 必须为专用隔离环境；共享或生产环境一律拒绝。 */
  isolation: 'dedicated_test';
  /** 可选的合成账号别名（须 MCP_SYNTH_ 前缀）。 */
  syntheticAlias?: string;
}

export interface DeviceVerifyProjectConfig {
  release: DeviceVerifyRelease;
  device: DeviceVerifyDevice;
  env?: string;
}

export interface DeviceVerifyConfig {
  projects: Record<string, DeviceVerifyProjectConfig>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface DeviceVerifyContext {
  subject: string;
  authRevision?:number;
  enabled: boolean;
  projects: readonly string[];
  roles: readonly string[];
  db: Surreal;
}

export interface DeviceVerifyEvidence {
  /** 执行端实测到的客户端版本（与服务端发布源一致才算通过）。 */
  observedVersion?: string;
  /** 实测制品摘要（与服务端发布源一致才算通过）。 */
  observedSha256?: string;
  /** 脱敏后的界面证据描述：只含结论性文字，不含像素、截图文件或秘密。 */
  uiNote?: string;
  /** 本轮创建的合成测试物料/安装清理结果（计数与状态，不含内容）。 */
  cleaned?: boolean;
}

export interface DeviceVerifyResult {
  project: string;
  env: string;
  action: DeviceVerifyAction;
  status: 'verified' | 'pending' | 'unknown';
  device: { deviceId: string; isolation: 'dedicated_test' };
  release: { version: string; sha256: string };
  evidence: DeviceVerifyEvidence;
  limitations: string;
  renewal: string;
}

/**
 * 实际执行设备验证的注入端口。
 * 只有具备受控设备代理的执行端才能注入；缺省 → not_configured。
 * 实现必须真实下载/安装/启动/登录并回传可核对的版本与摘要；不得伪造或仿真。
 */
export interface DeviceVerifyRunner {
  run(input: {
    project: string;
    env?: string;
    action: DeviceVerifyAction;
    release: DeviceVerifyRelease;
    device: DeviceVerifyDevice;
    subject: string;
  authRevision?:number;
    roles: readonly string[];
  }): Promise<{
    env: string;
    status: 'verified' | 'pending' | 'unknown';
    evidence: DeviceVerifyEvidence;
  }>;
}

function fail(
  code: 'invalid' | 'not_configured' | 'forbidden' | 'unknown',
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new CompanyError(code === 'unknown' ? 'upstream_error' : code, message, code === 'unknown', details);
}

function projectIdOf(value: unknown, field = 'project'): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('invalid', `${field} 必须是稳定项目 ID`);
  return value;
}

function actionOf(value: unknown): DeviceVerifyAction {
  if (typeof value !== 'string' || !(value in DEVICE_VERIFY_ACTIONS)) {
    fail('invalid', `action 必须是 ${DEVICE_VERIFY_ACTION_NAMES.join(' | ')}`);
  }
  return value as DeviceVerifyAction;
}

/** 收紧本次调用的入参：只接受动作与环境；其余字段一律拒绝（防止越权指定目标/命令/身份）。 */
export function deviceVerifyArgsOf(raw: Record<string, unknown>): { action: DeviceVerifyAction; env?: string } {
  const banned = [
    'host', 'ip', 'address', 'command', 'shell', 'script', 'path', 'file', 'cwd', 'argv', 'bin',
    'url', 'baseUrl', 'artifactUrl', 'releaseUrl', 'package', 'packageName', 'bundle', 'app',
    'deviceId', 'device', 'serial', 'udid', 'alias', 'email', 'username', 'user', 'userId', 'accountId',
    'token', 'secret', 'password', 'authorization', 'cookie', 'repo', 'repository', 'organization',
    'version', 'sha256', 'digest', 'evidence', 'screenshot', 'remote', 'desktop',
  ];
  for (const key of banned) {
    if (raw[key] !== undefined) fail('invalid', `禁止参数 ${key}`);
  }
  const action = actionOf(raw.action);
  const env = raw.env === undefined ? undefined : projectIdOf(raw.env, 'env');
  return { action, ...(env ? { env } : {}) };
}

function releaseOf(value: unknown): DeviceVerifyRelease | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.version !== 'string' || !VERSION.test(row.version)) return undefined;
  if (typeof row.artifactUrl !== 'string' || !RELEASE_URL.test(row.artifactUrl.trim())) return undefined;
  if (row.artifactUrl.includes('?') || row.artifactUrl.includes('#')) return undefined;
  if (typeof row.sha256 !== 'string' || !DIGEST.test(row.sha256.toLowerCase())) return undefined;
  return { version: row.version.trim(), artifactUrl: row.artifactUrl.trim(), sha256: row.sha256.toLowerCase() };
}

function deviceOf(value: unknown): DeviceVerifyDevice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.deviceId !== 'string' || !DEVICE_ID.test(row.deviceId.trim())) return undefined;
  if (row.isolation !== 'dedicated_test') return undefined;
  const device: DeviceVerifyDevice = { deviceId: row.deviceId.trim(), isolation: 'dedicated_test' };
  if (row.syntheticAlias !== undefined) {
    if (typeof row.syntheticAlias !== 'string'
      || !row.syntheticAlias.trim().toUpperCase().startsWith(SYNTHETIC_ALIAS_PREFIX)) return undefined;
    device.syntheticAlias = row.syntheticAlias.trim().toUpperCase();
  }
  return device;
}

/** 读取项目→设备验证配置；脏项跳过，不扩大。 */
export async function deviceVerifyConfigOf(db: Surreal): Promise<DeviceVerifyConfig> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $record;', {
    record: DEVICE_VERIFY_CONFIG_RECORD,
  });
  const row = rows?.[0];
  if (!row || typeof row.projects !== 'object' || row.projects === null || Array.isArray(row.projects)) {
    return { projects: {} };
  }
  const projects: Record<string, DeviceVerifyProjectConfig> = {};
  for (const [project, raw] of Object.entries(row.projects as Record<string, unknown>)) {
    if (!PROJECT_ID.test(project)) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const release = releaseOf(item.release);
    const device = deviceOf(item.device);
    if (!release || !device) continue;
    const env = item.env === undefined ? undefined
      : (typeof item.env === 'string' && PROJECT_ID.test(item.env) ? item.env : undefined);
    if (item.env !== undefined && env === undefined) continue;
    projects[project] = { release, device, ...(env ? { env } : {}) };
  }
  return {
    projects,
    ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
    ...(typeof row.updatedBy === 'string' ? { updatedBy: row.updatedBy } : {}),
  };
}

/**
 * 老板写入某项目的设备验证配置（覆盖该项目条目）。
 * 只存非秘密字段：发布源地址/版本/摘要、隔离设备标识与合成账号别名；不接受凭据正文。
 */
export async function deviceVerifyConfigSet(
  db: Surreal,
  raw: Record<string, unknown>,
  actor: string,
  now = Date.now(),
): Promise<DeviceVerifyConfig> {
  const project = projectIdOf(raw.project);
  for (const banned of ['password', 'token', 'secret', 'email', 'username', 'accountId', 'userId', 'privateKey']) {
    if (raw[banned] !== undefined) fail('invalid', `不得通过 ${banned} 提交凭据或真实身份`);
  }
  if (raw.clear === true || raw.release === undefined || raw.device === undefined) {
    const current = await deviceVerifyConfigOf(db);
    const projects = { ...current.projects };
    delete projects[project];
    const next: DeviceVerifyConfig = {
      projects,
      updatedAt: new Date(now).toISOString(),
      updatedBy: actor,
    };
    await db.query(
      'UPSERT $record CONTENT { projects: $projects, updatedAt: $updatedAt, updatedBy: $updatedBy };',
      { record: DEVICE_VERIFY_CONFIG_RECORD, ...next },
    );
    return next;
  }
  const releaseRow = raw.release;
  if (!releaseRow || typeof releaseRow !== 'object' || Array.isArray(releaseRow)) {
    fail('invalid', 'release 必须是对象');
  }
  const release = releaseOf(releaseRow);
  if (!release) fail('invalid', 'release 必须含合法 version / https artifactUrl / 64 位 sha256');
  const device = deviceOf(raw.device);
  if (!device) fail('invalid', 'device 必须是 dedicated_test 隔离设备');
  const env = raw.env === undefined ? undefined : projectIdOf(raw.env, 'env');
  const current = await deviceVerifyConfigOf(db);
  const projects = {
    ...current.projects,
    [project]: { release, device, ...(env ? { env } : {}) },
  };
  const next: DeviceVerifyConfig = {
    projects,
    updatedAt: new Date(now).toISOString(),
    updatedBy: actor,
  };
  await db.query(
    'UPSERT $record CONTENT { projects: $projects, updatedAt: $updatedAt, updatedBy: $updatedBy };',
    { record: DEVICE_VERIFY_CONFIG_RECORD, ...next },
  );
  return next;
}

/** 证据脱敏：界面证据只保留有界纯文本，绝不外带截图或秘密。 */
export function deviceVerifyEvidenceSafe(value: unknown): DeviceVerifyEvidence {
  const empty: DeviceVerifyEvidence = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return empty;
  const row = value as Record<string, unknown>;
  const text = (input: unknown): string | undefined =>
    typeof input === 'string' && input.trim() ? input.trim().slice(0, 400) : undefined;
  const out: DeviceVerifyEvidence = {};
  const version = text(row.observedVersion);
  const sha = typeof row.observedSha256 === 'string' ? row.observedSha256.toLowerCase() : '';
  if (version && VERSION.test(version)) out.observedVersion = version;
  if (DIGEST.test(sha)) out.observedSha256 = sha;
  const note = text(row.uiNote);
  if (note) out.uiNote = note;
  if (row.cleaned === true) out.cleaned = true;
  return out;
}

const DEFAULT_LIMITATIONS =
  '设备验证只在老板批准的专用隔离设备上进行，只用服务端批准的独立合成账号；禁止真实客户/老板/员工账户、伪造浏览器/GUI/登录、任意远程桌面权限或上传秘密。';
const DEFAULT_RENEWAL =
  '证据仅本次授权有效；发布源、版本与摘要以服务端配置为准，实测不一致即视为未通过；不得延长或复用本轮证据。';

/**
 * 在主体授权与项目安全测试配置下执行一个固定设备动作。
 * 每次调用重新核验 grant 与配置；执行端缺失或证据不足一律 fail-closed / pending。
 */
export async function runDeviceVerify(
  raw: Record<string, unknown>,
  ctx: DeviceVerifyContext,
  deps: { runner?: DeviceVerifyRunner },
): Promise<DeviceVerifyResult> {
  if (!ctx.enabled) fail('forbidden', '主体已停用');
  if (!ctx.roles.length) fail('forbidden', '主体缺少岗位授权');
  // 最小岗位矩阵：设备验证只对 QA 开放；其它岗位即使有项目授权也拒绝。
  if (!(DEVICE_VERIFY_ROLES as readonly string[]).some((role) => ctx.roles.includes(role))) {
    fail('forbidden', `设备验证仅限 ${DEVICE_VERIFY_ROLES.join('/')} 岗位`);
  }

  const project = projectIdOf(raw.project);
  if (!ctx.projects.includes(project)) fail('forbidden', '项目不在当前主体授权范围内');

  const { action, env } = deviceVerifyArgsOf(raw);

  const config = await deviceVerifyConfigOf(ctx.db);
  const mapping = config.projects[project];
  if (!mapping) {
    fail('not_configured', '项目未配置隔离设备验证（company_meta:device_verify_config）', {
      need: ['mcp.device_verify.set', 'release.artifactUrl/sha256', 'device.isolation=dedicated_test'],
      project,
    });
  }
  if (mapping.env && env && mapping.env !== env) fail('forbidden', '请求环境与项目设备验证配置不一致');

  if (!deps.runner) {
    fail('not_configured', '当前入口未接入受控设备执行端（无设备代理）', {
      need: ['device_agent', 'OpsBroker.deviceVerify'],
      project,
      action,
    });
  }

  let issued: { env: string; status: 'verified' | 'pending' | 'unknown'; evidence: DeviceVerifyEvidence };
  try {
    issued = await deps.runner.run({
      project,
      env: env ?? mapping.env,
      action,
      release: mapping.release,
      device: mapping.device,
      subject: ctx.subject, ...(ctx.authRevision?{authRevision:ctx.authRevision}:{}),
      roles: ctx.roles,
    });
  } catch (error) {
    if (error instanceof CompanyError) {
      if (error.code === 'not_configured' || error.code === 'forbidden' || error.code === 'invalid') throw error;
      fail('unknown', String(error.message || '设备验证上游不可用').slice(0, 200), { action, project });
    }
    fail('unknown', '设备验证上游不可用或返回异常', { action, project });
  }

  // 实测必须与服务端固定发布源一致，否则不得判为 verified（防伪造/装错版本）。
  const evidence = deviceVerifyEvidenceSafe(issued.evidence);
  let status = issued.status;
  if (status === 'verified') {
    if (evidence.observedVersion !== mapping.release.version || evidence.observedSha256 !== mapping.release.sha256) {
      status = 'pending';
    }
  }

  return {
    project,
    env: issued.env || env || mapping.env || 'production',
    action,
    status,
    device: { deviceId: mapping.device.deviceId, isolation: 'dedicated_test' },
    release: { version: mapping.release.version, sha256: mapping.release.sha256 },
    evidence,
    limitations: DEFAULT_LIMITATIONS,
    renewal: DEFAULT_RENEWAL,
  };
}

/** 审计/日志用：剥除票据、截图与任何疑似秘密字段；证据再脱敏一次。 */
export function deviceVerifyAuditSafe(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  for (const key of [
    'ticket', 'sealedTicket', 'deliverySeal', 'token', 'accessToken',
    'password', 'secret', 'session', 'refreshToken', 'privateKey', 'screenshot', 'image', 'png',
  ]) {
    delete row[key];
  }
  if (row.evidence !== undefined) row.evidence = deviceVerifyEvidenceSafe(row.evidence);
  return row;
}
