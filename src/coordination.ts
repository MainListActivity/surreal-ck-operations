import { createHash, randomUUID } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';
import { ROLES, type Role } from './contracts.ts';
import { CompanyError } from './core-errors.ts';
import { ACCEPTANCE_CRITERIA_VERSION, baselineAcceptanceCriteria } from './acceptance.ts';
import { isoDateTimeOf } from './iso-time.ts';
import { summarizeCoordinationWork, type CoordinationWorkforce } from './coordination-workforce.ts';
import { coordinationDecisionsOf, redactProjectionText } from './coordination-decisions.ts';
import { reportReferenceViewOf } from './mcp-report-reference.ts';
export { coordinationDecisionsOf, type CoordinationDecision, type CoordinationDecisionSourceKind } from './coordination-decisions.ts';
import {
  COORDINATION_PINNED_MODELS, isCoordinationPinnedModel, type CoordinationPinnedModel,
} from './model-routing/magpie-contract.ts';
import { redactText } from './ops/redact.ts';
import { version as targetReleaseVersion } from '../package.json';

export { COORDINATION_PINNED_MODELS, isCoordinationPinnedModel };
export type { CoordinationPinnedModel };
/** #2357 的身份适配层只传已验签 subject；作用域和撤销始终从公司库重读，不信请求参数。 */
export interface CoordinationGrant {
  subject: string;
  enabled: boolean;
  projects: string[];
  tasks: string[];
  roles: string[];
  /** Owner-assigned subset of projects; omitted on older grants and denied by default. */
  codeProjects?: string[];
}
export interface CoordinationTask {
  id: string;
  title: string;
  state: string;
  version: number;
  project?: string;
  role?: string;
  employee?: string;
  /** tasks.lease_expires_at，Unix 秒：领取、心跳与检查点续租，是当前租约的到期时刻。 */
  leaseExpiresAt?: number;
  /** tasks.progress_at，Unix 秒：只在领取与检查点时更新，是调度器的进展时钟；心跳不更新它。 */
  progressAt?: number;
  submittedBy?: string;
  acceptedBy?: string;
  /** Initial task context and its immutable baseline digest. Context text is never exposed in coordination rows. */
  context?: string;
  contextPackHash?: string;
  contextPackBaselineHash?: string;
  contextPackBaselineTaskId?: string;
  experimentTag?: string;
  /** Optional Magpie route pin from coordination_create.model (allowlisted only). */
  model?: string;
}
/** 运行时活动的机器观测：只含状态与计数，不含推理内容、工具输出或待办文字。 */
export interface CoordinationObservation {
  state: string;
  /** Last server-observed activity timestamp for the running turn (ISO). */
  lastActivityAt?: string;
  /** 本轮已完成的工具调用次数（计数，不是百分比）。 */
  toolsCompleted?: number;
  tool?: string;
  /** 员工待办的完成计数（只数状态）。 */
  checklist?: { done: number; total: number };
}
/** 一条服务端事实（审计行或运行时活动行）。id 唯一，同一时间戳下用它定序，结果不依赖读取顺序。 */
export interface CoordinationFact {
  id: string;
  task: string;
  action: string;
  actor: string;
  version?: number;
  /** ISO 时间（毫秒精度）；无法解析的时间排在最前，不会被当成最新事实。 */
  at: string;
  /** 只有模型自报会携带正文（已脱敏、截断）。 */
  text?: string;
  /** Structured blocker attribution, when a resolution row records one. */
  reason?: string;
  /** 只有运行时活动携带机器观测。 */
  observed?: CoordinationObservation;
}
/** 投影输出的事实引用只含元数据；正文只出现在 selfReport 里。 */
export type CoordinationEvent = Omit<CoordinationFact, 'text'>;
export type CoordinationStage = 'accepted' | 'unaccepted' | 'doing' | 'review' | 'blocked' | 'waiting' | 'unknown';
export type CoordinationLease = 'active' | 'expired' | 'none' | 'unknown';
/** 老板视图：全部项目（'all'）或老板指定的项目子集；协调身份：授权的项目、任务与岗位。 */
export type CoordinationScope = { kind: 'owner'; projects: 'all' | string[] }
  | { kind: 'grant'; projects: string[]; tasks: string[]; roles: string[] };
/** 计数与界面的固定顺序：先看卡住与待复核的，独立验收通过排最后。 */
export const COORDINATION_STAGES: readonly CoordinationStage[] = ['blocked', 'review', 'doing', 'unaccepted', 'waiting', 'unknown', 'accepted'];

export interface CoordinationRow extends Omit<CoordinationTask, 'progressAt' | 'leaseExpiresAt'> {
  stage: CoordinationStage;
  /** 有效租约的负责人；租约过期或没有租约时为 null。 */
  holder: string | null;
  lease: CoordinationLease;
  /** 当前租约到期时刻（ISO）；没有租约为 null。 */
  leaseUntil: string | null;
  /** 调度进展时钟（ISO）：只在领取与检查点时更新，不代表当前活动；没有则为 null。 */
  progressAt: string | null;
  /**
   * 最近进展：员工侧流转记录（领取、检查点、提交、提交检查未通过、阻塞、释放、退回、协调解阻）与当前有效负责人的运行时活动中
   * 时间最新的一条。没有任何记录为 null，界面显示未知。
   */
  progress: CoordinationEvent | null;
  /** 当前有效负责人的运行时活动（机器观测，observed 为状态与计数）；与自报、验收分列。 */
  activity: CoordinationEvent | null;
  /** 最近一次模型自报；current 表示属于任务当前版本。自报不计入完成。 */
  selfReport: (CoordinationEvent & { current: boolean; text?: string }) | null;
  /** 独立验收：当前版本，且验收人是任务记录的验收人、不是提交人。 */
  acceptance: CoordinationEvent | null;
  /** Task-level token/time/blocked/rework facts; absent cost means not yet settled. */
  task_cost: Record<string, unknown> | null;
  elapsed_seconds: number | null;
  rework_count: number;
  blocked_count: number;
  block_reasons: Record<string, number>;
  context_pack_hash: string | null;
  context_pack_baseline_hash: string | null;
  context_pack_match: boolean | null;
}
export interface CoordinationResourceObservation {
  freeMemMb: number;
  freeDiskMb: number;
  memoryPressure?: 1 | 2 | 4;
  minFreeMemMb: number;
  minFreeDiskMb: number;
}
export interface CoordinationDrainObservation {
  active: boolean;
  reason?: string;
  blockedSessions: string[];
  blockedTasks: string[];
  at: string | null;
  version?: string;
  sha?: string;
}
export interface CoordinationNode {
  /** 运行端节点标识；不含主机路径、凭证或员工正文。 */
  node: string;
  runner?: string;
  host?: string;
  platform?: string;
  version?: string;
  sha?: string;
  seenAt: string | null;
  checkedAt: string | null;
  dispatchAt: string | null;
  skipped: string | null;
  /** Numeric host measurements are exposed when a resource gate is reported; no raw diagnostics. */
  resources?: CoordinationResourceObservation;
  /** Persistent self-update drain state and the blocked session/task IDs. */
  drain?: CoordinationDrainObservation;
  /** true only when another reported node is on a newer version. */
  versionLag: boolean;
}
export interface CoordinationCostGroup {
  context_pack_hash: string | null;
  model: string;
  blocker_reason: string;
  /** Attribution weights are fractional when a task has multiple models or blocker reasons. */
  task_count: number;
  costed_task_count: number;
  elapsed_seconds: number | null;
  requests: number | null;
  failed: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  model_ms: number | null;
  usd: number | null;
  unpriced: number | null;
  rework_count: number;
  blocked_count: number;
  complete: boolean | null;
}
export interface CoordinationCostSummary {
  /** Cross-dimension rollup, not a performance score; no cost row means metrics remain null. */
  groups: CoordinationCostGroup[];
  missing_cost_tasks: number;
}
export interface CoordinationSnapshot {
  at: number;
  scope: CoordinationScope;
  /** 非作废任务数。不给百分比：完成只以独立验收事实计入。 */
  total: number;
  counts: Record<CoordinationStage, number>;
  tasks: CoordinationRow[];
  /** Task cost rollup by context hash, model and blocker attribution. */
  cost_summary: CoordinationCostSummary;
  /** 节点健康与调度门禁；不存在旧节点表/遥测时省略，不伪造在线状态。 */
  nodes?: CoordinationNode[];
}

/** 员工侧流转与协调动作：参与“最近进展”。独立验收与其它决定另列。 */
const PROGRESS_ACTIONS = ['claim', 'checkpoint', 'submit', 'submit_check_failed', 'block', 'released', 'return', 'coordination_unblock'];
/** 模型自报只来自这三类动作的正文。 */
const REPORT_ACTIONS = ['checkpoint', 'submit', 'block'];
const ACCEPT_ACTIONS = ['accept', 'owner_approve'];
/** 运行时活动行的动作名（不是审计动作）。 */
const LIVE_ACTION = 'agent_activity';
const EVENT_ACTIONS = [...PROGRESS_ACTIONS, ...ACCEPT_ACTIONS];
/** SQL 读取的字段清单：SQL 快照与测试的完整重放共用，保证两条路径取到同样的事实。 */
export const COORDINATION_TASK_FIELDS = 'id, title, state, version, project, executor_role, current_employee, lease_expires_at, progress_at, submitted_by, accepted_by, context, context_pack_hash, context_pack_baseline_hash, context_pack_baseline_task, experiment_tag, model';
export const COORDINATION_LIVE_FIELDS = 'id, employee, activity.lastActivityAt AS last_at, activity.state AS state, '
  + 'activity.toolsCompleted AS tools, activity.tool AS tool, activity.checklist AS checklist';

const cmp = <T extends number | string>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);
/** 身份统一去掉 task:、project:、employee: 前缀；纯投影与 SQL 读取都经过这一步，结果与写入形状无关。 */
const canon = (value: string): string => value.replace(/^(?:task|project|employee):/, '');
const canonOptional = (value: string | undefined): string | undefined => value === undefined ? undefined : canon(value);
const canonicalTask = (task: CoordinationTask): CoordinationTask => ({ ...task, id: canon(task.id),
  project: canonOptional(task.project), employee: canonOptional(task.employee),
  submittedBy: canonOptional(task.submittedBy), acceptedBy: canonOptional(task.acceptedBy) });
const canonicalFact = (fact: CoordinationFact): CoordinationFact => ({ ...fact, task: canon(fact.task), actor: canon(fact.actor) });
const timeOf = (fact: CoordinationFact): number => {
  const ms = Date.parse(fact.at);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};
/** 全序：时间为主，其次任务版本（机器观测没有版本，排在同一时间的版本之后），最后记录标识。只取决于事实本身。 */
const compareFacts = (a: CoordinationFact, b: CoordinationFact): number =>
  cmp(timeOf(a), timeOf(b)) || cmp(a.version ?? -1, b.version ?? -1) || cmp(a.id, b.id);
const latest = (facts: readonly CoordinationFact[]): CoordinationFact | null =>
  facts.reduce<CoordinationFact | null>((best, fact) => (best === null || compareFacts(fact, best) > 0 ? fact : best), null);
/** 同一记录只留一份，带正文的副本优先；重复输入不改变结果。 */
const distinct = (facts: readonly CoordinationFact[]): CoordinationFact[] => {
  const byId = new Map<string, CoordinationFact>();
  for (const fact of facts) {
    const kept = byId.get(fact.id);
    if (kept === undefined || (kept.text === undefined && fact.text !== undefined)) byId.set(fact.id, fact);
  }
  return [...byId.values()];
};
const groupByTask = (facts: readonly CoordinationFact[]): Map<string, CoordinationFact[]> => {
  const groups = new Map<string, CoordinationFact[]>();
  for (const fact of distinct(facts)) {
    const group = groups.get(fact.task) ?? [];
    group.push(fact);
    groups.set(fact.task, group);
  }
  return groups;
};
const meta = ({ id, task, action, actor, version, at, observed, reason }: CoordinationFact): CoordinationEvent =>
  ({ id, task, action, actor, version, at, ...(observed === undefined ? {} : { observed }),
    ...(reason === undefined ? {} : { reason }) });
/** 独立验收：任务已完成，存在当前版本、由任务记录的验收人签署的 accept/owner_approve；验收人不得是提交人。 */
const independentAcceptance = (task: CoordinationTask, history: readonly CoordinationFact[]): CoordinationFact | null => {
  if (task.state !== 'done' || !task.submittedBy || !task.acceptedBy || task.acceptedBy === task.submittedBy) return null;
  const accept = latest(history.filter(f => ACCEPT_ACTIONS.includes(f.action) && f.version === task.version));
  return accept !== null && accept.actor === task.acceptedBy ? accept : null;
};

/** Unix 秒转 ISO；缺失或超出 Date 范围都视为未知，不编造时间。 */
const clockOf = (seconds: number | undefined): string | null => {
  if (seconds === undefined) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

/**
 * 纯投影：同一任务与事实集合重放必得同一结果，与事实的读取顺序和身份写法（是否带前缀）无关。
 * 最近进展取员工侧流转记录与当前有效负责人的运行时活动中时间最新的一条；活动只属于当前有效租约的负责人；
 * 自报与独立验收各自独立，互不推算完成。调度进展时钟只作为调度时钟展示。
 */
export function buildCoordinationSnapshot(tasks: CoordinationTask[], facts: CoordinationFact[], now: number,
  scope: CoordinationScope): CoordinationSnapshot {
  const groups = groupByTask(facts.map(canonicalFact));
  const counts = Object.fromEntries(COORDINATION_STAGES.map(stage => [stage, 0])) as Record<CoordinationStage, number>;
  const rows = tasks.map(canonicalTask).filter(task => task.state !== 'void').map(task => {
    const history = groups.get(task.id) ?? [];
    const acceptance = independentAcceptance(task, history);
    const stage: CoordinationStage = task.state === 'done' ? (acceptance ? 'accepted' : 'unaccepted')
      : task.state === 'doing' ? 'doing' : task.state === 'review' ? 'review' : task.state === 'blocked' ? 'blocked'
      : task.state === 'ready' || task.state === 'planned' ? 'waiting' : 'unknown';
    const lease: CoordinationLease = !task.employee ? 'none'
      : !Number.isFinite(task.leaseExpiresAt) ? 'unknown' : task.leaseExpiresAt! > now / 1000 ? 'active' : 'expired';
    const holder = lease === 'active' ? task.employee! : null;
    const activity = holder === null ? null : latest(history.filter(f => f.action === LIVE_ACTION && f.actor === holder));
    const flows = history.filter(f => PROGRESS_ACTIONS.includes(f.action));
    const progress = latest(activity === null ? flows : [...flows, activity]);
    const report = latest(history.filter(f => REPORT_ACTIONS.includes(f.action)));
    const rework_count = history.filter(f => f.action === 'return').length;
    const blocked_count = history.filter(f => f.action === 'block').length;
    const block_reasons: Record<string, number> = {};
    for (const fact of history.filter(f => f.action === 'coordination_unblock' && f.reason)) {
      block_reasons[fact.reason!] = (block_reasons[fact.reason!] ?? 0) + 1;
    }
    const context_pack_hash = task.contextPackHash
      ?? (typeof task.context === 'string' ? createHash('sha256').update(task.context).digest('hex') : null);
    const context_pack_baseline_hash = task.contextPackBaselineHash ?? null;
    const context_pack_match = context_pack_hash === null || context_pack_baseline_hash === null
      ? null : context_pack_hash === context_pack_baseline_hash;
    counts[stage]++;
    const { progressAt: clock, leaseExpiresAt: until, context: _context, contextPackHash: _hash,
      contextPackBaselineHash: _baseline, ...base } = task;
    return {
      ...base, stage, holder, lease, leaseUntil: clockOf(until), progressAt: clockOf(clock),
      progress: progress === null ? null : meta(progress),
      activity: activity === null ? null : meta(activity),
      selfReport: report === null ? null : { ...meta(report), current: report.version === task.version,
        ...(report.text !== undefined ? { text: report.text } : {}) },
      acceptance: acceptance === null ? null : meta(acceptance),
      task_cost: null, elapsed_seconds: null, rework_count, blocked_count, block_reasons,
      context_pack_hash, context_pack_baseline_hash, context_pack_match,
    };
  });
  rows.sort((a, b) => COORDINATION_STAGES.indexOf(a.stage) - COORDINATION_STAGES.indexOf(b.stage) || cmp(a.id, b.id));
  return { at: now, scope, total: rows.length, counts, tasks: rows,
    cost_summary: { groups: [], missing_cost_tasks: 0 } };
}

/**
 * Aggregate existing task_cost rows without inventing missing usage. A task with multiple
 * models or blocker reasons is fractionally attributed so totals remain additive; no result
 * is treated as efficiency or quality.
 */
export function summarizeCoordinationCosts(rows: readonly CoordinationRow[]): CoordinationCostSummary {
  const groups = new Map<string, CoordinationCostGroup>();
  let missing_cost_tasks = 0;
  const add = (key: string, context: string | null, model: string, reason: string, weight: number,
    cost: Record<string, unknown> | null, modelCost: Record<string, unknown> | null,
    row: CoordinationRow) => {
    const group = groups.get(key) ?? {
      context_pack_hash: context, model, blocker_reason: reason, task_count: 0, costed_task_count: 0,
      elapsed_seconds: null, requests: null, failed: null, input_tokens: null, output_tokens: null,
      cache_read_tokens: null, cache_write_tokens: null, model_ms: null, usd: null, unpriced: null,
      rework_count: 0, blocked_count: 0, complete: null,
    };
    const sum = (current: number | null, value: unknown, factor: number): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? (current ?? 0) + value * factor : current;
    group.task_count += weight;
    group.rework_count += row.rework_count * weight;
    group.blocked_count += (row.blocked_count > 0 ? row.blocked_count * weight : 0);
    if (cost !== null) {
      group.costed_task_count += weight;
      const source = modelCost ?? cost;
      group.requests = sum(group.requests, source.requests, weight);
      group.failed = sum(group.failed, source.failed, weight);
      group.input_tokens = sum(group.input_tokens, source.inputTokens, weight);
      group.output_tokens = sum(group.output_tokens, source.outputTokens, weight);
      group.cache_read_tokens = sum(group.cache_read_tokens, source.cacheReadTokens, weight);
      group.cache_write_tokens = sum(group.cache_write_tokens, source.cacheWriteTokens, weight);
      group.model_ms = sum(group.model_ms, source.modelMs, weight);
      group.usd = sum(group.usd, source.usd, weight);
      group.unpriced = sum(group.unpriced, source.unpriced, weight);
      // Wall time is total-task time; split only when per-model request counts exist.
      const totalRequests = typeof cost.requests === 'number' && cost.requests > 0 ? cost.requests : 0;
      const modelRequests = typeof source.requests === 'number' && source.requests > 0 ? source.requests : 0;
      const elapsedWeight = totalRequests > 0 && modelCost !== null ? modelRequests / totalRequests : 1;
      group.elapsed_seconds = sum(group.elapsed_seconds, cost.elapsedSeconds, weight * elapsedWeight);
      const complete = cost.complete === true;
      group.complete = group.complete === null ? complete : group.complete && complete;
    }
    groups.set(key, group);
  };
  for (const row of rows) {
    const cost = row.task_cost && typeof row.task_cost === 'object' ? row.task_cost : null;
    if (cost === null) missing_cost_tasks++;
    const models = cost && cost.byModel && typeof cost.byModel === 'object'
      ? Object.entries(cost.byModel as Record<string, unknown>).filter(([, value]) => value && typeof value === 'object')
      : [];
    const modelEntries = models.length ? models as Array<[string, Record<string, unknown>]> : [['unknown', null]] as Array<[string, Record<string, unknown> | null]>;
    const modelTotal = models.reduce((sum, [, value]) => sum + (typeof (value as Record<string, unknown>).requests === 'number'
      ? (value as Record<string, unknown>).requests as number : 0), 0);
    const modelWeights = modelEntries.map(([model, value]) => [model, value, models.length && modelTotal > 0
      ? ((value?.requests as number | undefined) ?? 0) / modelTotal : 1] as const);
    const reasons = Object.entries(row.block_reasons).filter(([, count]) => Number.isFinite(count) && count > 0);
    const reasonEntries: Array<[string, number]> = reasons.length
      ? reasons : row.blocked_count > 0 ? [['unknown', row.blocked_count]] : [['none', 1]];
    const reasonTotal = reasonEntries.reduce((sum, [, count]) => sum + count, 0);
    for (const [model, modelCost, modelWeight] of modelWeights) for (const [reason, count] of reasonEntries) {
      const weight = modelWeight * (count / reasonTotal);
      const context = row.context_pack_hash;
      const key = JSON.stringify([context, model, reason]);
      add(key, context, model, reason, weight, cost, modelCost, row);
    }
  }
  return { groups: [...groups.values()].sort((a, b) =>
    (a.context_pack_hash ?? '').localeCompare(b.context_pack_hash ?? '') || a.model.localeCompare(b.model) || a.blocker_reason.localeCompare(b.blocker_reason)),
    missing_cost_tasks };
}

export const coordinationRecord = (kind: string, key: string) =>
  new RecordId('company_meta', `coordination:${kind}:${key}`);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = (value: unknown): string | undefined => value instanceof RecordId ? String(value.id)
  : typeof value === 'string' ? canon(value) : undefined;
const recordText = (value: unknown): string => value instanceof RecordId ? value.toString() : String(value ?? '');
/**
 * 数据库 datetime 的 JS 形态随 SDK 变化（见 src/iso-time.ts）：Date，或 String() 即带纳秒的 ISO 文本的对象。
 * 统一截到毫秒 ISO；无法识别的时间返回空串，排在最前，不会冒充最新事实。
 */
const isoOf = isoDateTimeOf;
const bodyOf = (evidence: string): string => redactProjectionText(evidence).slice(0, 2000);

/** 模型自报正文：脱敏、截断；空正文视为没有正文，不写 text 字段。 */
const textOf = (evidence: unknown): string | undefined => {
  if (typeof evidence !== 'string') return undefined;
  const body = bodyOf(evidence);
  return body === '' ? undefined : body;
};
const text = (value: unknown, field: string, max = 4000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new CompanyError('invalid', `${field} 无效`);
  return value.trim();
};
const key = (value: unknown, field: string): string => {
  const result = text(value, field, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(result)) throw new CompanyError('invalid', `${field} 无效`);
  return result;
};
const revision = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new CompanyError('invalid', '修订号无效');
  return value as number;
};
const safe = (value: unknown, field: string, max = 4000) => {
  const result = text(value, field, max);
  if (redactText(result) !== result) throw new CompanyError('invalid', `${field} 不得含凭证`);
  return result;
};
/** 岗位标识须在公司岗位词表内（'owner' 另外判定：老板复核属于保留边界）。 */
const roleOf = (value: unknown, field: string): Role => {
  const result = key(value, field);
  if (!ROLES.includes(result as Role)) throw new CompanyError('invalid', `${field} 无效`);
  return result as Role;
};
const referencesOf = (value: unknown): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== 'string')) {
    throw new CompanyError('invalid', 'references 无效');
  }
  return (value as string[]).map((item) => safe(item, 'reference', 500));
};
const acIdsOf = (value: unknown): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== 'string')) {
    throw new CompanyError('invalid', 'acIds 无效');
  }
  return (value as string[]).map((item) => text(item, 'acId', 80));
};

/** 老板视图可选的项目过滤：省略或 null 即全部项目；显式列表须为合法项目标识，拒绝通配与空列表。 */
export function parseOwnerProjects(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 100 ||
    value.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(x))) {
    throw new CompanyError('invalid', 'projects 无效：须为项目标识数组（省略即全部项目）');
  }
  return [...new Set(value as string[])];
}

/** 任务行 → 投影输入。SQL 读取与测试重放共用这一映射。 */
export function coordinationTaskOf(row: Record<string, unknown>): CoordinationTask {
  return {
    id: keyOf(row.id) ?? '', title: String(row.title ?? ''), state: String(row.state ?? ''), version: Number(row.version),
    project: keyOf(row.project), role: typeof row.executor_role === 'string' ? row.executor_role : undefined,
    employee: keyOf(row.current_employee),
    leaseExpiresAt: typeof row.lease_expires_at === 'number' ? row.lease_expires_at : undefined,
    progressAt: typeof row.progress_at === 'number' ? row.progress_at : undefined,
    submittedBy: keyOf(row.submitted_by), acceptedBy: keyOf(row.accepted_by),
    context: typeof row.context === 'string' ? row.context : undefined,
    contextPackHash: typeof row.context_pack_hash === 'string' ? row.context_pack_hash : undefined,
    contextPackBaselineHash: typeof row.context_pack_baseline_hash === 'string' ? row.context_pack_baseline_hash : undefined,
    contextPackBaselineTaskId: keyOf(row.context_pack_baseline_task),
    experimentTag: typeof row.experiment_tag === 'string' ? row.experiment_tag : undefined,
    model: typeof row.model === 'string' ? row.model : undefined,
  };
}

/**
 * Optional coordination_create.model: omit/undefined keeps legacy Magpie group routing.
 * Empty string, unknown routes, groups, and overlong values are refused (fail closed).
 */
export function parseCoordinationModel(value: unknown): CoordinationPinnedModel | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new CompanyError('invalid', 'model 无效');
  const model = value.trim();
  if (!model) throw new CompanyError('invalid', 'model 无效');
  if (model.length > 64) throw new CompanyError('invalid', 'model 无效');
  if (!isCoordinationPinnedModel(model)) {
    throw new CompanyError('invalid', `model 不在允许的低价路由内（仅 ${COORDINATION_PINNED_MODELS.join(', ')}）`);
  }
  return model;
}
/** 审计行 → 事实。 */
export function coordinationFactOf(task: string, row: Record<string, unknown>): CoordinationFact {
  const body = textOf(row.evidence);
  return {
    id: recordText(row.id), task, action: String(row.action ?? ''), actor: keyOf(row.actor) ?? '',
    version: typeof row.version === 'number' ? row.version : undefined, at: isoOf(row.at),
    ...(body === undefined ? {} : { text: body }),
    ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
  };
}
const observedOf = (row: Record<string, unknown>): CoordinationObservation => {
  const checklist = row.checklist !== null && typeof row.checklist === 'object' ? row.checklist as Record<string, unknown> : undefined;
  const lastAt = typeof row.last_at === 'number' && Number.isFinite(row.last_at) ? new Date(row.last_at) : undefined;
  return {
    state: typeof row.state === 'string' ? row.state : 'unknown',
    ...(lastAt && Number.isFinite(lastAt.getTime()) ? { lastActivityAt: lastAt.toISOString() } : {}),
    ...(Number.isSafeInteger(row.tools) ? { toolsCompleted: row.tools as number } : {}),
    ...(typeof row.tool === 'string' && row.tool !== '' ? { tool: row.tool } : {}),
    ...(checklist && Number.isSafeInteger(checklist.done) && Number.isSafeInteger(checklist.total)
      ? { checklist: { done: checklist.done as number, total: checklist.total as number } } : {}),
  };
};
/** 运行时活动行 → 事实；观测时间不可用的记录无法定序，直接不计入。 */
export function coordinationLiveOf(task: string, row: Record<string, unknown>): CoordinationFact | null {
  if (typeof row.last_at !== 'number' || !Number.isFinite(row.last_at)) return null;
  const at = new Date(row.last_at);
  if (!Number.isFinite(at.getTime())) return null;
  return { id: recordText(row.id), task, action: LIVE_ACTION, actor: keyOf(row.employee) ?? '', at: at.toISOString(),
    observed: observedOf(row) };
}
/** 读取正文前先定位每个任务的最新自报，规则与投影完全相同。 */
export function selfReportIds(tasks: readonly CoordinationTask[], facts: readonly CoordinationFact[]): string[] {
  const groups = groupByTask(facts.map(canonicalFact));
  return tasks.map(canonicalTask).filter(task => task.state !== 'void').flatMap(task => {
    const report = latest((groups.get(task.id) ?? []).filter(f => REPORT_ACTIONS.includes(f.action)));
    return report === null ? [] : [report.id];
  });
}

export interface CoordinationSeat {
  kind: 'coordination_seat';
  seat: string;
  revision: number;
  subject: string;
  session: string;
  handoff: string;
  /** ISO 时间（毫秒）。 */
  at: string;
}
/** 同一签发身份下席位的一次交接：本棒会话与交接原文、前一棒会话与交接原文，下一棒直接复用。 */
export interface CoordinationHandoff {
  revision: number;
  session: string;
  handoff: string;
  previousSession?: string;
  previousHandoff?: string;
  subject: string;
  /** ISO 时间（毫秒）。 */
  at: string;
}
export const UNBLOCK_REASONS = ['missing_tool', 'unclear_context', 'verified_model_limit', 'unknown'] as const;
export type UnblockReason = typeof UNBLOCK_REASONS[number];
/**
 * 服务端核验的模型能力探针种类。仓库里目前没有这类探针，所以列表为空：verified_model_limit 不可用，
 * 自报、任意 acceptance_evidence 行与自称的 coordination_reason 都不能让它通过。
 */
export const MODEL_LIMIT_PROBE_KINDS: readonly string[] = [];
const MODEL_LIMIT_REFUSED = '没有服务端可核验的模型能力探针，不能以模型能力归因；请改选 missing_tool、unclear_context 或 unknown';
export interface CoordinationResolution {
  kind: 'coordination_resolution';
  task: RecordId;
  seat: string;
  subject: string;
  session: string;
  /** ISO 时间（毫秒）。 */
  at: string;
  reason: UnblockReason;
  explanation: string;
  supplement: string;
  references: string[];
  beforeVersion: number;
  afterVersion: number;
  beforeState: string;
  afterState: string;
  digest: string;
}
const seatOf = (row: Record<string, unknown>): CoordinationSeat => ({ kind: 'coordination_seat', seat: String(row.seat ?? ''),
  revision: Number(row.revision), subject: String(row.subject ?? ''), session: String(row.session ?? ''),
  handoff: String(row.handoff ?? ''), at: isoOf(row.at) });
const handoffOf = (row: Record<string, unknown>): CoordinationHandoff => ({ revision: Number(row.revision),
  session: String(row.session ?? ''), handoff: String(row.handoff ?? ''),
  ...(typeof row.previousSession === 'string' ? { previousSession: row.previousSession } : {}),
  ...(typeof row.previousHandoff === 'string' ? { previousHandoff: row.previousHandoff } : {}),
  subject: String(row.subject ?? ''), at: isoOf(row.at) });
const resolutionOf = (row: Record<string, unknown>): CoordinationResolution => ({ kind: 'coordination_resolution',
  task: row.task as RecordId, seat: String(row.seat ?? ''), subject: String(row.subject ?? ''), session: String(row.session ?? ''),
  at: isoOf(row.at), reason: row.reason as UnblockReason, explanation: String(row.explanation ?? ''),
  supplement: String(row.supplement ?? ''), references: Array.isArray(row.references) ? row.references.map(String) : [],
  beforeVersion: Number(row.beforeVersion), afterVersion: Number(row.afterVersion),
  beforeState: String(row.beforeState ?? ''), afterState: String(row.afterState ?? ''), digest: String(row.digest ?? '') });

/** Grant 的写入由正式身份签发流程调用一次，普通协调动作绝不需要老板逐步确认。 */
export function parseCoordinationGrant(input: Record<string, unknown>): CoordinationGrant {
  const list = (name: string) => {
    const v = input[name];
    if (!Array.isArray(v) || v.length > 100 || v.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(x))) {
      throw new CompanyError('invalid', `${name} 无效`);
    }
    return [...new Set(v as string[])];
  };
  const grant = { subject: key(input.subject, 'subject'), enabled: input.enabled === true,
    projects: list('projects'), tasks: list('tasks'), roles: list('roles') };
  if (!grant.projects.length && !grant.tasks.length) throw new CompanyError('invalid', '必须显式指定项目或任务范围');
  if (!grant.roles.length) throw new CompanyError('invalid', '必须显式指定岗位范围');
  const codeProjects = input.codeProjects === undefined ? [] : list('codeProjects');
  if (codeProjects.some(project => !grant.projects.includes(project)) ||
      (codeProjects.length > 0 && (!grant.roles.includes('engineering') || !grant.roles.includes('qa')))) {
    throw new CompanyError('invalid', 'codeProjects 必须为授权项目的子集，且显式授权 engineering 和 qa');
  }
  return codeProjects.length ? { ...grant, codeProjects } : grant;
}

/** 在事务内重读授权，同时写 fence 形成与撤销的读写冲突；不允许先验权、后无条件写。 */
const GRANT = `
  LET $g = SELECT * FROM ONLY $grant;
  IF $g.enabled != true OR $g.subject != $subject { THROW 'coordination forbidden' };
  UPDATE ONLY $grant SET fence = (fence ?? 0) + 1;
`;
const SCOPE = `
  IF $t = NONE OR $t.executor_role NOT IN $g.roles OR
    (record::id($task) NOT IN $g.tasks AND $t.project NOT IN $g.projects.map(|$p| type::record('project', $p))) { THROW 'coordination forbidden' };
`;
const SEAT = `
  LET $s = SELECT * FROM ONLY $seat_record;
  IF $s.revision != $seat_revision OR $s.subject != $subject OR $s.session != $session_id { THROW 'coordination seat conflict' };
  UPDATE ONLY $seat_record SET fence = (fence ?? 0) + 1;
`;
const NO_OWNER_GATE = `
  IF $t.kind IN ['release', 'deploy', 'gate'] OR $t.reviewer_role = 'owner' OR
    $t.high_impact = true OR $t.owner_only = true OR $t.wait_kind != NONE OR $t.wait_event != NONE OR
    $t.fault_id != NONE OR $t.quota_resets_at != NONE { THROW 'coordination reserved boundary' };
  LET $protected = SELECT id FROM protected_command WHERE owner_only = true AND
    command IN ['reply', 'coordination_unblock', 'coordination.*', '*'] LIMIT 1;
  IF array::len($protected) > 0 { THROW 'coordination reserved boundary' };
`;

/**
 * 所有调用使用已验签主体。没有服务端授权行即拒绝，不能借普通员工/MCP provider 或老板令牌代行。
 * 席位按签发主体隔离：另一协调身份不读取、也不接续本身份的交接，修订从零开始。
 */
export class CoordinationDesk {
  constructor(private readonly db: Surreal, private readonly subject: string,
    private readonly modelLimitProbes: readonly string[] = MODEL_LIMIT_PROBE_KINDS) {}

  private vars() {
    return { subject: key(this.subject, 'subject'), grant: coordinationRecord('grant', this.subject) };
  }

  private async grant(): Promise<CoordinationGrant> {
    const grant = await this.db.select<CoordinationGrant>(this.vars().grant);
    if (!grant?.enabled || grant.subject !== this.subject) throw new CompanyError('forbidden', '没有有效协调授权');
    return grant;
  }

  private async run(sql: string, vars: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      const result = await this.db.query<unknown[]>(sql, { ...this.vars(), ...vars });
      const receipt = result.at(-2);
      if (receipt === undefined || receipt === null) throw new CompanyError('unavailable', '协调事务未返回回执，请重读状态确认');
      return receipt as Record<string, unknown>;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/coordination model limit unverified/.test(message)) throw new CompanyError('forbidden', MODEL_LIMIT_REFUSED);
      if (/coordination code forbidden/.test(message)) throw new CompanyError('forbidden', '该项目未授权协调席创建可写代码工单');
      if (/coordination code unconfigured/.test(message)) throw new CompanyError('not_configured', '代码工单需要项目已绑定代码仓库并启用既有代码验收门禁');
      if (/coordination forbidden|reserved boundary/.test(message)) throw new CompanyError('forbidden', '超出协调授权或属于保留决策边界');
      if (/coordination .*conflict|transaction conflict|already exists/i.test(message)) throw new CompanyError('conflict', '席位、任务或幂等键已更新；请重读后重试');
      throw error;
    }
  }

  /** 本签发身份名下的席位与交接（最近 25 次，含每棒交接原文）。 */
  async seat(seatId: string): Promise<{ current: CoordinationSeat | null; history: CoordinationHandoff[] }> {
    await this.grant();
    const seat = key(seatId, 'seat');
    // 同一席位的访问者也必须显式有席位许可；不得因有其他项目授权读出交接上下文。
    const [rows, history] = await this.db.query<[Array<Record<string, unknown>>, Array<Record<string, unknown>>]>(`
      SELECT * FROM $seat WHERE subject = $subject;
      SELECT result.revision AS revision, result.session AS session, result.handoff AS handoff,
        previous.session AS previousSession, previous.handoff AS previousHandoff, subject, at
        FROM company_meta WHERE kind = 'coordination_handoff' AND seat = $seat_id AND subject = $subject ORDER BY at DESC LIMIT 25;`,
    { seat: coordinationRecord('seat', `${this.subject}:${seat}`), seat_id: seat, subject: this.subject });
    const current = rows?.[0];
    return { current: current ? seatOf(current) : null, history: (history ?? []).map(handoffOf) };
  }

  async takeover(input: Record<string, unknown>): Promise<CoordinationSeat> {
    const seat = key(input.seat, 'seat'), session = key(input.session, 'session');
    const expected = revision(input.expectedRevision), handoff = safe(input.handoff, 'handoff', 8000);
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ seat, session, expected, handoff });
    const seatRecord = coordinationRecord('seat', `${this.subject}:${seat}`);
    const receipt = coordinationRecord('handoff', hash([this.subject, seat, requestKey]));
    return seatOf(await this.run(`BEGIN;
      ${GRANT}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        LET $live = SELECT * FROM ONLY $seat_record;
        IF $live.revision != $prior.result.revision OR $live.session != $session_id { THROW 'coordination seat conflict' };
        RETURN $prior.result;
      } ELSE {
        LET $s = SELECT * FROM ONLY $seat_record;
        IF ($s.revision ?? 0) != $expected { THROW 'coordination seat conflict' };
        LET $next = UPSERT ONLY $seat_record CONTENT {
          kind: 'coordination_seat', seat: $seat_id, revision: $expected + 1,
          subject: $subject, session: $session_id, handoff: $handoff, at: time::now()
        } RETURN AFTER;
        CREATE ONLY $receipt CONTENT { kind: 'coordination_handoff', seat: $seat_id, subject: $subject,
          previous: $s, result: $next, at: time::now(), digest: $digest };
        RETURN $next;
      };
      COMMIT;`, { seat_record: seatRecord, seat_id: seat, session_id: session, expected, handoff, digest, receipt }));
  }

  /** 只读快照：协调身份只读授权范围。 */
  async snapshot(): Promise<CoordinationSnapshot & { workforce: CoordinationWorkforce }> {
    const grant = await this.grant();
    const snapshot = await readCoordinationSnapshot(this.db, { kind: 'grant', grant });
    return { ...snapshot, workforce: summarizeCoordinationWork(snapshot.tasks) };
  }

  async resolutions(taskId: string): Promise<CoordinationResolution[]> {
    const task = new RecordId('task', key(taskId.replace(/^task:/, ''), 'taskId'));
    const g = await this.grant();
    const row = await this.db.select<{ project?: RecordId; executor_role?: string }>(task);
    if (!row || !g.roles.includes(row.executor_role ?? '') ||
      (!g.tasks.includes(String(task.id)) && !g.projects.includes(keyOf(row.project) ?? ''))) throw new CompanyError('forbidden', '任务不在协调范围');
    return readCoordinationResolutions(this.db, task);
  }

  async unblock(input: Record<string, unknown>): Promise<CoordinationResolution> {
    const task = new RecordId('task', key(String(input.taskId ?? '').replace(/^task:/, ''), 'taskId'));
    const seat = key(input.seat, 'seat'), session = key(input.session, 'session');
    const seatRevision = revision(input.seatRevision), expected = revision(input.expectedVersion);
    const reason = (input.reason ?? 'unknown') as UnblockReason;
    if (!UNBLOCK_REASONS.includes(reason)) throw new CompanyError('invalid', '阻塞分类无效');
    const explanation = safe(input.explanation, 'explanation'), supplement = safe(input.supplement, 'supplement', 8000);
    if (!Array.isArray(input.references) || input.references.length > 20 || input.references.some(x => typeof x !== 'string')) throw new CompanyError('invalid', 'references 无效');
    const references = input.references.map(x => safe(x, 'reference', 500));
    const verification = input.verification === undefined ? undefined : key(input.verification, 'verification');
    // 没有可信探针种类时，模型能力归因在查库前就拒绝，不接受任何自报或任意证据行。
    if (reason === 'verified_model_limit' && (verification === undefined || this.modelLimitProbes.length === 0)) {
      throw new CompanyError('forbidden', MODEL_LIMIT_REFUSED);
    }
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ task: String(task), seat, session, seatRevision, expected, reason, explanation, supplement, references, verification });
    const receipt = coordinationRecord('resolution', hash([this.subject, requestKey]));
    return resolutionOf(await this.run(`BEGIN;
      ${GRANT}
      LET $t = SELECT * FROM ONLY $task;
      ${SCOPE}
      ${SEAT}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        RETURN $prior;
      } ELSE {
        ${NO_OWNER_GATE}
        IF $t.version != $expected OR $t.state != 'blocked' OR $t.blocked_to != 'owner' OR
          $t.dispatch_attempt != NONE OR ($t.current_employee != NONE AND $t.lease_expires_at > time::unix(time::now())) {
          THROW 'coordination task conflict'
        };
        LET $blocks = SELECT id FROM audit WHERE task = $task AND action IN ['block', 'escalate'] AND version = $expected LIMIT 1;
        IF array::len($blocks) != 1 { THROW 'coordination task conflict' };
        IF $reason = 'verified_model_limit' {
          LET $v = SELECT * FROM ONLY $verification;
          IF $v = NONE OR $v.kind != 'machine' OR $v.verified != true OR $v.evidence_type != 'probe' OR
            $v.verifier != 'github-actions' OR $v.task != $task OR $v.task_version != $expected OR
            $v.source.probe.kind NOT IN $model_probes {
            THROW 'coordination model limit unverified'
          };
        };
        LET $state = IF $t.resume_state IN ['doing', 'review', 'ready'] THEN $t.resume_state ELSE 'ready' END;
        LET $next = UPDATE ONLY $task SET state = $state, blocked_to = NONE, resume_role = NONE, resume_state = NONE,
          current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE, version = $t.version + 1 RETURN AFTER;
        LET $resolution = CREATE ONLY $receipt CONTENT { kind: 'coordination_resolution', task: $task,
          seat: $seat_id, subject: $subject, session: $session_id, at: time::now(),
          reason: $reason, explanation: $explanation, supplement: $supplement, references: $references,
          verification: $verification, beforeVersion: $t.version, afterVersion: $next.version,
          blockAudit: $blocks[0].id,
          beforeState: $t.state, afterState: $next.state, digest: $digest } RETURN AFTER;
        CREATE audit CONTENT { task: $task, actor: $subject, action: 'coordination_unblock',
          evidence: $supplement, version: $next.version, at: time::now() };
        RETURN $resolution;
      };
      COMMIT;`, { task, seat_record: coordinationRecord('seat', `${this.subject}:${seat}`), seat_id: seat, session_id: session,
      seat_revision: seatRevision, expected, reason, explanation, supplement, references, digest, receipt,
      model_probes: [...this.modelLimitProbes],
      verification: verification ? new RecordId('acceptance_evidence', verification) : undefined }));
  }

  /**
   * 新建就绪工单：只在授权项目与显式岗位内建 kind='task'。默认不授予代码写权。
   * code=true 另需老板明确授予 codeProjects，只能使用项目绑定的仓库和现有任务分支/独立验收。
   * 不授予老板复核、发布、部署、门禁变更或自定义仓库。
   * 与 requestKey 绑定：同键同内容重放返回首次结果，同键异内容冲突；任务 audit 写 coordination_create。
   */
  async create(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const g = await this.grant();
    const project = key(input.project, 'project');
    if (!g.projects.includes(project)) throw new CompanyError('forbidden', '项目不在协调授权范围');
    if (input.reviewerRole === 'owner') throw new CompanyError('forbidden', '老板复核的工单属于保留决策边界');
    const executorRole = roleOf(input.executorRole, 'executorRole');
    const reviewerRole = roleOf(input.reviewerRole, 'reviewerRole');
    if (!g.roles.includes(executorRole) || !g.roles.includes(reviewerRole)) {
      throw new CompanyError('forbidden', '岗位不在协调授权范围');
    }
    if (input.code !== undefined && typeof input.code !== 'boolean') throw new CompanyError('invalid', 'code 必须为布尔值');
    const code = input.code === true;
    if (code && (!(g.codeProjects ?? []).includes(project) || executorRole !== 'engineering' || reviewerRole !== 'qa')) {
      throw new CompanyError('forbidden', '代码工单仅限显式授权项目的 engineering 执行、独立 qa 复核');
    }
    const title = safe(input.title, 'title', 200);
    if (title.length < 3) throw new CompanyError('invalid', 'title 无效');
    const context = safe(input.context, 'context', 20000);
    const requirement = input.requirement === undefined ? undefined : safe(input.requirement, 'requirement', 20000);
    const acceptanceText = input.acceptanceText === undefined ? undefined : safe(input.acceptanceText, 'acceptanceText', 20000);
    if (code && (!requirement?.trim() || !acceptanceText?.trim())) {
      throw new CompanyError('invalid', '代码工单必须说明改动范围与可复核自测标准');
    }
    const tag = input.tag === undefined ? undefined : key(input.tag, 'tag');
    const explicitExperimentTag = input.experimentTag === undefined ? undefined : key(input.experimentTag, 'experimentTag');
    // Older coordinator connector schemas only expose tag. Preserve it as an experiment tag,
    // while an unambiguous task:<id> tag is accepted as a baseline task alias.
    const tagBaselineTaskId = tag?.startsWith('task:') ? key(tag.slice(5), 'baselineTaskId') : undefined;
    const explicitBaselineTaskId = input.baselineTaskId === undefined ? undefined
      : key(String(input.baselineTaskId).replace(/^task:/, ''), 'baselineTaskId');
    const baselineTaskId = explicitBaselineTaskId ?? tagBaselineTaskId;
    const experimentTag = explicitExperimentTag ?? (tagBaselineTaskId === undefined ? tag : undefined);
    const model = parseCoordinationModel(input.model);
    const contextPackHash = createHash('sha256').update(context).digest('hex');
    let contextPackBaselineHash = contextPackHash;
    if (baselineTaskId !== undefined) {
      const baseline = await this.db.select<Record<string, unknown>>(new RecordId('task', baselineTaskId));
      if (!baseline || keyOf(baseline.project) !== project) throw new CompanyError('forbidden', 'baselineTaskId 不在同一授权项目');
      contextPackBaselineHash = typeof baseline.context_pack_hash === 'string' ? baseline.context_pack_hash
        : typeof baseline.context === 'string' ? createHash('sha256').update(baseline.context).digest('hex') : '';
      if (!contextPackBaselineHash) throw new CompanyError('invalid', 'baselineTaskId 没有可用上下文基线');
    }
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ project, title, context, executorRole, reviewerRole, requirement, acceptanceText, tag,
      experimentTag, baselineTaskId, contextPackBaselineHash, ...(model ? { model } : {}), ...(code ? { code } : {}) });
    const receipt = coordinationRecord('create', hash([this.subject, requestKey]));
    const task = new RecordId('task', randomUUID());
    const result = await this.run(`BEGIN;
      ${GRANT}
      IF $project_id NOT IN $g.projects OR $executor_role NOT IN $g.roles OR $reviewer_role NOT IN $g.roles {
        THROW 'coordination forbidden'
      };
      IF $code AND $project_id NOT IN ($g.codeProjects ?? []) { THROW 'coordination code forbidden' };
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        RETURN $prior;
      } ELSE {
        LET $p = SELECT * FROM ONLY $project_record;
        IF $p = NONE { THROW 'coordination forbidden' };
        IF $code {
          LET $protected = SELECT id FROM protected_command WHERE owner_only = true AND
            command IN ['coordination_create', 'coordination.*', '*'] LIMIT 1;
          IF array::len($protected) > 0 { THROW 'coordination reserved boundary' };
          LET $gate = SELECT enabled FROM ONLY company_meta:acceptance_gate;
          IF $gate.enabled != true OR !string::starts_with($p.repo_path ?? '', '/') { THROW 'coordination code unconfigured' };
        };
        CREATE ONLY $task CONTENT {
          title: $title, context: $context, executor_role: $executor_role, reviewer_role: $reviewer_role,
          project: $project_record, tag: $tag, experiment_tag: $experiment_tag,
          requirement: $requirement, acceptance_text: $acceptance_text, model: $model,
          work_intent: $work_intent, code_repo_path: IF $code THEN $p.repo_path ELSE NONE END,
          state: 'ready', version: 1, fence: 0, kind: 'task', created_at: time::now(),
          context_pack_hash: $context_pack_hash, context_pack_baseline_hash: $context_pack_baseline_hash,
          context_pack_baseline_task: $baseline_task_record,
          submitted_by: NONE, current_employee: NONE, previous_employee: NONE, handover: NONE,
          delivery_id: NONE, lease_expires_at: NONE, resume_role: NONE, resume_state: 'ready', blocked_to: NONE,
          acceptance_legacy: $code != true, acceptance_criteria: $criteria, acceptance_version: $criteria_version,
          acceptance_head: NONE, acceptance_attempt: 0
        };
        CREATE audit CONTENT { task: $task, actor: $subject, action: 'coordination_create',
          evidence: $evidence, version: 1, at: time::now() };
        LET $created = CREATE ONLY $receipt CONTENT { kind: 'coordination_create', task: $task, subject: $subject,
          digest: $digest, at: time::now(),
          result: { taskId: record::id($task), project: $project_id, executorRole: $executor_role,
            reviewerRole: $reviewer_role, code: $code, state: 'ready', version: 1, context_pack_hash: $context_pack_hash,
            context_pack_baseline_hash: $context_pack_baseline_hash,
            context_pack_match: $context_pack_hash = $context_pack_baseline_hash,
            experimentTag: $experiment_tag, model: $model,
          } } RETURN AFTER;
        RETURN $created;
      };
      COMMIT;`, {
      task, project_record: new RecordId('project', project), project_id: project,
      executor_role: executorRole, reviewer_role: reviewerRole, title, context, requirement, acceptance_text: acceptanceText,
      model: model ?? null,
      code, work_intent: code ? { kind: 'code' } : undefined, criteria: code ? baselineAcceptanceCriteria('implement') : undefined,
      criteria_version: code ? ACCEPTANCE_CRITERIA_VERSION : undefined,
      tag, experiment_tag: experimentTag, baseline_task_record: baselineTaskId ? new RecordId('task', baselineTaskId) : null,
      digest, receipt, context_pack_hash: contextPackHash, context_pack_baseline_hash: contextPackBaselineHash,
      evidence: `协调席 ${this.subject} 在 ${project} 新建${code ? '代码工单（工程执行 / 独立 QA）' : '工单'}：${title}`,
    });
    const created = { ...(result.result ?? {}) } as Record<string, unknown>;
    // Unpinned creates store model as NONE/null — omit so callers see the legacy shape.
    if (created.model == null) delete created.model;
    return created;
  }

  /**
   * 派工：只作用于授权内、ready、无派工尝试在途且无有效员工租约的任务（不打断在途员工）。
   * 版本相符才推进版本并记理由；与 requestKey 绑定，重放读回首次结果。
   */
  async dispatch(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = new RecordId('task', key(String(input.taskId ?? '').replace(/^task:/, ''), 'taskId'));
    const expected = revision(input.expectedVersion);
    const reason = safe(input.reason, 'reason', 2000);
    if (reason.length < 2) throw new CompanyError('invalid', 'reason 无效');
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ task: String(task), expected, reason });
    const receipt = coordinationRecord('dispatch', hash([this.subject, requestKey]));
    const result = await this.run(`BEGIN;
      ${GRANT}
      LET $t = SELECT * FROM ONLY $task;
      ${SCOPE}
      ${NO_OWNER_GATE}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        RETURN $prior;
      } ELSE {
        IF $t.version != $expected OR $t.state != 'ready' OR $t.dispatch_attempt != NONE OR
          ($t.current_employee != NONE AND ($t.lease_expires_at ?? 0) > time::unix(time::now())) {
          THROW 'coordination task conflict'
        };
        LET $next = UPDATE ONLY $task SET version = $t.version + 1 RETURN AFTER;
        LET $created = CREATE ONLY $receipt CONTENT { kind: 'coordination_dispatch', task: $task, subject: $subject,
          digest: $digest, at: time::now(),
          result: { taskId: record::id($task), reason: $reason, beforeVersion: $t.version, afterVersion: $next.version,
            beforeState: $t.state, afterState: $next.state } } RETURN AFTER;
        CREATE audit CONTENT { task: $task, actor: $subject, action: 'coordination_dispatch',
          evidence: $evidence, version: $next.version, at: time::now() };
        RETURN $created;
      };
      COMMIT;`, {
      task, expected, reason, digest, receipt,
      evidence: `协调席 ${this.subject} 派工：${reason}`,
    });
    return (result.result ?? {}) as Record<string, unknown>;
  }

  /**
   * 非审批性质的返工/补证裁决：只在授权内、review、无派工尝试在途且无有效员工租约时生效，把任务退回 ready 等执行者补证或返工，
   * 写回因（含引用证据与验收条目）。未采纳的提议与本次送审派生的计划中任务作废，员工占用解除；不通过验收、不代老板放行。
   * 工作树回收由周期清扫接管（云端没有本机文件系统）。
   */
  async rework(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = new RecordId('task', key(String(input.taskId ?? '').replace(/^task:/, ''), 'taskId'));
    const expected = revision(input.expectedVersion);
    const mode = input.mode === undefined ? 'rework' : input.mode;
    if (mode !== 'rework' && mode !== 'supplement') throw new CompanyError('invalid', 'mode 须为 rework 或 supplement');
    const reason = safe(input.reason, 'reason', 4000);
    if (reason.length < 2) throw new CompanyError('invalid', 'reason 无效');
    const references = referencesOf(input.references);
    const acIds = acIdsOf(input.acIds);
    const requestKey = key(input.requestKey, 'requestKey');
    const digest = hash({ task: String(task), expected, mode, reason, references, acIds });
    const receipt = coordinationRecord('return', hash([this.subject, requestKey]));
    const result = await this.run(`BEGIN;
      ${GRANT}
      LET $t = SELECT * FROM ONLY $task;
      ${SCOPE}
      ${NO_OWNER_GATE}
      LET $prior = SELECT * FROM ONLY $receipt;
      IF $prior != NONE {
        IF $prior.digest != $digest { THROW 'coordination idempotency conflict' };
        RETURN $prior;
      } ELSE {
        IF $t.version != $expected OR $t.state != 'review' OR $t.dispatch_attempt != NONE OR
          ($t.current_employee != NONE AND ($t.lease_expires_at ?? 0) > time::unix(time::now())) {
          THROW 'coordination task conflict'
        };
        UPDATE lane_note SET state = 'removed', updated_at = time::now() WHERE source_task = $task AND state = 'proposed' AND phase = 'execute';
        LET $sid = SELECT VALUE <string>record::id(id) FROM audit WHERE task = $task AND action = 'submit' ORDER BY at DESC LIMIT 1;
        LET $proposal_rows = SELECT * FROM task WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
        UPDATE task SET state = 'void', version += 1 WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
        FOR $c IN $proposal_rows {
          CREATE audit CONTENT { task: $c.id, actor: $subject, action: 'proposal_voided', evidence: '提交被退回，提议任务作废', version: $c.version + 1, at: time::now() };
        };
        LET $next = UPDATE ONLY $task SET state = 'ready', current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE,
          previous_employee = NONE, handover = NONE, version = $t.version + 1 RETURN AFTER;
        UPDATE employee SET active_task = NONE WHERE active_task = $task;
        LET $created = CREATE ONLY $receipt CONTENT { kind: 'coordination_return', task: $task, subject: $subject,
          digest: $digest, at: time::now(),
          result: { taskId: record::id($task), mode: $mode, reason: $reason, references: $references, acIds: $ac_ids,
            beforeVersion: $t.version, afterVersion: $next.version, beforeState: $t.state, afterState: $next.state } } RETURN AFTER;
        CREATE audit CONTENT { task: $task, actor: $subject, action: 'return', evidence: $evidence,
          version: $next.version, at: time::now(), phase: 'review' };
        RETURN $created;
      };
      COMMIT;`, {
      task, expected, mode, reason, references, ac_ids: acIds, digest, receipt,
      evidence: `协调席 ${this.subject} 退回${mode === 'supplement' ? '补证' : '返工'}：${reason}${references.length ? `\n引用：${references.join('；')}` : ''}${acIds.length ? `\n验收条目：${acIds.join('、')}` : ''}`,
    });
    return (result.result ?? {}) as Record<string, unknown>;
  }

  /**
   * 授权范围内一张工单的只读明细：进度字段、最近报告（submit/checkpoint/block 审计正文）与不可变交卷证据
   * （acceptance_evidence 行：sha、核验、来源、版本）及解阻记录。另含 decisions：从真实 return/accept/owner_approve
   * 审计提取的有界脱敏裁决摘要（QA 退回/验收正文、actor/action/at/version/来源；协调席返工不是独立 QA，
   * 历史行不替代当前状态，无正文为 unknown）。范围外拒绝。
   */
  /**
   * v0.13.157（AC-M1）：本任务租约所在节点的实际可信健康摘要。
   * 只读该任务自己的 lease_node；未记录/字段缺失一律 null 或 unknown，不报 0，不输出原始日志。
   */
  private async runnerHealthOf(leaseNode: string | null): Promise<Record<string, unknown>> {
    if (!leaseNode) {
      return {
        state: 'unknown', source: 'node_release+runner_telemetry+runner_drain', node: null,
        version: null, sha: null, drain: null, lastSwitchAt: null, scopeRejected: null,
        observedAt: null, freshnessSeconds: null, notes: ['任务没有可信的 lease_node 记录'],
      };
    }
    try {
      const [nodeRows, drainRows, telemetryRows] = await this.db.query<
        [Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>]
      >(`
        SELECT id, version, sha, seen_at FROM node_release WHERE id = $node LIMIT 1;
        SELECT drain, reason, at, version, sha FROM company_meta WHERE kind = 'runner_drain' AND node = $node LIMIT 1;
        SELECT at, metrics FROM company_meta WHERE kind = 'runner_telemetry' AND node = $node LIMIT 1;
      `, { node: new RecordId('node_release', leaseNode) });
      const node = nodeRows?.[0];
      const drainRow = drainRows?.[0];
      const telemetry = telemetryRows?.[0];
      const metrics = telemetry?.metrics && typeof telemetry.metrics === 'object'
        ? telemetry.metrics as Record<string, unknown> : {};
      const dispatch = metrics.dispatch && typeof metrics.dispatch === 'object'
        ? metrics.dispatch as Record<string, unknown> : {};
      const rawRejected = dispatch.scopeRejected && typeof dispatch.scopeRejected === 'object'
        ? dispatch.scopeRejected as Record<string, unknown> : undefined;
      const isoFromNumber = (value: unknown): string | null =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
      const version = typeof node?.version === 'string' ? node.version
        : typeof drainRow?.version === 'string' ? drainRow.version
        : typeof dispatch.version === 'string' ? dispatch.version : null;
      const sha = typeof node?.sha === 'string' ? node.sha
        : typeof drainRow?.sha === 'string' ? drainRow.sha : null;
      const observedAt = isoFromNumber(
        typeof telemetry?.at === 'string' ? Date.parse(telemetry.at) : telemetry?.at
      ) ?? isoFromNumber(node?.seen_at) ?? isoFromNumber(drainRow?.at);
      const observedMs = observedAt ? Date.parse(observedAt) : null;
      const known = version !== null || sha !== null || drainRow !== undefined || telemetry !== undefined;
      return {
        state: known ? 'ok' : 'unknown',
        source: 'node_release+runner_telemetry+runner_drain',
        node: leaseNode,
        version, sha,
        drain: drainRow ? {
          active: drainRow.drain === true,
          ...(typeof drainRow.reason === 'string' ? { reason: drainRow.reason.slice(0, 120) } : {}),
          at: isoFromNumber(typeof drainRow.at === 'string' ? Date.parse(drainRow.at) : drainRow.at),
        } : null,
        lastSwitchAt: isoFromNumber(dispatch.startedAt),
        scopeRejected: rawRejected ? {
          windowMinutes: typeof rawRejected.windowMinutes === 'number' ? rawRejected.windowMinutes : null,
          count: typeof rawRejected.count === 'number' ? rawRejected.count : null,
          firstAt: isoFromNumber(rawRejected.firstAt),
          lastAt: isoFromNumber(rawRejected.lastAt),
          observedFrom: isoFromNumber(rawRejected.observedFrom),
        } : null,
        observedAt,
        freshnessSeconds: observedMs === null ? null : Math.max(0, Math.round((Date.now() - observedMs) / 1000)),
        ...(known ? {} : { notes: ['该节点尚无实际可信记录，未知不报 0'] }),
      };
    } catch {
      return {
        state: 'unknown', source: 'node_release+runner_telemetry+runner_drain', node: leaseNode,
        version: null, sha: null, drain: null, lastSwitchAt: null, scopeRejected: null,
        observedAt: null, freshnessSeconds: null, notes: ['节点健康读取失败，不按 0 处理'],
      };
    }
  }

  async detail(taskId: string): Promise<Record<string, unknown>> {
    const task = new RecordId('task', key(String(taskId ?? '').replace(/^task:/, ''), 'taskId'));
    const g = await this.grant();
    const row = await this.db.select<Record<string, unknown>>(task);
    if (!row || !g.roles.includes(String(row.executor_role ?? '')) ||
      (!g.tasks.includes(String(task.id)) && !g.projects.includes(keyOf(row.project) ?? ''))) {
      throw new CompanyError('forbidden', '任务不在协调范围');
    }
    const [reports, evidence, costRows, resolutionRows, historyRows, liveRows, decisionRows] = await this.db.query<[
      Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>,
      Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>,
      Array<Record<string, unknown>>
    ]>(`
      SELECT id, action, actor, version, at, string::slice(evidence ?? '', 0, 4000) AS evidence,
        report_reference
        FROM audit WHERE task = $task AND action IN ['submit', 'checkpoint', 'block'] ORDER BY at DESC LIMIT 20;
      SELECT id, ac_id, kind, sha, environment, attempt, evidence_type, source, verified, verifier, actor, at,
        criteria_version, task_version, digest
        FROM acceptance_evidence WHERE task = $task ORDER BY at DESC LIMIT 50;
      SELECT cost, at FROM task_cost WHERE task = $task LIMIT 1;
      SELECT reason FROM company_meta WHERE kind = 'coordination_resolution' AND task = $task ORDER BY at;
      SELECT action FROM audit WHERE task = $task AND action IN ['return', 'block'];
      SELECT id, employee, activity.lastActivityAt AS last_at, activity.state AS state,
        activity.toolsCompleted AS tools, activity.tool AS tool, activity.checklist AS checklist
        FROM agent_activity WHERE task = $task AND expires_at > time::now() ORDER BY activity.lastActivityAt DESC LIMIT 1;
      SELECT id, action, actor, version, at, string::slice(evidence ?? '', 0, 4000) AS evidence
        FROM audit WHERE task = $task AND action IN ['return', 'accept', 'owner_approve'] ORDER BY at DESC, id DESC LIMIT 20;
    `, { task });
    const costRow = costRows?.[0];
    const cost = costRow?.cost && typeof costRow.cost === 'object' ? costRow.cost as Record<string, unknown> : undefined;
    const recordedRequests = cost?.requestSummary && typeof cost.requestSummary === 'object' ? cost.requestSummary : undefined;
    const leaseNode = typeof row.lease_node === 'string' && row.lease_node ? row.lease_node : null;
    return {
      task: {
        id: recordText(row.id), title: String(row.title ?? ''), state: String(row.state ?? ''), version: Number(row.version),
        leaseNode,
        project: keyOf(row.project), executorRole: String(row.executor_role ?? ''), reviewerRole: String(row.reviewer_role ?? ''),
        code: (row.work_intent as { kind?: string } | undefined)?.kind === 'code',
        currentEmployee: keyOf(row.current_employee) ?? null,
        leaseExpiresAt: typeof row.lease_expires_at === 'number' ? row.lease_expires_at : null,
        submittedBy: keyOf(row.submitted_by) ?? null, acceptedBy: keyOf(row.accepted_by) ?? null,
        experimentTag: typeof row.experiment_tag === 'string' ? row.experiment_tag : null,
        model: typeof row.model === 'string' ? row.model : null,
        context_pack_baseline_task_id: keyOf(row.context_pack_baseline_task) ?? null,
        task_cost: costRows?.[0]?.cost && typeof costRows[0].cost === 'object' ? costRows[0].cost : null,
        elapsed_seconds: costRows?.[0]?.cost && typeof costRows[0].cost === 'object'
          && typeof (costRows[0].cost as Record<string, unknown>).elapsedSeconds === 'number'
          ? (costRows[0].cost as Record<string, unknown>).elapsedSeconds : null,
        rework_count: historyRows?.filter(item => item.action === 'return').length ?? 0,
        blocked_count: historyRows?.filter(item => item.action === 'block').length ?? 0,
        block_reasons: Object.fromEntries((resolutionRows ?? []).map(item => [String(item.reason ?? 'unknown'),
          (resolutionRows ?? []).filter(other => String(other.reason ?? 'unknown') === String(item.reason ?? 'unknown')).length])),
        activity: (liveRows ?? []).flatMap(item => {
          const fact = coordinationLiveOf(String(task.id), item);
          return fact ? [meta(fact)] : [];
        })[0] ?? null,
        context_pack_hash: typeof row.context_pack_hash === 'string'
          ? row.context_pack_hash
          : typeof row.context === 'string' ? createHash('sha256').update(row.context).digest('hex') : null,
        context_pack_baseline_hash: typeof row.context_pack_baseline_hash === 'string' ? row.context_pack_baseline_hash : null,
        context_pack_match: typeof row.context_pack_hash === 'string' && typeof row.context_pack_baseline_hash === 'string'
          ? row.context_pack_hash === row.context_pack_baseline_hash : null,
      },
      reports: (reports ?? []).map((item) => {
        const body = textOf(item.evidence);
        // v0.13.157：报告引用只投影已校验的 url/sha（reportReferenceViewOf 对任意形状 fail-closed）；
        // 只在本次 submit/审计行真的带引用时出现，旧交卷没有该字段。
        const report = reportReferenceViewOf(item.report_reference);
        return { id: recordText(item.id), action: String(item.action ?? ''), actor: keyOf(item.actor) ?? '',
          version: typeof item.version === 'number' ? item.version : null, at: isoOf(item.at),
          ...(body === undefined ? {} : { text: body }),
          ...(report ? { report } : {}) };
      }),
      evidence: (evidence ?? []).map((item) => ({
        id: recordText(item.id), acId: String(item.ac_id ?? ''), kind: String(item.kind ?? ''), sha: String(item.sha ?? ''),
        environment: item.environment ?? null, attempt: item.attempt ?? null, evidenceType: String(item.evidence_type ?? ''),
        source: item.source ?? null, verified: item.verified === true, verifier: String(item.verifier ?? ''),
        actor: String(item.actor ?? ''), at: isoOf(item.at), criteriaVersion: item.criteria_version ?? null,
        taskVersion: item.task_version ?? null, digest: String(item.digest ?? ''),
      })),
      /** v0.13.157：本任务真实 Magpie 请求的有界脱敏摘要（来自 task_cost 的受信 session 记录；未记录为 unknown，不报 0）。 */
      magpie_requests: recordedRequests ?? {
        state: 'unknown', source: 'magpie-requests', observedAt: null,
        window: { period: '30d', from: null, to: null },
        pagination: { offset: 0, limit: 20, matched: 0, returned: 0 },
        rows: [],
        totals: { requests: 0, failed: null, unpriced: null, input: null, output: null, cacheRead: null, cacheWrite: null, pricedCostUsd: null },
        complete: null, notes: ['该任务尚未记录 Magpie 逐请求摘要；缺失数据不能当作 0'],
      },
      /** v0.13.157：本任务租约节点的实际可信健康摘要（不扩大节点可见范围，不输出原始日志）。 */
      runner_health: await this.runnerHealthOf(leaseNode),
      /** 真实 return/accept/owner_approve 审计的有界脱敏裁决摘要（最多 5 条，最新在前）。 */
      decisions: coordinationDecisionsOf(row, decisionRows ?? []),
      resolutions: await readCoordinationResolutions(this.db, task),
    };
  }
}

/**
 * 快照的读取范围：老板视图读全公司（省略 projects）或所选项目，范围写在快照的 scope 中；
 * 协调身份视图只读授权范围。
 */
export type CoordinationView = { kind: 'owner'; projects?: string[] } | { kind: 'grant'; grant: CoordinationGrant };

/**
 * 只读快照：一条语句取出任务、其流转与验收审计、未过期的运行时活动，正文只为每个任务的最新自报读取，
 * 然后交给同一纯投影。与对全部事实的完整重放结果一致（见 fork 测试）。
 */
export async function readCoordinationSnapshot(db: Surreal, view: CoordinationView, now = Date.now()): Promise<CoordinationSnapshot> {
  const grant = view.kind === 'grant' ? view.grant : undefined;
  const ownerProjects = view.kind === 'owner' ? view.projects : undefined;
  if (ownerProjects !== undefined && ownerProjects.length === 0) throw new CompanyError('invalid', 'projects 不能为空');
  const scope: CoordinationScope = grant
    ? { kind: 'grant', projects: grant.projects, tasks: grant.tasks, roles: grant.roles }
    : { kind: 'owner', projects: ownerProjects ?? 'all' };
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(`
    SELECT ${COORDINATION_TASK_FIELDS},
      (SELECT id, action, actor, version, at, reason FROM audit WHERE task = $parent.id AND action IN $event_actions) AS events,
      (SELECT ${COORDINATION_LIVE_FIELDS} FROM agent_activity WHERE task = $parent.id AND expires_at > $now) AS live
    FROM task WHERE state != 'void' AND (
      ($owner = true AND ($all_projects = true OR project IN $owner_projects))
      OR ($owner = false AND executor_role IN $roles AND (record::id(id) IN $tasks_scope OR project IN $projects))
    );`, {
    owner: view.kind === 'owner', all_projects: view.kind === 'owner' && ownerProjects === undefined,
    owner_projects: (ownerProjects ?? []).map(project => new RecordId('project', project)),
    roles: grant?.roles ?? [], tasks_scope: grant?.tasks ?? [],
    projects: (grant?.projects ?? []).map(project => new RecordId('project', project)),
    event_actions: EVENT_ACTIONS, now: new Date(now),
  });
  const tasks: CoordinationTask[] = [];
  const facts: CoordinationFact[] = [];
  const records = new Map<string, unknown>();
  for (const row of rows ?? []) {
    const task = coordinationTaskOf(row);
    tasks.push(task);
    for (const event of (Array.isArray(row.events) ? row.events : []) as Array<Record<string, unknown>>) {
      const fact = coordinationFactOf(task.id, event);
      facts.push(fact);
      records.set(fact.id, event.id);
    }
    for (const live of (Array.isArray(row.live) ? row.live : []) as Array<Record<string, unknown>>) {
      const fact = coordinationLiveOf(task.id, live);
      if (fact !== null) facts.push(fact);
    }
  }
  // 正文只为每个任务的最新自报读取；选中的记录与投影使用同一规则。
  const reports = selfReportIds(tasks, facts).flatMap(id => records.has(id) ? [records.get(id)] : []);
  if (reports.length > 0) {
    const [bodies] = await db.query<[Array<Record<string, unknown>>]>(
      "SELECT id, string::slice(evidence ?? '', 0, 10000) AS evidence FROM $ids;", { ids: reports });
    const byId = new Map((bodies ?? []).map(row => [recordText(row.id), row.evidence] as const));
    for (const fact of facts) {
      const body = textOf(byId.get(fact.id));
      if (body !== undefined) fact.text = body;
    }
  }
  const projected = buildCoordinationSnapshot(tasks, facts, now, scope);
  // Cost and blocker attribution are additive reads on existing task_cost/audit records.
  // Missing rows remain explicit null/empty rather than being inferred as zero.
  if (tasks.length > 0) {
    const taskRecords = tasks.map(item => new RecordId('task', item.id));
    const [costRows, resolutionRows] = await db.query<[
      Array<Record<string, unknown>>, Array<Record<string, unknown>>
    ]>(`
      SELECT task, cost FROM task_cost WHERE task IN $task_records;
      SELECT task, reason FROM company_meta WHERE kind = 'coordination_resolution' AND task IN $task_records;
    `, { task_records: taskRecords });
    const rowsById = new Map(projected.tasks.map(row => [row.id, row]));
    for (const item of costRows ?? []) {
      const id = keyOf(item.task);
      const target = id ? rowsById.get(id) : undefined;
      const cost = item.cost && typeof item.cost === 'object' ? item.cost as Record<string, unknown> : undefined;
      if (target && cost) {
        target.task_cost = cost;
        target.elapsed_seconds = typeof cost.elapsedSeconds === 'number' ? cost.elapsedSeconds : null;
      }
    }
    for (const item of resolutionRows ?? []) {
      const id = keyOf(item.task);
      const reason = typeof item.reason === 'string' ? item.reason : 'unknown';
      const target = id ? rowsById.get(id) : undefined;
      if (target) target.block_reasons[reason] = (target.block_reasons[reason] ?? 0) + 1;
    }
    projected.cost_summary = summarizeCoordinationCosts(projected.tasks);
  }
  // Node telemetry is intentionally best-effort: coordination progress must remain
  // readable on older installs that predate node_release/runner telemetry.
  const nodes = new Map<string, CoordinationNode>();
  try {
    const [telemetryRows, releaseRows, drainRows] = await db.query<
      [Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>
    ]>(`
      SELECT node, runner, at, metrics FROM company_meta WHERE kind = 'runner_telemetry';
      SELECT id, host, platform, version, sha, seen_at, checked_at, last_status, last_error FROM node_release;
      SELECT node, runner, drain, reason, blocked_sessions, blocked_tasks, version, sha, at FROM company_meta WHERE kind = 'runner_drain';
    `);
    for (const row of telemetryRows ?? []) {
      const node = typeof row.node === 'string' ? row.node : '';
      if (!node) continue;
      const metrics = row.metrics && typeof row.metrics === 'object' ? row.metrics as Record<string, unknown> : {};
      const dispatch = metrics.dispatch && typeof metrics.dispatch === 'object'
        ? metrics.dispatch as Record<string, unknown> : {};
      const rawResources = dispatch.resources && typeof dispatch.resources === 'object'
        ? dispatch.resources as Record<string, unknown> : undefined;
      const resources = rawResources
        && Number.isFinite(rawResources.freeMemMb) && Number.isFinite(rawResources.freeDiskMb)
        && Number.isFinite(rawResources.minFreeMemMb) && Number.isFinite(rawResources.minFreeDiskMb)
        ? {
            freeMemMb: Number(rawResources.freeMemMb), freeDiskMb: Number(rawResources.freeDiskMb),
            minFreeMemMb: Number(rawResources.minFreeMemMb), minFreeDiskMb: Number(rawResources.minFreeDiskMb),
            ...(rawResources.memoryPressure === 1 || rawResources.memoryPressure === 2 || rawResources.memoryPressure === 4
              ? { memoryPressure: rawResources.memoryPressure } : {}),
          } satisfies CoordinationResourceObservation : undefined;
      nodes.set(node, {
        node, runner: typeof row.runner === 'string' ? row.runner : undefined,
        seenAt: null, checkedAt: null, dispatchAt: isoOf(dispatch.at),
        skipped: typeof dispatch.skipped === 'string' ? dispatch.skipped : null,
        ...(resources ? { resources } : {}),
        ...(isoOf(row.at) ? { seenAt: isoOf(row.at) } : {}),
        version: typeof dispatch.version === 'string' ? dispatch.version : undefined,
        versionLag: false,
      });
    }
    for (const row of drainRows ?? []) {
      const node = typeof row.node === 'string' ? row.node : '';
      if (!node) continue;
      const prior = nodes.get(node) ?? { node, seenAt: null, checkedAt: null, skipped: null, dispatchAt: null, versionLag: false };
      const sessions = Array.isArray(row.blocked_sessions) ? row.blocked_sessions.filter((v): v is string => typeof v === 'string').slice(0, 100) : [];
      const tasks = Array.isArray(row.blocked_tasks) ? row.blocked_tasks.filter((v): v is string => typeof v === 'string').slice(0, 100) : [];
      nodes.set(node, {
        ...prior,
        runner: typeof row.runner === 'string' ? row.runner : prior.runner,
        drain: {
          active: row.drain === true,
          ...(typeof row.reason === 'string' ? { reason: row.reason.slice(0, 120) } : {}),
          blockedSessions: sessions, blockedTasks: tasks, at: isoOf(row.at),
          ...(typeof row.version === 'string' ? { version: row.version } : {}),
          ...(typeof row.sha === 'string' ? { sha: row.sha } : {}),
        },
      });
    }
    for (const row of releaseRows ?? []) {
      const node = keyOf(row.id) ?? '';
      if (!node) continue;
      const prior = nodes.get(node) ?? { node, seenAt: null, checkedAt: null, skipped: null, dispatchAt: null, versionLag: false };
      // Older runtimes do not write dispatch telemetry. If their durable updater status
      // records a resource skip, surface only the bounded reason, never raw error text.
      const statusText = typeof row.last_status === 'string' ? row.last_status : '';
      const errorText = typeof row.last_error === 'string' ? row.last_error : '';
      const releaseSkip = /\bskipped?\s*[:=]\s*([a-z][a-z0-9_-]*)/i.exec(statusText + ' ' + errorText)?.[1] ?? null;
      nodes.set(node, {
        ...prior,
        host: typeof row.host === 'string' ? row.host : prior.host,
        platform: typeof row.platform === 'string' ? row.platform : prior.platform,
        version: typeof row.version === 'string' ? row.version : prior.version,
        skipped: prior.skipped ?? releaseSkip,
        seenAt: isoOf(row.seen_at) || prior.seenAt,
        checkedAt: isoOf(row.checked_at) || prior.checkedAt,
      });
    }
  } catch {
    // Optional telemetry must never make the coordinator blind to task progress.
  }
  if (nodes.size === 0) return projected;
  const rank = (version: string | undefined): number[] => (version ?? '').replace(/^v/, '').split('.').map(Number);
  const newer = (a: string | undefined, b: string | undefined): boolean => {
    const aa = rank(a), bb = rank(b);
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const d = (aa[i] ?? 0) - (bb[i] ?? 0);
      if (d !== 0) return d > 0;
    }
    return false;
  };
  const all = [...nodes.values()];
  const newest = all.reduce<string | undefined>((best, node) => newer(node.version, best) ? node.version : best, undefined);
  // Compare against the running coordinator release, not only the oldest/only node.
  // A single stale node must still be reported as lagging after a rollout.
  const target = typeof targetReleaseVersion === 'string' ? targetReleaseVersion : newest;
  return { ...projected, nodes: all.map(node => ({
    ...node,
    versionLag: !!target && !!node.version && newer(target, node.version),
  })) };
}

export async function readCoordinationResolutions(db: Surreal, task: RecordId): Promise<CoordinationResolution[]> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(`
    SELECT * FROM company_meta WHERE kind = 'coordination_resolution' AND task = $task ORDER BY at;`, { task });
  return (rows ?? []).map(resolutionOf);
}

/** 老板视图：全部签发主体的当前席位与交接（只读，时间为 ISO）。 */
export async function readCoordinationSeats(db: Surreal): Promise<CoordinationSeat[]> {
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(
    "SELECT * FROM company_meta WHERE kind = 'coordination_seat' ORDER BY at DESC;");
  return (rows ?? []).map(seatOf);
}
