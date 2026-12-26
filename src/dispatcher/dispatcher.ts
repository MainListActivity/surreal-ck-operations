import { maintenanceDue, tickStep } from '../runner/tick-step.ts';
import { dotLaneAdmits, DOT_TYPE } from '../dot-lane.ts';
import { inWorkHours, workHoursText } from '../work-hours.ts';
import { providerRetryBlock, unavailableProviderMessage } from './provider-failover.ts';

const isProviderOutage = (error: string): boolean => EXHAUSTED_PATTERN.test(error) || unavailableProviderMessage(error);
import { orderWork, schedulingDecision, type SchedulingFact } from './scheduling.ts';
import { createHash, randomUUID } from 'node:crypto';
import { FACTORY_PROVIDER, FACTORY_WAIT_LIMIT, factoryFirst, factoryQueue, leaveFactoryQueue, preferredWaitText } from './provider-order.ts';
import { employeeTier, managedModel, taskTier } from "../model-routing/policy.ts";
import {
  groupModel, isCoordinationPinnedModel, isGroupModel, SCK_PINNED_MODEL_ENV, taskPinnedModel,
} from "../model-routing/magpie-contract.ts";
import type { OwnerDesk } from '../owner.ts';
import { LaneNoteStore } from '../lane-notes.ts';
import { OutboundMessageStore, renderDispatchBody, renderMessage, type MessageStep, type OutboundMessage } from '../outbound-messages.ts';
import { dispatchText } from '../outbound-render.ts';
import type { CompanyConfig, EmployeeDef, EmployeeInst, ProviderHealth, SessionTaskFacts, SupervisedTask, Workforce } from '../workforce.ts';
import { effectiveWeight, weightedOrder } from '../workforce.ts';
import { byLanePreference, dispatchReason, laneChoiceText, lanePreferenceFor, laneRank, type LanePreference } from './lane-preference.ts';
import type { ClaimResult, WorktreeAssignment, ModelSlots, ProviderQuota, RetirementKind, Role, WriteScopeHolder } from '../contracts.ts';
import { REQUIRED_TRACKS, isDedicatedTrack } from '../core.ts';
import { MAINTENANCE_WORKSPACE, UNATTENDED_MODE, goneSceneError, isOpenRefused, workspaceTitleOf, type PaseoGateway, type PaseoWorkspaceInfo } from './paseo.ts';
import { latestFindings } from './brief.ts';
import type { PromptEnv } from './prompts.ts';
import { sweepWorktrees, type GitGateway } from './worktrees.ts';
import { isActivationRefused } from '../runner/activation-refused.ts';
import { agingLevel, agingText, localDate, renderBrief, type RoleCapacity } from '../owner-brief.ts';
import type { ReclaimResult } from './worktree-registry.ts';
import type { ReclaimTrigger } from './worktree-reclaim.ts';
import type { JevClient } from './jev.ts';
import { continuitySession, finishedSessions, reclaimIdleSessions } from './idle-sessions.ts';
import { observeRuntimeIdle, reclaimMemoryLru } from './memory-lru.ts';
import { memoryBlocked, resourceBlocks, type HostResources } from './host.ts';
import type { ArtifactTrigger } from './artifact-reclaim.ts';
import type { ArtifactReclaimResult } from './artifact-sweeper.ts';
import { summarizeReclaim } from './artifact-sweeper.ts';
import { isRetireRefused } from '../retirement.ts';
import { isRepoLockError } from '../core-errors.ts';
import { BLOCK_TEXT, dispatchNoticeText, evaluateDispatch, globalBlock, repoName, reviewPlanOf, type BlockCode, type DispatchPhase, type DispatchVerdict, type EvaluatedEntry, type GlobalBlock, type WorkflowState } from './dispatch-blocked.ts';
export type { BlockCode, DispatchPhase, DispatchVerdict } from './dispatch-blocked.ts';
import type { BoardEmployeeView, BoardNextEntry, BoardPhase, BoardQueueItem, BoardView } from '../board.ts';
import type { LeaseTurnActivity } from '../runner/contracts.ts';

/**
 * Weight factor for a prior hand of a review task (SYS-DISP IR01): they claimed execute but never wrote code with
 * decisive evidence, so their review is still independent and eligible — at a demoted weight, exactly the pre-SYS-DISP
 * rule. Only a prior submitter on the task itself excludes them outright (prior_submitter).
 */
export const PRIOR_HAND_WEIGHT_FACTOR = 0.15;

/**
 * Deterministic order for an all-managed pool: the least recently woken instance first. A prior hand goes last, the same demotion
 * the weighted pick applies — never out of the pool, just after every fresh session. A session without a recorded wake sorts last:
 * nothing says it is the stalest. The caller passes `hands` for a review only; the execute path has no exclusion set.
 */
export function managedRecencyOrder<T extends { id: string; lastWakeAt?: number }>(items: readonly T[], hands?: ReadonlySet<string>): T[] {
  return [...items].sort((a, b) =>
    Number(hands?.has(a.id) ?? false) - Number(hands?.has(b.id) ?? false) ||
    (a.lastWakeAt ?? Number.MAX_SAFE_INTEGER) - (b.lastWakeAt ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id));
}

/** Provider error text that means the subscription is out of budget or rate limited, not that the session is broken. */
export const EXHAUSTED_PATTERN = /usage cap reached|out of credits|add credits|credit balance|usage balance|balance exhausted|payment required|quota|usage limit|rate.?limit|too many requests|\b402\b|\b429\b|limit reached|insufficient|billing|exceeded your|try again (in|later)|model_usage_exhausted|usage_exhausted|credits exhausted|out of usage|at capacity/i;
const LEASE_SECONDS = 600;
const LOG_TAIL_ENTRIES = 60;
// Task-level cooldown after a claim denial; a version bump re-arms the task.
const CLAIM_DENY_COOLDOWN_MS = 5 * 60_000;
/** A failed in-place reload is retried on this interval, not on every poll. */
const RELOAD_RETRY_SECONDS = 300;
/** A closed session holding work is resumed on this interval; until CLOSED_GRACE_SECONDS it is unknown, never down. */
const CLOSED_RELOAD_RETRY_SECONDS = 60;
const CLOSED_GRACE_SECONDS = 600;
/** A busy holder past stallMinutes keeps its turn while its timeline tail moved within this window. */
const ACTIVITY_WINDOW_SECONDS = 20 * 60;
/** Timeline activity extends a stalled busy holder up to this many stallMinutes without a checkpoint. */
const STALL_ACTIVITY_CAP = 3;
/** Two or more consecutive quota failures on the current holder, or an unknown reset, is persistent: a owner decision. */
const PERSISTENT_QUOTA_FAILURES = 2;
/** Pass-wide capacity gates and unknown state are not evidence that an owner todo is resolved. */
const GLOBAL_KEEP = new Set<BlockCode>(['paused', 'budget', 'resources', 'memory_pressure', 'disk_space', 'max_running', 'unknown']);
/** Grace after a confirmed spawn-without-bind before reclaiming a lease with no runtime turn. */
export const UNBOUND_LEASE_GRACE_SECONDS = 5 * 60;
/** Grace before reclaiming a task whose employee record/binding disappeared and no heartbeat remains. */
export const GHOST_LEASE_GRACE_SECONDS = 5 * 60;
/** SYS03 AC04: holder notices delivered per pass, so a long backlog cannot turn one tick into hundreds of sends. */
const HOLDER_NOTICE_BATCH = 20;

/**
 * SYS03 AC04: the text a holder receives. Self-contained (task, episode, this attempt) and it points at the tool that
 * reads the newest decision, because the holder's own snapshot may predate it — the reminder itself is never the
 * authority on what happened to the episode.
 */
export const holderNoticeText = (notice: { taskId: string; episode: string; kind: string; text: string; deliveries: number; noticeKey: string }): string =>
  // 验收要求修订不是处置决定：持有人要读的是任务上下文里的修订正文，不是 disposition_status（那里不会有这次修订）。
  notice.kind === 'acceptance_amended'
    ? `【公司通知·验收要求修订】${notice.text}\n`
      + `任务 ${notice.taskId}，episode ${notice.episode}；这是第 ${notice.deliveries + 1} 次投递。\n`
      + `完整修订已追加到任务上下文：先 sck call read_task_text '{"taskId":"${notice.taskId}","field":"context"}' 读全文，按最新验收要求行事；`
      // JSON-escape the whole argument: noticeKey is opaque, and the text lands in a shell/JSON command line where a
      // raw control character would make the command unparsable. JSON.stringify keeps the argument valid JSON.
      + `读后用 sck call holder_notices '${JSON.stringify({ ids: [notice.noticeKey], ack: true })}' 回执。`
    : `【公司通知·${notice.kind}】${notice.text}\n`
      + `任务 ${notice.taskId}，episode ${notice.episode}；这是第 ${notice.deliveries + 1} 次投递。\n`
      + `你手上的状态可能已经过时：先用 sck call disposition_status '{"taskId":"${notice.taskId}"}' 读这个任务最新的处置与决定，`
      + `按最新决定行事，不要基于旧提醒重复动作。`;

/** `unknown`: the roster or pool has no observation for the session. It is never shown or treated as busy. */
export type InstState = 'busy' | 'idle' | 'sleeping' | 'down' | 'exhausted' | 'unknown';

// Provider admission (quota floors + health window) lives in src/provider-admission.ts so the FV06
// both readers of this pool read the exact same gate — the faces cannot drift.
import { availabilityOf, quotaBlockedProviders, sameSubscription, subscriptionPeers } from '../provider-admission.ts';
export { availabilityOf, quotaBlockedProviders };

/** Per role: how many enabled seats can take work right now (provider quota and health), and why the rest cannot. */
export function roleCapacity(defs: ReadonlyArray<Pick<EmployeeDef, 'role' | 'provider' | 'enabled' | 'quotaLimited'>>, quotaBlocked: ReadonlyMap<string, string>, health: ReadonlyMap<string, ProviderHealth>, now: number): RoleCapacity[] {
  const roles = new Map<string, RoleCapacity>();
  for (const def of defs.filter(d => d.enabled)) {
    const entry = roles.get(def.role) ?? { role: def.role, total: 0, usable: 0, down: [] };
    roles.set(def.role, entry); entry.total++;
    const h = health.get(def.provider);
    // A def exempt from quota gating keeps its seat usable even while the subscription is out.
    const why = def.quotaLimited === false ? undefined
      : quotaBlocked.get(def.provider) ?? (availabilityOf(h, now) === 'down' ? `额度耗尽或异常${h?.lastError ? `：${h.lastError.slice(0, 40)}` : ''}` : undefined);
    if (!why) entry.usable++;
    else if (!entry.down.some(d => d.startsWith(def.provider))) entry.down.push(`${def.provider} ${why}`);
  }
  return [...roles.values()].sort((a, b) => a.usable - b.usable || a.role.localeCompare(b.role));
}

/** Provider seat check: quota floor, health window, and the per-provider concurrency cap. */
export function providerCapacity(provider: string, providerMax: Record<string, number>, health: ReadonlyMap<string, ProviderHealth>, busyBy: ReadonlyMap<string, number>, now: number, quotaBlocked?: ReadonlyMap<string, string>, quotaExempt = false): boolean {
  const busy = busyBy.get(provider) ?? 0;
  // An exempt def opts out of the quota/health gates but never out of the seat cap: seats are
  // physical, and unbounded concurrency would starve every other def on the same provider.
  if (quotaExempt) return busy < (providerMax[provider] ?? 1);
  // Quota windows and exhaustion bill the subscription: any peer's block or cooldown cools them all.
  for (const peer of subscriptionPeers(provider))
    if (quotaBlocked?.has(peer) || availabilityOf(health.get(peer), now) === 'down') return false;
  const probing = subscriptionPeers(provider).some(peer => availabilityOf(health.get(peer), now) === 'probe');
  return probing ? busy === 0 : busy < (providerMax[provider] ?? 1);
}

/** A candidate's block: its stable code, the owner-facing text, and the recovery time (ISO 8601) when one is provable. */
type Block = [BlockCode, string, string?];
/** A dispatch-blocked episode becomes an owner notice after this long, or at once when no candidate can ever qualify. */
const BLOCK_NOTICE_MS = 5 * 60_000;

/** One row of the staffing preview: an instance that could be reused, or a def that could spawn. */
export interface StaffingEntry {
  kind: 'reuse' | 'spawn';
  /** inst.id for reuse, `spawn:<defId>` for spawn. */
  key: string;
  ref: string;
  role: string;
  provider: string;
  model?: string;
  def?: EmployeeDef;
  inst?: EmployeeInst;
  /** effectiveWeight — exactly what weightedOrder picks by. */
  weight: number;
  /** Share of this candidate's weight among all eligible candidates in the same role+home pool. */
  share: number;
  eligible: boolean;
  reason?: string;
  /** Machine code for `reason`; the dispatch-blocked evaluator groups and escalates by it. */
  code?: BlockCode;
  /** Recovery time of a quota block, ISO 8601. Absent when no time can be proven. */
  until?: string;
  /** Owner-facing annotation that does not block eligibility (for example a demoted prior hand). */
  note?: string;
}

export interface StaffingInput {
  providerAllowed?: (provider: string) => boolean;
  /** Internal planning pass: preserve static admission and quota, ignore temporary occupancy and provider preference. */
  qualificationOnly?: boolean;
  /** Global FIFO of work waiting for Factory; positions after three may use other providers. */
  factoryQueue?: ReadonlyMap<string, number>;
  /** The subscription work is reserved for; '' disables reservation entirely. Absent = FACTORY_PROVIDER. */
  preferredProvider?: string;
  /** 通道偏好（company_meta:config.lane_preference）：命中的任务只按偏好排顺序，不套用优先订阅的保留等待。 */
  lanePreference?: LanePreference;
  role: string;
  home: string;
  task?: SupervisedTask;
  /** Review work never goes to the submitter. */
  excludeSubmitter?: boolean;
  /** Review exclusion: the task's prior submitters never review their own delivery (hard rule). `hands` = earlier claimants for rework demotion. */
  exclusion?: ReviewExclusion;
  defs: EmployeeDef[];
  insts: EmployeeInst[];
  states: ReadonlyMap<string, InstState>;
  holding: ReadonlySet<string>;
  assigned?: ReadonlySet<string>;
  health: ReadonlyMap<string, ProviderHealth>;
  quotaBlocked: ReadonlyMap<string, string>;
  busyBy: ReadonlyMap<string, number>;
  providerMax: Record<string, number>;
  slots: ReadonlyMap<string, string>;
  /**
   * instId → the model the session is actually serving (Paseo's `ls -g`). Absent for a session
   * nobody observed: the pool then falls back to `inst.model`, which is only what the spawn asked
   * for and cannot see a model the provider switched under us.
   */
  runtimeModels?: ReadonlyMap<string, string>;
  opsRepo: string;
  sidecar: boolean;
  now: number;
  /**
   * 显式领域复用的事实：开关，以及“上一任务已结束”的会话任务集合。缺省或读取失败 = 不跨任务复用。
   * 复核（excludeSubmitter）永远不参与，空白域沿用原策略。
   */
  domainReuse?: DomainReuseFacts;
}

export interface DomainReuseFacts {
  enabled: boolean;
  /** Session task ids that are done/void: the only prior tasks a reusable session may hold. */
  finished: ReadonlySet<string>;
}

/** A def outside its working hours takes no new work (no spawn, no wake); a running turn is left alone. Judged in the Mac's local time. */
const offHours = (def: EmployeeDef): Block => ['off_hours', `${BLOCK_TEXT.off_hours}（${workHoursText(def.workHours)}）`];

// Empty/absent tracks accept every discipline; untracked tasks keep plain role matching.
// Required-track roles (REQUIRED_TRACKS, e.g. screenwriter) are stricter: their tasks must
// carry exactly the required track and the def must list it — empty tracks grants nothing.
// Dedicated tracks (「专属:<名>」, e.g. one specific Grok bot) pin work both ways: a def that
// lists any dedicated track only takes tasks addressed to one of its tracks, and a task
// addressed to a dedicated track only goes to a def of the executor role that lists it. Other
// roles (a reviewer role, a blocker owner) see a dedicated task as untracked.
export function trackOkFor(role: Role, task: Pick<SupervisedTask, 'discipline' | 'executorRole'> | undefined, tracks: string[] | undefined) {
  const required = REQUIRED_TRACKS[role];
  if (required !== undefined) return task?.discipline === required && (tracks ?? []).includes(required);
  const own = tracks ?? [];
  const discipline = typeof task?.discipline === 'string' ? task.discipline : undefined;
  const pinned = isDedicatedTrack(discipline) && task?.executorRole === role;
  if (own.some(isDedicatedTrack) || pinned) return discipline !== undefined && own.includes(discipline);
  if (isDedicatedTrack(discipline)) return true;
  return !discipline || !own.length || own.includes(discipline);
}

/** 通道偏好认的任务事实：工种、路线类型、执行岗位。 */
export function laneFacts(task: SupervisedTask | undefined): { discipline?: string; executorRole?: string; type?: string } | undefined {
  if (!task) return undefined;
  const type = task.row?.type;
  return { discipline: typeof task.discipline === 'string' ? task.discipline : undefined, executorRole: task.executorRole,
    type: typeof type === 'string' ? type : undefined };
}

export function factoryWorkKey(role: string, task: SupervisedTask, review = false): string {
  const phase = review ? 'review' : task.state === 'blocked' || role !== task.executorRole ? 'owner' : 'execute';
  return `${task.id}:${role}:${phase}`;
}

export function factoryConfigured(defs: readonly EmployeeDef[], role: string, task?: SupervisedTask, provider = FACTORY_PROVIDER): boolean {
  return defs.some(def => def.enabled && sameSubscription(def.provider, provider) && def.role === role && trackOkFor(role as Role,task,def.tracks));
}

/**
 * 显式领域复用判定：只有工程执行任务参与；任务域与项目都必须非空，且与这个会话登记的域/项目完全一致；
 * 该会话上一任务必须已经结束（done/void），上一阶段必须是执行；复核候选（excludeSubmitter）一律不参与。
 * 仓库/home 的过滤在 staffingPool 里先行完成，所以不同仓库的同域会话也不会匹配。
 */
export function domainReuseAllowed(p: Pick<StaffingInput, 'role' | 'task' | 'excludeSubmitter' | 'domainReuse'>, inst: EmployeeInst): boolean {
  if (!p.domainReuse?.enabled || p.excludeSubmitter || !p.task) return false;
  if (p.role !== 'engineering' || p.task.executorRole !== 'engineering') return false;
  const domain = typeof p.task.discipline === 'string' ? p.task.discipline.trim() : '';
  if (!domain || !p.task.projectId) return false;
  if (!inst.sessionTask || inst.sessionDomain !== domain || inst.sessionProject !== p.task.projectId) return false;
  if (inst.lastPhase !== 'execute') return false;
  return p.domainReuse.finished.has(inst.sessionTask);
}

/**
 * The role+home candidate pool, evaluated with the exact predicates the tick uses.
 * Eligible entries carry weight + normalized share; ineligible ones carry `reason`.
 * The dispatcher consumes this for picks; the roster surfaces it verbatim, so the
 * owner page always previews the same numbers dispatch would use.
 */
export function staffingPool(p: StaffingInput): StaffingEntry[] {
  const dotAllowed = (provider: string | undefined, def: EmployeeDef | undefined) =>
    (p.task?.row?.type !== DOT_TYPE || (p.task.dotRouteOpen === true && p.task.executorRole === 'engineering' && p.task.reviewerRole === 'owner')) &&
    dotLaneAdmits(provider, def, p.task?.row?.type, p.task?.row?.project?.id?.toString(), !!p.excludeSubmitter);
  const resolveSlot = (def: EmployeeDef): string | undefined =>
    (def.model ?? '').startsWith('auto:') ? p.slots.get(`${def.provider}:${(def.model ?? '').slice(5)}`) : (def.model || undefined);
  const ready = (inst: EmployeeInst) =>
    (p.states.get(inst.id) === 'idle' || p.states.get(inst.id) === 'sleeping') ||
    (p.states.get(inst.id) === 'exhausted' && availabilityOf(p.health.get(inst.provider ?? ''), p.now) === 'probe');
  /**
   * A provider in quota or health cooldown: the percent floor (no provable recovery time), or the health cooldown, which
   * ends at its recorded `until` (server seconds). Quota, never concurrency-full.
   */
  const quotaOf = (provider: string, exempt = false): Block | undefined => {
    if (exempt) return undefined;
    for (const peer of subscriptionPeers(provider)) {
      const floor = p.quotaBlocked.get(peer);
      if (floor) return ['quota', floor];
    }
    for (const peer of subscriptionPeers(provider)) {
      const health = p.health.get(peer);
      if (availabilityOf(health, p.now) !== 'down') continue;
      const until = new Date((health?.until ?? 0) * 1000).toISOString();
      return ['quota', `${BLOCK_TEXT.quota}，恢复时间 ${until}`, until];
    }
    return undefined;
  };
  /** A session that is not ready: unknown, quota-exhausted, or busy/abnormal. Each one is a different owner action. */
  const notReady = (state: InstState | undefined, provider: string): Block => {
    if (state === undefined || state === 'unknown') return ['unknown', BLOCK_TEXT.unknown];
    if (state === 'exhausted') return quotaOf(provider) ?? ['quota', `${BLOCK_TEXT.quota}，恢复时间未知`];
    return ['session_busy', BLOCK_TEXT.session_busy];
  };
  const currentModel = (inst: EmployeeInst): boolean => {
    const def = p.defs.find(d => d.id === inst.def);
    const served = p.runtimeModels?.get(inst.id) ?? inst.model;
    // Managed + coordination pin: the live session must already be on that allowlisted route (never reuse
    // group/sck-* onto a pinned task). Unpinned tasks keep the legacy "ignore Magpie-internal drift" rule,
    // but refuse a leftover pinned Flash seat so default group behavior is not contaminated.
    if (managedModel(def)) {
      if (!p.task) return true;
      const raw = p.task.row?.model;
      if (typeof raw === 'string' && raw.trim()) {
        const pinned = taskPinnedModel(p.task.row);
        // Poisoned / unknown pin: refuse every seat rather than falling back to group/sck-*.
        return !!pinned && !!served && served === pinned;
      }
      return !isCoordinationPinnedModel(served);
    }
    const target = def && resolveSlot(def);
    // What the provider serves wins over what the spawn asked for: a subscription can switch the
    // model under a live session, and dispatching into it would run work on a model nobody chose.
    // Unknown is unknown — neither "fine" nor "drifted" without evidence.
    return !target || !served || served === target;
  };
  const cap = (provider: string, exempt = false) => providerCapacity(provider, p.providerMax, p.health, p.busyBy, p.now, p.quotaBlocked, exempt);
  /**
   * Quota, probe and full concurrency are separate codes: owners act on them differently. A passed cooldown admits one trial
   * session; while it runs, the rest wait as probe_busy, which never carries a recovery time.
   */
  const capHit = (provider: string, exempt = false, managed = false): Block | undefined => {
    const retry = p.task && providerRetryBlock(p.task.row?.provider_failures, provider, p.excludeSubmitter ? 'review' : 'doing', p.now);
    if (retry) return ['provider_retry', retry.reason, retry.until];
    if (managed) return undefined; // Magpie owns model/account capacity; maxRunning guards the Mac.
    if (!exempt) {
      const quota = quotaOf(provider);
      if (quota) return quota;
      if (p.qualificationOnly) return undefined;
      if (subscriptionPeers(provider).some(peer => availabilityOf(p.health.get(peer), p.now) === 'probe')) {
        return (p.busyBy.get(provider) ?? 0) === 0 ? undefined : ['probe_busy', BLOCK_TEXT.probe_busy];
      }
    }
    if (p.qualificationOnly) return undefined;
    return cap(provider, exempt) ? undefined : ['provider_capacity', BLOCK_TEXT.provider_capacity];
  };
  // Track gating: a task with discipline X only routes to defs whose tracks list covers X.
  const trackOk = (task: SupervisedTask | undefined, tracks: string[] | undefined) =>
    trackOkFor(p.role as Role, task, tracks);
  const inWorkspace = (inst: EmployeeInst): boolean => {
    if (!p.task) return true; // Repository-wide preview, not a dispatch decision.
    if (inst.workspaceScope) return inst.workspaceScope === 'maintenance';
    // Legacy sessions only continue already assigned work; never move them mid-flight.
    return !p.sidecar || [p.task.currentEmployee, p.task.previousEmployee].includes(inst.id);
  };
  const entries: StaffingEntry[] = [];
  for (const inst of p.insts) {
    if (inst.role !== p.role || !dotAllowed(inst.provider, p.defs.find(d => d.id === inst.def))) continue;
    if ((inst.repoHome ?? inst.cwd ?? p.opsRepo) !== p.home) continue;
    if (!inWorkspace(inst)) continue;
    // A session serves one task, except an explicit same-project/same-domain continuation
    // whose previous task has ended; otherwise a session bound to another task (or none) is not a candidate.
    const sameTask = !p.task || inst.sessionTask === p.task.id;
    const domainReused = !sameTask && domainReuseAllowed(p, inst);
    if (p.task && !sameTask && !domainReused) continue;
    const def = p.defs.find(d => d.id === inst.def);
    // Prior-submitter exclusion comes first: a candidate that can never take the task must not be reported as merely busy.
    const hit: Block | undefined =
      (p.exclusion?.authors.has(inst.id) ? ['prior_submitter', BLOCK_TEXT.prior_submitter] : undefined) ??
      (p.excludeSubmitter && inst.id === p.task?.submittedBy ? ['prior_submitter', BLOCK_TEXT.prior_submitter] : undefined) ??
      ((inst.def && !def) || (def && !def.enabled) || p.providerAllowed?.(inst.provider ?? '') === false ? ['def_disabled', BLOCK_TEXT.def_disabled] : undefined) ??
      (def && !inWorkHours(def.workHours, new Date(p.now * 1000)) ? offHours(def) : undefined) ??
      (!p.qualificationOnly && !ready(inst) ? notReady(p.states.get(inst.id), inst.provider ?? '') : undefined) ??
      (!p.qualificationOnly && p.assigned?.has(inst.id) ? ['assigned', BLOCK_TEXT.assigned] : undefined) ??
      (!p.qualificationOnly && p.holding.has(inst.id) ? ['held', BLOCK_TEXT.held] : undefined) ??
      (!trackOk(p.task, def?.tracks) ? ['track_mismatch', BLOCK_TEXT.track_mismatch] : undefined) ??
      (!currentModel(inst) ? ['model_slot', BLOCK_TEXT.model_slot] : undefined) ??
      capHit(inst.provider ?? '', def?.quotaLimited === false, managedModel(def));
    // A prior hand (claim-only, never wrote code) stays eligible at a demoted weight: the pre-SYS-DISP review rule,
    // kept for ordinary tasks. A prior submitter on this task is still excluded (prior_submitter above).
    const priorHand = !hit && (p.exclusion?.hands.has(inst.id) ?? false);
    entries.push({ kind: 'reuse', key: inst.id, ref: inst.id, role: p.role,
      provider: inst.provider ?? '', model: inst.model ?? def?.model, def, inst,
      weight: (managedModel(def) ? 1 : effectiveWeight(def)) * (priorHand ? PRIOR_HAND_WEIGHT_FACTOR : 1),
      share: 0, eligible: !hit, reason: hit?.[1], code: hit?.[0], until: hit?.[2],
      note: priorHand ? '经手过本任务（未写码），降权兜底' : (domainReused ? '同项目同域复用上一任务的空闲会话' : undefined) });
  }
  for (const def of p.defs) {
    if (def.role !== p.role || !dotAllowed(def.provider, def)) continue;
    const resolved = resolveSlot(def);
    // A session waiting between turns is not using a seat: counting it would stall a role with few seats while its finished
    // sessions wait for review. maxRunning still bounds what actually runs on the host.
    const waiting = (i: EmployeeInst) => ['idle', 'sleeping'].includes(p.states.get(i.id) ?? '') && !p.holding.has(i.id) && !p.assigned?.has(i.id);
    const seats = p.insts.filter(i => i.def === def.id && (i.repoHome ?? i.cwd ?? p.opsRepo) === p.home &&
      inWorkspace(i) && !waiting(i)).length;
    const hit: Block | undefined =
      (!def.enabled || p.providerAllowed?.(def.provider) === false ? ['def_disabled', BLOCK_TEXT.def_disabled] : undefined) ??
      (!inWorkHours(def.workHours, new Date(p.now * 1000)) ? offHours(def) : undefined) ??
      (!trackOk(p.task, def.tracks) ? ['track_mismatch', BLOCK_TEXT.track_mismatch] : undefined) ??
      (resolved === undefined ? ['model_slot', BLOCK_TEXT.model_slot] : undefined) ??
      (!p.qualificationOnly && seats >= def.maxInstances ? ['seat_full', `编制席位已满（${seats}/${def.maxInstances} 个实例，仓库 ${repoName(p.home)}）`] : undefined) ??
      capHit(def.provider, def.quotaLimited === false, managedModel(def));
    entries.push({ kind: 'spawn', key: `spawn:${def.id}`, ref: def.id, role: p.role,
      provider: def.provider, model: resolved ?? def.model, def,
      weight: managedModel(def) ? 1 : effectiveWeight(def), share: 0, eligible: !hit, reason: hit?.[1], code: hit?.[0], until: hit?.[2] });
  }
  // 通道偏好只对执行工作生效；命中后这张任务不再为全公司的优先订阅保留等待，候选只按偏好排先后。
  const lane = p.excludeSubmitter ? undefined : lanePreferenceFor(p.lanePreference, p.role, laneFacts(p.task));
  if (lane) for (const entry of entries) {
    const rank = laneRank(entry.provider, lane);
    if (rank >= 0) entry.note = [entry.note, `通道偏好：${laneChoiceText(lane)}，排第 ${rank + 1} 位`].filter(Boolean).join('；');
  }
  const preferred = lane ? '' : p.preferredProvider ?? FACTORY_PROVIDER;
  const position = p.task ? p.factoryQueue?.get(factoryWorkKey(p.role,p.task,!!p.excludeSubmitter)) : undefined;
  const factoryOnly = !!preferred && !p.qualificationOnly &&
    (!p.task || !p.factoryQueue || (position !== undefined && position <= FACTORY_WAIT_LIMIT)) &&
    factoryConfigured(p.defs,p.role,p.task,preferred) &&
    subscriptionPeers(preferred).every(peer => availabilityOf(p.health.get(peer), p.now) === 'ok') &&
    staffingPool({...p,qualificationOnly:true}).some(entry=>sameSubscription(entry.provider,preferred) && entry.eligible);
  if(factoryOnly) for(const entry of entries) {
    if(sameSubscription(entry.provider,preferred) || !entry.eligible) continue;
    entry.eligible=false;
    entry.code='factory_wait';
    entry.reason=position === undefined ? preferredWaitText(preferred) : `${preferredWaitText(preferred)}（第 ${position}/${FACTORY_WAIT_LIMIT} 个保留等待名额）`;
  }
  if(!!preferred && !p.qualificationOnly && position!==undefined && position>FACTORY_WAIT_LIMIT && !quotaOf(preferred)) {
    for(const entry of entries) if(!sameSubscription(entry.provider,preferred) && entry.eligible) {
      entry.note=[entry.note,`优先订阅 ${preferred} 已保留 ${FACTORY_WAIT_LIMIT} 个等待项，本任务第 ${position} 项允许分流`].filter(Boolean).join('；');
    }
  }
  const total = entries.filter(e => e.eligible).reduce((s, e) => s + Math.max(0, e.weight), 0);
  for (const e of entries) e.share = e.eligible && total > 0 ? Math.max(0, e.weight) / total : 0;
  return entries;
}

/**
 * Same-role employees whose repository is not `home`. The pool never reads them (a hard repository filter, SYS-DISP R3), so a
 * verdict only states how many it left out.
 */
export function otherRepoCount(insts: readonly EmployeeInst[], role: string, home: string, opsRepo: string): number {
  return insts.filter(inst => inst.role === role && (inst.repoHome ?? inst.cwd ?? opsRepo) !== home).length;
}

/**
 * Review exclusion: a task's prior submitters never review it — nobody accepts their own
 * delivery — and a demoted weight for `hands`, who held an execute lease but never wrote code. Reviewing,
 * returning or accepting never makes someone an author (contributors.ts).
 */
export interface ReviewExclusion {
  /** Appears as actor of a submit audit row on this task: never reviews it. */
  authors: ReadonlySet<string>;
  /** Claimed execute but never submitted: eligible at PRIOR_HAND_WEIGHT_FACTOR. */
  hands: ReadonlySet<string>;
}

/** Shared audit-based exclusion lookup. Unknown history must never become an empty set. */
export async function readReviewExclusion(
  workforce: Pick<Workforce, 'contributors'>, task: SupervisedTask,
  log: (message: string) => void = () => {},
): Promise<ReviewExclusion | undefined> {
  try {
    const facts = await workforce.contributors(task.id);
    return { authors: new Set(facts.excluded), hands: new Set(facts.hands) };
  } catch (error) {
    log(`contributors read failed for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export interface ReviewStaffingPreview {
  taskId: string;
  title: string;
  purpose: 'review';
  role: string;
  home: string;
  /**
   * ready: a candidate can take the review now. blocked: no candidate qualifies, and entries say why (zero candidates are never
   * ready). history_unavailable: the author history could not be read, so every candidate reads as unknown.
   */
  status: 'ready' | 'blocked' | 'history_unavailable';
  entries: StaffingEntry[];
}

/** Task-scoped estimate; the public role/home pool stays independent of review exclusion. */
export async function reviewStaffingPreviews(
  tasks: readonly SupervisedTask[],
  base: Omit<StaffingInput, 'role' | 'home' | 'task' | 'excludeSubmitter' | 'exclusion'>,
  workforce: Pick<Workforce, 'contributors'>,
): Promise<ReviewStaffingPreview[]> {
  const previews: ReviewStaffingPreview[] = [];
  for (const task of tasks.filter(t => t.state === 'review' && t.reviewerRole !== 'owner' && !t.currentEmployee)) {
    const exclusion = await readReviewExclusion(workforce, task);
    const home = task.repoPath ?? base.opsRepo;
    const entries = staffingPool({ ...base, role: task.reviewerRole, home, task,
      excludeSubmitter: true, exclusion });
    previews.push({ taskId: task.id, title: task.title, purpose: 'review', role: task.reviewerRole, home,
      status: exclusion === undefined ? 'history_unavailable'
        : entries.some(entry => entry.eligible) ? 'ready' : 'blocked',
      entries: exclusion === undefined
        ? entries.map(e => ({ ...e, eligible: false, share: 0, code: 'unknown' as const, reason: BLOCK_TEXT.unknown }))
        : entries });
  }
  return previews;
}

export interface DispatcherDeps {
  providerAllowed?: (provider: string) => boolean;
  workforce: Workforce;
  owner: OwnerDesk;
  /** Outbound message store. Injected; defaults to a store over workforce's DB when absent. */
  messages?: OutboundMessageStore;
  paseo: PaseoGateway;
  env: PromptEnv;
  notify?: (title: string, text: string) => Promise<void>;
  log?: (message: string) => void;
  /** Randomness source for weighted picks; injectable for tests. */
  rand?: () => number;
  /** Jev System One decision model for notice triage; undefined sends every notice as it is. */
  jev?: JevClient;
  /** Legacy regex sweeper (pre-WT01). Prefer reclaimWorktrees when the managed registry is enabled. */
  git?: GitGateway;
  /**
   * WT02 ownership reclaim. Called bare on the existing 10-minute sweep cadence; called with
   * treeId+repo+trigger at event points (lease revoke/expire) to evaluate a single tree.
   * Undefined disables reclaim.
   */
  routineSweep?: { start(job: () => Promise<void>): void };
  reclaimWorktrees?: (input?: { trigger?: ReclaimTrigger; treeId?: string; repo?: string }) => Promise<ReclaimResult>;
  /** Remaining quota per provider (read from DB rows the Paseo plugin refreshes); feeds Jev staffing. */
  quota?: () => Promise<ProviderQuota[]>;
  /** Current "<provider>:<family>" → model id resolution for defs using `auto:<family>`; the Paseo plugin refreshes it. */
  models?: () => Promise<ModelSlots>;
  /**
   * The plugin sidecar. The dispatcher never hands credentials to agents: the bridge injects
   * comm env at spawn, claims tasks on the instance's behalf, and records the agentId↔instance binding.
   * Without it no employee session is started or woken (see assign).
   */
  sidecar: SidecarBridge;
  /**
   * Host free-resource probe (memory + disk in MB). When provided, ticks below the
   * configured floors skip the whole dispatch pass; absent or throwing = no gate.
   */
  hostResources?: () => HostResources;
  /**
   * Rewrites a live session's model to the one its definition asks for. A provider may switch the
   * model under a running subscription (Factory falls back to a cheaper model once the standard
   * allowance is spent); the session keeps its conversation and is never retired for that. Returns
   * true when the session now serves `model`. Undefined disables realignment: drift is then left
   * alone rather than turned into a retirement.
   */
  realignAgent?: (agentId: string, model: string) => Promise<boolean>;
  /**
   * System-initiated holder replacement: hands an execute-phase engineering task to a live engineer when the bound
   * holder's session is gone for good (the employee left, or the session is archived, quarantined, or parked in a
   * failure that cannot be restarted, or its repo no longer matches an explicit code-repo rebind). Returns true when the binding moved. Undefined disables the automatic successor:
   * the block then names the owner's takeover instead.
   */
  autoTakeover?: (input: { taskId: string; toEmployee: string; expectedVersion: number; reason: string }) => Promise<boolean>;
  /**
   * Terminal-task artifact reclaim (evidence/deliverables lifecycle). Bare call = periodic
   * normal-mode sweep; `{ targetFreeMb }` = pressure mode, oldest terminal work first until
   * the real free-disk probe reaches the target. Undefined disables artifact reclaim.
   */
  reclaimArtifacts?: (input?: { trigger?: ArtifactTrigger; targetFreeMb?: number; dryRun?: boolean; taskId?: string; emergency?: boolean }) =>
    Promise<ArtifactReclaimResult>;
}

/** Narrow seam the Paseo plugin's per-agent supervisor implements. */
export interface SidecarBridge {
  /** Environment for a fresh spawn: comm dir + key, never credentials. */
  env(inst: EmployeeInst): Record<string, string>;
  adopt?(insts: EmployeeInst[]): Promise<void>;
  /** A live launch binding in this plugin process; false after restart or detach. */
  canReuse(inst: EmployeeInst): boolean;
  /** Releases a session binding and all of its ops sessions. */
  detachAgent(agentId: string): void;
  /** Claims the task as the instance and stages claim.json; undefined = lost the race. */
  claim(inst: EmployeeInst, task: SupervisedTask): Promise<ClaimResult | undefined>;
  /** Why the last claim of this instance was denied (for example worktree_busy), until its next claim. */
  claimDenial(instId: string): string | undefined;
  maintainLease?(inst: EmployeeInst, taskId: string): Promise<boolean>;
  hasPendingResult?(instId: string, taskId: string, deliveryId?: string): boolean;
  /**
   * 本次租约（task + delivery + fence）里、当前那一轮的工具完成遥测；缺省或 undefined = 未知，
   * 既不能当成「还在干」，也不能当成「什么都没干」。
   */
  turnActivity?(instId: string, taskId: string): LeaseTurnActivity | undefined;
  /** Records the freshly spawned Paseo agentId for this instance. */
  readWorkspace?(inst: EmployeeInst, taskId?: string, project?: string): Promise<WorktreeAssignment | undefined>;
  releaseWorkspace?(inst: EmployeeInst): Promise<void>;
  bindAgent(instId: string, agentId: string): void;
  /**
   * 领域复用：把会话的任务归属改绑到本轮任务，使下一次 session_open 的模型用量归因跟随新任务。
   * 只改登记，不改凭证、租约或工作树写权。缺省时复用仍进行，但模型用量留在原任务名下。
   */
  setSessionTask?(instId: string, taskId: string): void;
  /** Absolute path of the instance's comm dir, for prompts (agents must not resolve env vars). */
  commDirFor(instId: string): string;
  /** Absolute path of the instance's scratch dir (temp clones/builds); spawn env alone is lost on resume. */
  scratchDirFor(instId: string): string;
  /** A spawn that succeeded but whose pre-claim is now orphaned. */
  releaseClaim(instId: string, taskId: string, reason: string): Promise<void>;
  /** Server-side lease was revoked: drop the local claim remnant so the instance can pick again. */
  dropLease?(instId: string, taskId?: string): void;
  /**
   * Adopted lease: re-establish the local claim (claim.json + channel proof) for a lease the
   * server already holds for this instance — it was assigned directly, so
   * no sidecar claim ran. Missing or failing = the wake still goes out but the channel may be cold.
   */
  adoptLease?(inst: EmployeeInst): Promise<void>;
  /**
   * FV06: bind a recovery read grant to the instance channel before a recovery wake. Refuses while an execution
   * lease is held; the grant stays issued/bound server-side and a later tick can retry.
   */
  adoptRecovery?(inst: EmployeeInst, grantId?: string): Promise<unknown>;
}

/**
 * Workspace anchor for task-less management dispatches (owner-attention, triage).
 * `task` anchors by task identity: its repoPath picks the candidate home and its id
 * drives readWorkspace project resolution. `home`+`project` anchor a goal directly
 * when no task exists yet (triage): `home` is the resolved repo the candidate pool,
 * spawn cwd and repoHome bind to, `project` is the project id readWorkspace resolves.
 */
interface DispatchAnchor { task?: SupervisedTask; home?: string; project?: string }
interface PreparedOutbound { body: string; message: OutboundMessage; workdir?: string }
/** Optional hooks around the only external Paseo actions (send/spawn), used by the owner-wake CAS. */
interface AssignHooks {
  /** Durable successor CAS before allocating its lease. */
  beforeClaim?: (inst: EmployeeInst) => Promise<void>;
  beforeExternal?: (inst: EmployeeInst, kind: 'send' | 'spawn') => Promise<void> | void;
  afterExternal?: (inst: EmployeeInst, kind: 'send' | 'spawn', agentId: string) => Promise<void> | void;
}

/** One live session as the latest pass saw it: the raw Paseo status and the state the tick acted on. */
export interface ObservedSession { agentId?: string; status: string; state: InstState }
export interface SessionSnapshot { at: number; sessions: ReadonlyMap<string, ObservedSession> }

/** One ready work item as the pass saw it. `readySince` is unix milliseconds, absent when no audit row says when it became ready. */
export interface ReadyItem { taskId: string; title: string; role: string; discipline?: string; readySince?: number }

/**
 * The owner's view of one pass (SYS-DISP R4). Verdicts, pools, review previews and the ready queue are read from the pass that
 * produced them, so the roster, the pulse and the daily brief agree with the dispatch decisions and with each other. `at` is the
 * instant the snapshot was taken (unix milliseconds; 0 before the first pass).
 */
export interface DispatchSnapshot {
  at: number;
  verdicts: DispatchVerdict[];
  pools: Array<{ role: string; home: string; entries: StaffingEntry[] }>;
  reviewPools: ReviewStaffingPreview[];
  ready: ReadyItem[];
  /** The owner board's queue and per-employee next rows (W2). Absent before the first pass that read its inputs. */
  board?: BoardView;
}

const emptySnapshot = (): DispatchSnapshot => ({ at: 0, verdicts: [], pools: [], reviewPools: [], ready: [] });

/** What a pass read before it decided. The snapshot is taken from these at the end of the tick, so every view shares them. */
export interface PassInputs {
  providerAllowed?: (provider: string) => boolean;
  now: number;
  cfg: CompanyConfig;
  defs: EmployeeDef[];
  insts: EmployeeInst[];
  states: Map<string, InstState>;
  health: Map<string, ProviderHealth>;
  quotaBlocked: Map<string, string>;
  tasks: SupervisedTask[];
  slots: Map<string, string>;
  /** instId → served model, from the same `paseo.list()` read the pass used. */
  runtimeModels?: Map<string, string>;
  /** taskId → why the effective policy contract no longer authorizes it, read once in this pass (SYS06 AC02/RB01). */
  factoryQueue?: Map<string, number>;
  /** Review exclusions this pass read for its queued review items; undefined for an item whose history could not be read. */
  exclusions?: Map<string, ReviewExclusion | undefined>;
  /** Instances this pass assigned work to. The board reads them as taken, as the dispatch loop did. */
  assigned?: ReadonlySet<string>;
  /** 显式领域复用的事实（同域空闲会话 + 上一任务已结束）；读取失败时缺省，等价于不跨任务复用。 */
  domainReuse?: DomainReuseFacts;
}

export interface TickReport {
  commands: number;
  revoked: string[];
  extended: string[];
  woke: Array<{ task: string; employee: string; spawned: boolean }>;
  retired: string[];
  /** Instances whose retirement the shared gate refused this tick (SYS-DISP R1): nothing was written for them; see the log. */
  refused?: string[];
  exhausted: string[];
  notices: string[];
  /** Jev decisions taken this tick, e.g. "triage:<goal>=quick", "release:<task>", "reroute:<task>". */
  decisions: string[];
  /** Terminal-task artifacts trimmed this tick (see report.skipped === 'resources'). */
  reclaimed?: { tasks: number; files: number; freedBytes: number; trigger: ArtifactTrigger; pressure: boolean };
  /** Sessions put back on their definition's model this tick (provider drift, or the def moved on). */
  realigned?: string[];
  /** Sessions restarted in place after their provider's quota window reopened (see PaseoGateway.reload). */
  recovered?: string[];
  /** FV06 recovery read grants woken this tick (grant ids only). */
  recovery?: string[];
  skipped?: 'paused' | 'budget' | 'resources' | 'scheduling-unavailable';
}

/**
 * The snapshot of one pass (SYS-DISP R4): staffing pools, review previews and the ready queue, evaluated from the inputs that pass
 * read and the verdicts it recorded. The tick builds it at the end of every pass; tests build it from their own inputs, so the
 * owner-facing answers are measured against the same function the tick uses.
 */
/** Where a snapshot reads its environment: the repository and sck binary a dispatch names, and each employee's comm dir when there is a sidecar. */
export interface SnapshotOpts {
  opsRepo: string;
  sidecar: boolean;
  sckBin?: string;
  commDirFor?: (instId: string) => string;
  log?: (message: string) => void;
}

export async function snapshotOf(p: PassInputs, opts: SnapshotOpts,
  verdicts: DispatchVerdict[], wf: Pick<Workforce, 'contributors' | 'readySince'>, at = Date.now()): Promise<DispatchSnapshot> {
  const busyBy = new Map<string, number>();
  for (const inst of p.insts) {
    if (p.states.get(inst.id) !== 'busy') continue;
    busyBy.set(inst.provider ?? '', (busyBy.get(inst.provider ?? '') ?? 0) + 1);
  }
  const holding = new Set(p.tasks.filter(t => t.currentEmployee).map(t => t.currentEmployee!));
  const poolBase = { providerAllowed: p.providerAllowed, defs: p.defs, insts: p.insts, states: p.states, holding, health: p.health, quotaBlocked: p.quotaBlocked,
    factoryQueue:p.factoryQueue, busyBy, providerMax: p.cfg.providerMax, preferredProvider: p.cfg.preferredProvider, lanePreference: p.cfg.lanePreference, slots: p.slots, runtimeModels: p.runtimeModels,
    opsRepo: opts.opsRepo, sidecar: opts.sidecar, now: p.now, domainReuse: p.domainReuse };
  const homes = [...new Set([opts.opsRepo, ...p.insts.map(i => i.repoHome ?? i.cwd ?? opts.opsRepo), ...p.tasks.map(t => t.repoPath ?? opts.opsRepo)])];
  const roles = [...new Set([...p.defs.map(d => d.role), ...p.insts.map(i => i.role)])];
  const pools = roles.flatMap(role => homes.map(home => ({ role, home, entries: staffingPool({ ...poolBase, role, home }) })))
    .filter(pool => pool.entries.length > 0);
  const reviewPools = await reviewStaffingPreviews(p.tasks, poolBase, wf);
  const readyTasks = p.tasks.filter(t => t.state === 'ready');
  // A failed read leaves the waits unknown (no readySince), and the conclusions of the pass still stand.
  let since = new Map<string, number>();
  try {
    since = await wf.readySince(readyTasks.map(t => t.id));
  } catch (error) {
    opts.log?.(`ready-since read failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const ready = readyTasks.map((t): ReadyItem => ({
    taskId: t.id, title: t.title, role: t.executorRole as string, discipline: t.discipline, readySince: since.get(t.id),
  }));
  // The board is an extra view: a failure in it must not cost the owner the pools and verdicts of the same pass.
  const board = await boardOf(p, opts, verdicts, { ...poolBase, assigned: p.assigned }, wf, at)
    .catch((error: unknown) => { opts.log?.(`board read failed: ${error instanceof Error ? error.message : String(error)}`); return undefined; });
  return { at, verdicts: [...verdicts], pools, reviewPools, ready, board };
}

/** Permanent reasons: only an owner edit (task, roster, def) can clear them, so the candidate never appears in the employee's next rows. */
const BOARD_NEVER = new Set<BlockCode>(['prior_submitter', 'track_mismatch', 'def_disabled']);
/** Pass-wide gates: the whole queue waits on them, so each item reads the gate rather than its candidates. */
const BOARD_GATES = new Set<BlockCode>(['paused', 'budget', 'resources', 'memory_pressure', 'disk_space', 'max_running']);
/** Codes a holder meets because its own lease is still open: the item is ready and waits for that lease to end. */
const BOARD_LEASE = new Set<BlockCode>(['held', 'session_busy']);
/** Rows per employee on the board. */
export const BOARD_NEXT_ROWS = 5;

/**
 * The owner board's queue and per-employee next rows (W2). Each row comes from staffingPool with the inputs of this pass, the
 * function dispatch itself picks with, so a row and the candidate state the tick acts on cannot disagree. A row's position is its
 * index in the queue of this pass; the board reader renumbers the rows that are still queued.
 */
async function boardOf(p: PassInputs, opts: SnapshotOpts, verdicts: readonly DispatchVerdict[],
  base: Omit<StaffingInput, 'role' | 'home' | 'task' | 'excludeSubmitter' | 'exclusion'>, wf: Pick<Workforce, 'contributors'>, at: number): Promise<BoardView> {
  const verdictOf = new Map(verdicts.map(verdict => [`${verdict.taskId}:${verdict.phase}`, verdict] as const));
  const holding = new Set(p.tasks.filter(t => t.currentEmployee).map(t => t.currentEmployee!));
  // Dispatch order of the pass: review first, then execute, and the Factory reservation order over both (the same sort as tick).
  const queued: Array<{ task: SupervisedTask; role: string; phase: BoardPhase }> = [
    ...p.tasks.filter(t => t.state === 'review' && t.reviewerRole !== 'owner' && !t.currentEmployee)
      .map(task => ({ task, role: task.reviewerRole as string, phase: 'review' as const })),
    ...p.tasks.filter(t => (t.state === 'ready' || t.state === 'doing') && !t.currentEmployee)
      .map(task => ({ task, role: task.executorRole as string, phase: 'execute' as const })),
  ].sort((a, b) => (p.factoryQueue?.get(factoryWorkKey(a.role, a.task, a.phase === 'review')) ?? Infinity)
    - (p.factoryQueue?.get(factoryWorkKey(b.role, b.task, b.phase === 'review')) ?? Infinity));
  const queue: BoardQueueItem[] = [];
  const nextOf = new Map<string, BoardNextEntry[]>();
  for (const { task, role, phase } of queued) {
    const review = phase === 'review';
    const verdict = verdictOf.get(`${task.id}:${phase}`);
    const gate = verdict?.reasons.find(reason => BOARD_GATES.has(reason.code));
    const exclusion = !review ? undefined : p.exclusions?.has(task.id) ? p.exclusions.get(task.id)
      : await readReviewExclusion(wf, task, opts.log);
    if (review && exclusion === undefined) {
      queue.push({ taskId: task.id, title: task.title, phase, role, blocked: true, eligible: false, body: '历史读取失败，待重判' });
      continue;
    }
    const blocked = gate !== undefined || (verdict !== undefined && !verdict.dispatchable);
    const verdictText = verdict && !verdict.dispatchable && verdict.reasons.length ? verdict.reasons.map(reason => reason.text).join('；') : undefined;
    const entries = staffingPool({ ...base, role, home: task.repoPath ?? opts.opsRepo, task, excludeSubmitter: review, exclusion });
    // Reachable: some candidate, an existing employee or a seat to spawn one, may take the item in this pass.
    queue.push({ taskId: task.id, title: task.title, phase, role, blocked, eligible: !blocked && entries.some(entry => entry.eligible),
      body: gate?.text ?? verdictText ?? (review ? '待复核，等待派工' : '依赖已解锁，等待派工') });
    for (const entry of entries) {
      if (entry.kind !== 'reuse' || !entry.inst) continue;
      if (!entry.eligible && entry.code && BOARD_NEVER.has(entry.code)) continue;
      const eligible = gate === undefined && entry.eligible;
      const body = gate?.text
        ?? (entry.eligible ? '可接'
          : entry.code && BOARD_LEASE.has(entry.code) && holding.has(entry.inst.id) ? (review ? '待复核，等租约释放' : '依赖已解锁，等租约释放')
            : entry.reason ?? (entry.code ? BLOCK_TEXT[entry.code] : '不可接'));
      const row: BoardNextEntry = { taskId: task.id, title: task.title, phase, eligible, body };
      nextOf.set(entry.inst.id, [...nextOf.get(entry.inst.id) ?? [], row]);
    }
  }
  const employees: Record<string, BoardEmployeeView> = {};
  for (const inst of p.insts) {
    employees[inst.id] = { commDir: opts.commDirFor?.(inst.id) ?? '$SCK_COMM_DIR', next: (nextOf.get(inst.id) ?? []).slice(0, BOARD_NEXT_ROWS) };
  }
  return { at, env: { sckBin: opts.sckBin ?? '', opsRepo: opts.opsRepo }, queue, employees };
}

export class Dispatcher {
  /** Last observed Paseo status per agent; a busy→idle transition is the recovery signal for a provider. */
  private readonly lastStatus = new Map<string, string>();
  /** agentId → when the last in-place reload was attempted; a failing restart is retried, not hammered. */
  private readonly reloadAt = new Map<string, number>();
  /** agentId → when a closed session holding work was first seen; bounds how long it reads as unknown. */
  private readonly closedSince = new Map<string, number>();
  /** employee id → first observation of a claimed task whose spawn never bound a runtime agent. */
  private readonly unboundSince = new Map<string, number>();
  /** employee id → first observation of a lease with no employee/binding and no live activity heartbeat. */
  private readonly ghostSince = new Map<string, number>();
  /** agentId → last timeline tail of a stalled busy holder, when it last changed, and the task it was holding. */
  private readonly activity = new Map<string, { tail: string; at: number; task: string }>();
  /** agentId → 租约内轮次遥测的观察：最后一次看见这一轮在动手的时刻、轮次与任务。 */
  private readonly turnSeen = new Map<string, { turn: string; at: number; task: string }>();
  /** agentId → the served model already reported as waiting for its provider: one line per episode, not per tick. */
  private readonly driftWaitLogged = new Map<string, string>();
  /** The last quota-floor line written. A subscription can stay below the floor for days; one line per change, not per tick. */
  private lastQuotaFloor = '';
  private readonly onboarded = new Set<string>();
  // Claim denials are task-state refusals (already claimed, busy worktree, gone
  // task): every candidate would hit the same wall, so a fresh denial cools the
  // task for a while instead of spawning a disposable instance every tick.
  private readonly taskDeny = new Map<string, { at: number; version?: number }>();
  private lastSweep = 0;
  private readonly keptLogged = new Set<string>();
  /** Artifact reclaim cadence: slow and lazy in normal mode, prompt once disk is heading down. */
  private lastArtifactSweep = 0;
  private artifactPressure = false;

  constructor(private readonly deps: DispatcherDeps) {
    // FV06 startup self-check: without the channel hook the 2a block is skipped whole, so recovery grants would sit
    // at issued with no wake and no trace. Say it once at start instead of silently doing nothing every tick.
    if (!this.deps.sidecar?.adoptRecovery) this.log('recovery wake disabled: sidecar hook missing');
  }
  private log(message: string) { this.deps.log?.(message); }
  /** Finished tasks' proposals take effect here, so every way a task can end goes through one path. Never blocks a pass. */
  private async settleLaneNotes(): Promise<void> {
    const database = (this.deps.workforce as unknown as { database?: { db?: unknown } }).database;
    if (!database?.db) return;
    try {
      const result = await new LaneNoteStore(database.db as never).settle();
      for (const lane of result.fullLanes) await this.deps.owner.raiseNotice(`lane_notes_full:${lane}`, `线 ${lane} 的笔记已到上限，新经验暂不生效，请在控制台删减`);
      for (const lane of result.openLanes) await this.deps.owner.resolveNotice(`lane_notes_full:${lane}`);
    } catch (error) { this.log(`lane notes settle failed: ${(error as Error).message}`); }
  }

  private messages?: OutboundMessageStore;
  private messagesTried = false;
  /** The store is optional: runtimes without one (tests, legacy) fall back to the built-in template. */
  private messageStore(): OutboundMessageStore | undefined {
    if (this.deps.messages) return this.deps.messages;
    if (this.messages) return this.messages;
    if (this.messagesTried) return undefined;
    this.messagesTried = true;
    try {
      const database = (this.deps.workforce as unknown as { database?: { db?: unknown } }).database;
      if (database?.db) this.messages = new OutboundMessageStore(database.db as never);
    } catch { this.messages = undefined; }
    return this.messages;
  }
  /** Drafts the next message of each queued task (idempotent). A failure is logged; the send path still creates what it needs. */
  private async draftQueued(taskIds: string[]): Promise<void> {
    const store = this.messageStore();
    if (!store || taskIds.length === 0) return;
    try {
      await store.ensureQueuedDrafts(taskIds);
    } catch (error) {
      this.log(`queued message drafts failed: ${(error as Error).message}`);
    }
  }

  /**
   * The dispatch message is the latest draft's body, rendered with the receiving employee's real paths.
   * A held message raises the owner notice and returns null; no claim should be taken for it.
   * The store keeps the message in draft until the caller confirms the external send succeeded.
   */
  /** “为什么派给它”记在刚发出的那条消息上；记不上只少一句说明，不影响已经发出的派工。 */
  private async recordReason(messageId: string | undefined, reason: string): Promise<void> {
    if (!messageId || !reason) return;
    try { await this.messageStore()?.setReason(messageId, reason); }
    catch (error) { this.log(`dispatch reason not recorded: ${(error as Error).message}`); }
  }

  private async prepareOutbound(taskId: string, step: MessageStep, employeeId: string,
    workdir?: string, history?: ClaimResult['history'], handoff?: string): Promise<PreparedOutbound | null | undefined> {
    const store = this.messageStore();
    if (!store) return undefined;
    try {
      const prepared = await store.prepareSend(taskId, step, employeeId);
      if (!prepared) {
        // Waiting for a translation is not an owner hold: no notice, and the hold and state stay as they are.
        // Nor is waiting (a bounded few minutes) for the analysis of the last return.
        if (await this.translationPending(taskId, step, employeeId) || await this.analysisPending(taskId, step)) return null;
        await this.notice(`message-hold:${taskId}:${step}`, await this.holdNotice(store, taskId, step),
          { commands: 0, revoked: [], extended: [], woke: [], retired: [], exhausted: [], notices: [], decisions: [] });
        return null;
      }
      const findings = latestFindings(history);
      // Code dispatches name the task's own machine criterion id; plain steps carry no {acId} placeholder.
      const acId = step === 'execute' || step === 'rework' ? await store.machineCriterionId(taskId) : undefined;
      // 老板改过的正文原样投递：只有未编辑的模板才替换路径变量。
      const body = renderDispatchBody(prepared.body, prepared.message, {
        sckBin: this.deps.env.sckBin, commDir: this.deps.sidecar?.commDirFor(employeeId) ?? '$SCK_COMM_DIR',
        ...(findings ? { findingsFile: findings.file } : {}), taskId,
        ...(acId ? { acId } : {}),
      });
      // 交班材料只随这一条派工发给新会话，不写进消息草稿（老板预览与消息链保持任务卡原文）。
      return { ...prepared, body: handoff ? `${handoff.trimEnd()}\n\n${body}` : body, workdir };
    } catch (error) {
      // Fail closed: a legacy prompt here would bypass the owner's edit and hold.
      this.log(`outbound message read failed for ${taskId}: ${(error as Error).message}`);
      return null;
    }
  }

  /** The owner notice of a held message; a hold the system made by rule says why. */
  private async holdNotice(store: OutboundMessageStore, taskId: string, step: MessageStep): Promise<string> {
    const reason = await store.holdReason(taskId, step).catch(() => undefined);
    return reason
      ? `任务 ${taskId} 的 ${step} 消息已按规则扣住（${reason}）；请在消息流里看过后放行。`
      : `任务 ${taskId} 的 ${step} 消息被标记「需要我放行」；请在消息流里放行后再派工。`;
  }

  /** The pre-claim hold check: the same draft the send path would read, without touching a lease. */
  private async heldMessage(taskId: string, step: MessageStep, report: TickReport): Promise<boolean> {
    const store = this.messageStore();
    if (!store) return false;
    try {
      if (!await store.isHeld(taskId, step)) return false;
      await this.notice(`message-hold:${taskId}:${step}`, await this.holdNotice(store, taskId, step), report);
      return true;
    } catch (error) {
      this.log(`outbound hold read failed for ${taskId}: ${(error as Error).message}`);
      return true; // an unreadable hold gate fails closed: no claim, no version churn
    }
  }

  /**
   * Aligns the step's message to the employee's default language before any translation check (see OutboundMessageStore.alignLanguage).
   * Idempotent, and a failure is only logged: the check then reads the stored state, and the post-claim prepareSend still aligns and
   * refuses to send a translation that is not ready.
   */
  private async alignLanguage(taskId: string, step: MessageStep, employeeId: string | undefined, role?: string): Promise<void> {
    const store = this.messageStore();
    if (!store) return;
    try {
      await store.alignLanguage(taskId, step, employeeId, role);
    } catch (error) {
      this.log(`outbound language align failed for ${taskId}: ${(error as Error).message}`);
    }
  }

  /**
   * Read-only: the message has no ready translation for the employee's language yet. Languages live on roles: with no employee, the
   * role about to be spawned decides. Not an owner hold: no notice, no owner action, nothing written.
   * An unreadable check returns false; the post-claim prepareOutbound still refuses to send.
   */
  private async translationPending(taskId: string, step: MessageStep, employeeId: string | undefined, role?: string): Promise<boolean> {
    const store = this.messageStore();
    if (!store) return false;
    try {
      return await store.awaitingTranslation(taskId, step, employeeId, role);
    } catch {
      return false;
    }
  }

  /**
   * Read-only: a rework message waits for the analysis of the return it answers (OutboundMessageStore.awaitingAnalysis). The wait ends
   * by itself after a few minutes; it is not an owner hold and raises no notice. An unreadable check does not wait.
   */
  private async analysisPending(taskId: string, step: MessageStep): Promise<boolean> {
    const store = this.messageStore();
    if (!store) return false;
    try { return await store.awaitingAnalysis(taskId, step); }
    catch { return false; }
  }

  /** The reason a claim is released when the message is not sent this pass: a hold for the owner, or a translation or an analysis still to come. */
  private async skipReason(taskId: string, step: MessageStep, employeeId: string): Promise<string> {
    return await this.translationPending(taskId, step, employeeId)
      ? '派工消息等待译文，已收回本次预领租约，译文就绪后再派工'
      : await this.analysisPending(taskId, step) ? '返工消息等待上一轮的完工分析，已收回本次预领租约，几分钟内自动再派'
        : '派工消息需要老板放行，已收回本次预领租约并等待放行';
  }

  /** Render the table body with the workdir line. No write: the row stays draft until the external send landed. */
  private outboundBody(prepared: PreparedOutbound | null | undefined): string | null | undefined {
    if (!prepared) return prepared;
    return dispatchText(prepared.body, prepared.workdir);
  }

  /** Dispatch-blocked conclusions from the latest pass, keyed by task and phase. Dispatchable work is absent. */
  private readonly verdicts = new Map<string, DispatchVerdict>();
  /** Tasks whose claim lost the write scope to another writer in this pass: settled as write_scope, never as a wake failure. */
  private readonly scopeDenied = new Set<string>();
  /** Tasks whose repository allocation lock was busy in this pass: settled as repo_lock_busy, never as a wake failure. */
  private readonly repoLockBusy = new Set<string>();

  /** Server-side dispatch-blocked conclusions from the latest pass; the roster, task cards and brief read these. */
  dispatchVerdicts(): DispatchVerdict[] {
    return [...this.verdicts.values()];
  }


  /** The latest pass's view of every live session, so the roster and pulse show what the tick acted on. */
  private observed: SessionSnapshot = { at: 0, sessions: new Map() };

  sessionSnapshot(): SessionSnapshot {
    return this.observed;
  }

  /** The latest pass's snapshot. The owner-facing roster and pulse read it, never the live database, for dispatch conclusions. */
  private snapshot: DispatchSnapshot = emptySnapshot();

  dispatchSnapshot(): DispatchSnapshot {
    return this.snapshot;
  }

  /** Inputs of the pass in progress, set once the pass has read its sessions, tasks and gates (see pass). */
  private passInputs?: PassInputs;

  /**
   * Stores this pass's verdict for a work item and persists the episode start when the block is new or moved. A repeated
   * tick or a restart keeps the same start, so the waiting time never resets silently. `now` is server time in unix
   * seconds, like every other clock in the tick; only the verdict itself uses milliseconds.
   */
  private async recordVerdict(task: SupervisedTask, phase: DispatchPhase, home: string,
    entries: EvaluatedEntry[] | undefined, now: number, globalBlocks: GlobalBlock[] = [], otherRepo = 0): Promise<{ verdict: DispatchVerdict; since: number } | undefined> {
    const since = task.dispatchBlockedPhase === phase && task.dispatchBlockedSince ? task.dispatchBlockedSince : now;
    const verdict = evaluateDispatch({ taskId: task.id, title: task.title, phase, home, entries, globalBlocks, otherRepo,
      workflowState: task.state === 'review' ? 'review' : task.state === 'doing' ? 'doing' : 'ready',
      role: phase === 'execute' ? task.executorRole : task.reviewerRole, since: since * 1000, checkedAt: now * 1000 });
    this.verdicts.set(`${task.id}:${phase}`, verdict);
    if (task.dispatchBlockedPhase !== phase || task.dispatchBlockedSince !== since) {
      if (!await this.deps.workforce.setDispatchBlock(task.id, phase, since, task)) {
        this.verdicts.delete(`${task.id}:${phase}`);
        return; // A newer episode or lease won the race. Re-evaluate next pass.
      }
    }
    return { verdict, since };
  }

  /**
   * A work item that could not be dispatched this pass. The owner notice is keyed per task and phase and raised only
   * once the block is material: no candidate can ever qualify, or five minutes have passed. Unknown state (`entries`
   * undefined) is material at once, because nobody can tell whether the work is merely busy.
   */
  private async settleBlocked(task: SupervisedTask, phase: DispatchPhase, home: string,
    entries: EvaluatedEntry[] | undefined, now: number, report: TickReport, globalBlocks: GlobalBlock[] = [], otherRepo = 0): Promise<void> {
    const record = await this.recordVerdict(task, phase, home, entries, now, globalBlocks, otherRepo);
    if (!record) return;
    const { verdict, since } = record;
    if (!verdict.feasible || now - since >= BLOCK_NOTICE_MS / 1000) {
      await this.notice(verdict.noticeKey, dispatchNoticeText(verdict), report);
    }
  }

  /**
   * A pass-wide gate blocks every queued item, and the candidates are not read while it applies. Budget and resources
   * already raise their own owner notice, so they only record verdicts. The concurrency cap has no notice of its own,
   * so it escalates like any other block once it has lasted five minutes (`notify`).
   */
  private async markGlobal(work: ReadonlyArray<{ task: SupervisedTask; purpose: DispatchPhase }>, block: GlobalBlock | readonly GlobalBlock[],
    now: number, report: TickReport, notify = false): Promise<void> {
    for (const item of work) {
      const home = item.task.repoPath ?? this.deps.env.opsRepo;
      const record = await this.recordVerdict(item.task, item.purpose, home, undefined, now, Array.isArray(block)?block:[block as GlobalBlock]);
      if (!record) continue;
      const { verdict, since } = record;
      if (notify && now - since >= BLOCK_NOTICE_MS / 1000) await this.notice(verdict.noticeKey, dispatchNoticeText(verdict), report);
    }
  }

  /** Ends a dispatch-blocked episode after the work item was dispatched: verdict, persisted start and notice all clear. */
  private async clearBlocked(task: SupervisedTask, phase: DispatchPhase): Promise<void> {
    const key = `${task.id}:${phase}`;
    const had = this.verdicts.delete(key);
    const persisted = task.dispatchBlockedPhase === phase;
    if (!had && !persisted) return;
    if (persisted && !await this.deps.workforce.setDispatchBlock(task.id, undefined, undefined, task)) return;
    await this.deps.owner.resolveNotice(`dispatch-blocked:${key}`, { task: task.id, evidence: `dispatch-blocked ${phase} episode ended: dispatched` });
  }

  /**
   * Ends the episodes of work that left the queue this pass: leased, accepted, returned, or moved to another phase.
   * Persisted starts count too, so an episode that began before a restart is closed as well.
   */
  private async endStaleEpisodes(tasks: readonly SupervisedTask[], queued: ReadonlySet<string>): Promise<void> {
    const ended = new Map<string, { taskId: string; phase: DispatchPhase; persisted?: SupervisedTask }>();
    for (const verdict of this.verdicts.values()) {
      const key = `${verdict.taskId}:${verdict.phase}`;
      if (!queued.has(key)) ended.set(key, { taskId: verdict.taskId, phase: verdict.phase });
    }
    for (const task of tasks) {
      if (!task.dispatchBlockedPhase) continue;
      const phase = task.dispatchBlockedPhase as DispatchPhase;
      if (!queued.has(`${task.id}:${phase}`)) ended.set(`${task.id}:${phase}`, { taskId: task.id, phase, persisted: task });
    }
    for (const [key, { taskId, phase, persisted }] of ended) {
      this.verdicts.delete(key);
      if (persisted && !await this.deps.workforce.setDispatchBlock(taskId, undefined, undefined, persisted)) continue;
      await this.deps.owner.resolveNotice(`dispatch-blocked:${key}`, { task: taskId, evidence: `dispatch-blocked ${phase} episode ended: work left the queue` });
    }
  }

  /**
   * One dispatch pass, then the snapshot and the daily brief, both taken from that pass (SYS-DISP R1, R4). A pass that returns early
   * (paused, budget, resources) still gets its snapshot, so the owner sees the global gate that held it.
   */
  async tick(): Promise<TickReport> {
    this.passInputs = undefined;
    const report = await this.pass();
    // The pass set the inputs through `this`, which control-flow analysis cannot see across the await: the assertion is the contract.
    const inputs = this.passInputs as PassInputs | undefined;
    if (inputs) {
      this.snapshot = await tickStep('snapshot', () => this.buildSnapshot(inputs));
      await this.dailyBrief(inputs.now, inputs.cfg, report, this.snapshot.verdicts)
        .catch(error => this.log(`daily brief failed: ${(error as Error).message}`));
    }
    return report;
  }

  private async pass(): Promise<TickReport> {
    const { workforce: wf, owner, paseo } = this.deps;
    const report: TickReport = { commands: 0, revoked: [], extended: [], woke: [], retired: [], refused: [], exhausted: [], notices: [], decisions: [], realigned: [], recovered: [] };
    const uncertain = await wf.pendingDispatchAttempts();
    const isolatedEmployees = new Set(uncertain.map(a => a.employee));
    const isolatedTasks = new Set(uncertain.map(a => a.task).filter((id): id is string => !!id));
    if (uncertain.length) {
      // A native activation refused before the child started leaves the barrier in 'calling' forever (real case:
      // sidecar channel unavailable at paseo.activate). The runtime's persisted notStarted is the only authority;
      // absent method / false / error all fail closed and keep the barrier.
      for (const attempt of uncertain) {
        if (attempt.activation_state !== 'calling' || !attempt.agent) continue;
        const refused = await Promise.resolve(paseo.activationRefused?.(attempt.agent)).catch(() => undefined);
        if (refused !== true) continue;
        try {
          await wf.rejectActivationAttempt(attempt.id, attempt.agent, 'activation refused before start');
          this.log(`dispatch activation refused before start: ${attempt.id} (${attempt.employee})`);
          const inst = (await wf.insts()).find(i => i.id === attempt.employee);
          if (inst) {
            await this.deps.sidecar?.releaseWorkspace?.(inst);
            if (attempt.task) await this.deps.sidecar?.releaseClaim?.(inst.id, attempt.task, '激活在子进程启动前被拒，派工屏障已回收');
            if (await this.retireGated(inst, 'activation refused before start', 'failure', report)) report.retired.push(inst.id);
          }
        } catch (error) { this.log(`reject refused activation ${attempt.id} failed: ${(error as Error).message}`); }
      }
      for (const error of await wf.recoverDispatchBindings()) this.log(`dispatch recovery retained: ${error}`);
      await this.deps.sidecar?.adopt?.((await wf.insts()).filter(i => isolatedEmployees.has(i.id)));
      await this.notice('dispatch-uncertain',
        `派工结果待核验，仅隔离关联任务与员工，禁止直接重试。记录：${uncertain.map(a => a.id).join(', ')}`, report);
    } else await owner.resolveNotice('dispatch-uncertain');
    report.commands = (await owner.applyPending()).length;
    const cfg = await wf.config();
    const [agents, defs, now, quotaRows, slotRows] = await Promise.all([paseo.list(), wf.defs(), wf.serverNow(),
      this.deps.quota ? this.deps.quota().catch((error) => { this.log(`quota read failed: ${(error as Error).message}`); return [] as ProviderQuota[]; })
        : Promise.resolve([] as ProviderQuota[]),
      this.deps.models ? this.deps.models().catch((error) => { this.log(`model slots read failed: ${(error as Error).message}`); return {}; })
        : Promise.resolve({} as ModelSlots)]);
    const slotMap = new Map(Object.entries(slotRows));
    /** `auto:<family>` defs resolve via the plugin-maintained slot map; literals pin. */
    const resolveModel = (def: EmployeeDef): string | undefined => this.resolveModel(def, slotMap);
    let insts = await wf.insts();
    /** instId → the model Paseo reports the session actually serves (not what the spawn asked for). */
    const runtimeModelOf = (inst: EmployeeInst): string | undefined =>
      inst.paseoAgentId ? agents.get(inst.paseoAgentId)?.model : undefined;
    const runtimeModels = new Map<string, string>();
    for (const inst of insts) {
      const served = runtimeModelOf(inst);
      if (served) runtimeModels.set(inst.id, served);
    }
    let health = await wf.providerHealth();
    const quotaByProvider = new Map<string, ProviderQuota>();
    for (const q of quotaRows) quotaByProvider.set(q.provider, q);
    // Quota circuit breaker: separate floors for short windows (session/5h + balances)
    // and long windows (week/month). Stale snapshots (>15min) fail open rather than
    // keeping a provider blocked forever.
    const quotaBlocked = quotaBlockedProviders(quotaRows, cfg, Date.now());
    const quotaFloorLine = [...quotaBlocked].map(([p, r]) => `${p} ${r}`).join('; ');
    if (quotaFloorLine !== this.lastQuotaFloor) {
      const clears = this.lastQuotaFloor !== '' && quotaFloorLine === '';
      this.lastQuotaFloor = quotaFloorLine;
      if (quotaFloorLine) this.log(`quota below floor: ${quotaFloorLine}`);
      else if (clears) this.log('quota recovered: every provider is above its floor');
    }
    // Early warning: a subscription that is nearly spent still dispatches, but the owner hears
    // about it while there is time to top it up, instead of discovering it when the company stops.
    if (cfg.quotaWarnPct > 0) {
      // A snapshot older than the breaker's own freshness window is no answer: the breaker fails
      // open on it, and a warning built on it would state a number nobody verified. Stale rows
      // raise no warning (an existing one clears as usual once the provider stops being listed).
      const fresh = (q: ProviderQuota) => {
        const age = q.fetchedAt ? Date.now() - Date.parse(q.fetchedAt) : 0;
        return age < 15 * 60_000;
      };
      const low = new Set<string>();
      for (const q of quotaRows) {
        if (quotaBlocked.has(q.provider) || !fresh(q)) continue;
        const pct = q.weeklyPct ?? q.lowestPct;
        if (pct === undefined || pct > cfg.quotaWarnPct) continue;
        low.add(q.provider);
        await this.notice(`quota-warn:${q.provider}`,
          `订阅 ${q.provider} 剩余 ${Math.round(pct)}%（低于提醒线 ${cfg.quotaWarnPct}%），${q.summary || '请查看用量'}。额度用尽后该订阅的会话会失败，建议现在充值或调整编制。`, report);
      }
      for (const notice of await owner.openNotices()) {
        if (!notice.key.startsWith('quota-warn:')) continue;
        if (!low.has(notice.key.slice('quota-warn:'.length))) await owner.resolveNotice(notice.key);
      }
    }

    // 1. Session health.
    const states = new Map<string, InstState>();
    const observedStatus = new Map<string, string>();
    let openTasks: SupervisedTask[] | undefined;
    for (const inst of insts) {
      if (isolatedEmployees.has(inst.id)) { states.set(inst.id, 'unknown'); continue; }
      if (!inst.paseoAgentId) {
        this.unboundSince.set(inst.id, this.unboundSince.get(inst.id) ?? now);
        if (await this.retireGated(inst, 'spawn did not bind a Paseo agent', 'failure', report)) {
          report.retired.push(inst.id);
          this.unboundSince.delete(inst.id);
        }
        continue;
      }
      this.unboundSince.delete(inst.id);
      if (this.deps.sidecar && !this.deps.sidecar.canReuse(inst)) {
        // Infrastructure failure, not a model/provider or employee performance failure.
        // An archived session also loses its launch binding; the Paseo-reported archived
        // status is the trusted structured normal-end signal (FV06) — only a live
        // session whose binding is gone is real channel isolation.
        states.set(inst.id, 'down');
        const archived = (await paseo.status(inst.paseoAgentId).catch(() => undefined))?.status === 'archived';
        if (!await this.retireBroken(inst, archived ? '会话已归档（正常结束），通道绑定随之失效' : '通道隔离：会话启动绑定已失效，禁止复用旧会话', defs, report, false, archived ? 'archive' : 'failure')) continue;
        await paseo.stop(inst.paseoAgentId).catch(() => undefined);
        if (!inst.workspaceScope) await paseo.archive(inst.paseoAgentId).catch(() => undefined);
        continue;
      }
      const status = agents.get(inst.paseoAgentId)?.status ?? (await paseo.status(inst.paseoAgentId))?.status ?? 'missing';
      if (status === 'unknown') {
        // The CLI could not answer (SYS-DISP B4): not idle, not busy, not missing. Keep the session and the last observed status.
        states.set(inst.id, 'unknown');
        observedStatus.set(inst.id, status);
        continue;
      }
      const previous = this.lastStatus.get(inst.paseoAgentId);
      this.lastStatus.set(inst.paseoAgentId, status);
      observedStatus.set(inst.id, status);
      if (status === 'running' || status === 'initializing' || status === 'busy') { states.set(inst.id, 'busy'); continue; }
      if (status === 'idle') {
        states.set(inst.id, 'idle');
        if ((previous === 'running' || previous === 'error') && inst.provider) {
          // A session ending says nothing about a quota window still open: the employee that reported
          // the block goes idle right after it. Only a passed reset (or the probe) clears exhaustion.
          const h = health.get(inst.provider);
          if (h?.state === 'exhausted' && (h.until ?? 0) <= now) await wf.markHealthy(inst.provider);
          if (inst.def) await wf.defHealthy(inst.def);
        }
        continue;
      }
      if (status === 'error') {
        const error = await paseo.lastError(inst.paseoAgentId);
        if (isProviderOutage(error) && inst.provider) {
          states.set(inst.id, 'exhausted');
          // Only a fresh failure (a turn that ran into the limit) restarts the cooldown; a session that is
          // still sitting in the old error state must not keep doubling it, or the provider is never probed.
          const known = health.get(inst.provider)?.state === 'exhausted';
          const fresh = previous === undefined ? !known : previous !== 'error';
          // An exempt def keeps running through a spent subscription: its parked session is
          // restarted on the normal retry interval instead of waiting out the provider cooldown.
          const exempt = defs.find(d => d.id === inst.def)?.quotaLimited === false;
          if (fresh && !managedModel(defs.find(d => d.id === inst.def)) && !report.exhausted.includes(inst.provider)) {
            // A quota row that knows when the window resets beats the exponential backoff: the
            // provider is unusable until then, and probing earlier only burns another session.
            const resetsAt = EXHAUSTED_PATTERN.test(error) ? quotaByProvider.get(inst.provider)?.resetsAt : undefined;
            const resetsAtSec = resetsAt ? Math.floor(Date.parse(resetsAt) / 1000) : undefined;
            await wf.markExhausted(inst.provider, error, Number.isFinite(resetsAtSec) ? resetsAtSec : undefined);
            report.exhausted.push(inst.provider);
            if (!exempt) continue;
          }
          // Not a fresh failure: the session has been parked in this error since an earlier turn,
          // and Paseo keeps it there until the underlying process restarts. Once the provider's
          // cooldown has passed, restart it in place — the agent, its conversation and its channel
          // survive, so the seat comes back without a retirement, a respawn or a new employee id.
          const cooldownOver = exempt || (!report.exhausted.includes(inst.provider) &&
            availabilityOf(health.get(inst.provider), now) !== 'down');
          if (cooldownOver && now - (this.reloadAt.get(inst.paseoAgentId) ?? 0) >= RELOAD_RETRY_SECONDS) {
            this.reloadAt.set(inst.paseoAgentId, now);
            try {
              await paseo.reload(inst.paseoAgentId);
              states.set(inst.id, 'idle');
              observedStatus.set(inst.id, 'idle');
              this.lastStatus.set(inst.paseoAgentId, 'idle');
              (report.recovered ??= []).push(inst.id);
              this.log(`recovered ${inst.id}: reloaded after ${inst.provider} quota reset`);
            } catch (reloadError) {
              this.log(`reload ${inst.id} failed: ${(reloadError as Error).message}`);
            }
          }
          continue;
        }
        states.set(inst.id, 'down');
        await this.retireBroken(inst, `session error: ${error.slice(0, 200) || 'unknown'}`, defs, report);
        continue;
      }
      if (status === 'archived') {
        // Trusted normal end (FV06): Paseo reports Archived=true authoritatively for an
        // archived session even though it no longer appears in the roster. Session rotation
        // and scene recycling retire a trusted kind before archiving; an archive that
        // reaches the dispatcher first (plugin listener, manual archive) still ends the
        // session normally and must not poison a formed approval with a failure kind.
        states.set(inst.id, 'down');
        await this.retireBroken(inst, 'Paseo 会话已归档（正常结束）', defs, report, false, 'archive');
        continue;
      }
      if (status === 'closed') {
        openTasks ??= await tickStep('queue_closed', () => wf.tasks());
        // Paseo's idle collector closes only the process; idle cleanup ends the session itself once it has waited long enough.
        // Leave unused runtimes asleep; send() restores the same persistence handle after a legal claim.
        if ((inst.workspaceScope || inst.runtimeSleepRequestedAt !== undefined) && !inst.activeTask && !openTasks.some(t => t.currentEmployee === inst.id) &&
            (!inst.def || defs.some(d => d.id === inst.def && d.enabled))) {
          states.set(inst.id, 'sleeping');
          this.closedSince.delete(inst.paseoAgentId);
          continue;
        }
        const resumed = await this.resumeClosed(inst, openTasks, now, report);
        if (resumed) {
          states.set(inst.id, resumed);
          if (resumed !== 'unknown') { observedStatus.set(inst.id, resumed); this.lastStatus.set(inst.paseoAgentId, resumed); }
          continue;
        }
      } else this.closedSince.delete(inst.paseoAgentId);
      states.set(inst.id, 'down');
      await this.retireBroken(inst, `session ${status}`, defs, report, false);
    }
    health = await wf.providerHealth();
    const agentOf = new Map(insts.map(i => [i.id, i.paseoAgentId]));
    this.observed = { at: Date.now(), sessions: new Map([...states].map(([id, state]) =>
      [id, { agentId: agentOf.get(id), status: observedStatus.get(id) ?? state, state }] as const)) };
    const byId = new Map(insts.map(i => [i.id, i]));

    // 2. Lease supervision: a deadline requests a stop; only a confirmed end permits reassignment.
    const keepLease = async (task: SupervisedTask, inst?: EmployeeInst) => {
      // Employee heartbeats cannot renew an already expired lease. The trusted runner may retain
      // exactly the observed generation, without bumping its fence or reclaiming the task.
      const proof = task.row.delivery_id && Number.isInteger(task.row.fence)
        ? { deliveryId: task.row.delivery_id, fence: task.row.fence } : undefined;
      const extended = await tickStep('lease', () => proof
        ? wf.extendLease(task.id, task.currentEmployee!, LEASE_SECONDS, proof)
        : inst && this.deps.sidecar?.maintainLease ? this.deps.sidecar.maintainLease(inst, task.id)
        : Promise.resolve(false)).catch(() => false);
      if (extended) report.extended.push(task.id);
    };
    const keepUncertain = async (task: SupervisedTask, inst?: EmployeeInst) => {
      // Unknown runtime is not proof of liveness.  Do not renew this lease: a missing
      // Paseo binding or an unreachable status probe must be allowed to expire so it
      // cannot wedge retirement or the native self-update gate forever.
      await this.notice(`runtime-uncertain:${task.currentEmployee}:${task.id}`,
        `任务 ${task.id} 的执行状态或停止结果尚未确认，暂停续租并等待租约自然到期；确认恢复前禁止重复派工。`, report);
    };
    const supervised = await tickStep('queue_supervise', () => wf.tasks());
    for (const task of supervised) {
      if (!task.currentEmployee) continue;
      const inst = byId.get(task.currentEmployee);
      if (isolatedTasks.has(task.id)) {
        if (inst && this.deps.sidecar?.maintainLease && await tickStep('lease', () => this.deps.sidecar!.maintainLease!(inst, task.id)).catch(() => false)) report.extended.push(task.id);
        continue;
      }
      const state = inst ? states.get(inst.id) : undefined;
      const expired = (task.leaseExpiresAt ?? 0) <= now;
      const stale = task.progressAt !== undefined && now - task.progressAt > cfg.stallMinutes * 60;
      const pendingResult = () => this.deps.sidecar?.hasPendingResult?.(task.currentEmployee!, task.id, task.row.delivery_id);
      if (pendingResult()) {
        await keepLease(task, inst);
        continue;
      }
      if (state === 'unknown' || state === undefined) {
        // A confirmed spawn-without-bind has no runtime turn to race. After a bounded grace,
        // release its lease automatically; bound/unknown runtime statuses still retain the
        // old conservative stop-proof behavior below.
        const unboundAt = inst && !inst.paseoAgentId ? this.unboundSince.get(inst.id) : undefined;
        if (state === undefined && unboundAt !== undefined && now - unboundAt >= UNBOUND_LEASE_GRACE_SECONDS) {
          await owner.resolveNotice(`runtime-uncertain:${task.currentEmployee}:${task.id}`);
          await this.revoke(task,
            `员工 ${task.currentEmployee} spawn 未绑定运行端，已超过 ${UNBOUND_LEASE_GRACE_SECONDS} 秒且无可观测 turn，自动回收悬空租约`,
            inst, report);
          this.unboundSince.delete(task.currentEmployee);
        } else if (state === undefined && !inst) {
          // A missing identity is safe to reclaim only after the durable activity heartbeat
          // is also absent; an unreadable heartbeat keeps the lease for a later pass.
          const hasActivity = await wf.hasRecentTaskActivity(task.currentEmployee!, task.id).catch(() => true);
          if (!hasActivity) {
            const ghostAt = this.ghostSince.get(task.currentEmployee!) ?? now;
            this.ghostSince.set(task.currentEmployee!, ghostAt);
            if (now - ghostAt >= GHOST_LEASE_GRACE_SECONDS) {
              await owner.resolveNotice(`runtime-uncertain:${task.currentEmployee}:${task.id}`);
              await this.revoke(task,
                `员工 ${task.currentEmployee} 会话/绑定不存在，且超过 ${GHOST_LEASE_GRACE_SECONDS} 秒无活动心跳，自动回收悬空租约`,
                undefined, report);
              this.ghostSince.delete(task.currentEmployee!);
              continue;
            }
          } else {
            this.ghostSince.delete(task.currentEmployee!);
          }
        } else {
          this.ghostSince.delete(task.currentEmployee!);
        }
        // Unknown runtime is not proof of liveness. Keep bound/unknown holders until a
        // confirmed stop, but never renew them, so late results cannot be misattributed.
        await keepUncertain(task, inst);
        continue;
      }
      if (state === 'busy') {
        if (!stale) await owner.resolveNotice(`runtime-uncertain:${task.currentEmployee}:${task.id}`);
        // 遥测优先：这一次租约的当前轮次里还有成功的工具完成，就说明这一轮真的在动手，
        // 不能按「没动静」回收；遥测缺失或对不上就是未知，仍按时间线与静默窗的既有判据走。
        const working = stale ? await this.holderWorking(inst!, task, cfg.stallMinutes, now) : true;
        if (stale && !(now - task.progressAt! <= cfg.stallMinutes * 60 * STALL_ACTIVITY_CAP && working)) {
          this.activity.delete(inst!.paseoAgentId!);
          this.turnSeen.delete(inst!.paseoAgentId!);
          try {
            await paseo.stop(inst!.paseoAgentId!);
            // Some hosts acknowledge the stop request before the process actually ends.
            const stopped = await paseo.status(inst!.paseoAgentId!);
            if (stopped && !['idle', 'closed', 'archived', 'error'].includes(stopped.status)) {
              await keepUncertain(task, inst);
              continue;
            }
          } catch {
            await keepUncertain(task, inst);
            continue;
          }
          if (pendingResult()) { await keepLease(task, inst); continue; }
          await owner.resolveNotice(`runtime-uncertain:${task.currentEmployee}:${task.id}`);
          await this.revoke(task, `员工 ${inst!.id} 超过 ${cfg.stallMinutes} 分钟没有工作进度，且会话已 ${ACTIVITY_WINDOW_SECONDS / 60} 分钟无动静或超过 ${cfg.stallMinutes * STALL_ACTIVITY_CAP} 分钟上限；运行端已确认停止`, inst, report);
        } else if ((task.leaseExpiresAt ?? 0) - now < cfg.extendWithinSeconds &&
          await tickStep('lease', () => this.deps.sidecar?.maintainLease
            ? this.deps.sidecar.maintainLease(inst!, task.id).catch(() => false)
            : wf.extendLease(task.id, task.currentEmployee!, LEASE_SECONDS))) {
          report.extended.push(task.id);
        }
        continue;
      }
      await owner.resolveNotice(`runtime-uncertain:${task.currentEmployee}:${task.id}`);
      if (state === 'down' || state === 'exhausted') {
        if (state === 'exhausted' && task.row.delivery_id && Number.isInteger(task.row.fence)) {
          await wf.recordProviderFailure?.(task.currentEmployee, { taskId: task.id, deliveryId: task.row.delivery_id, fence: task.row.fence }, 'quota');
        }
        await this.revoke(task, `员工 ${inst!.id} 的会话${state === 'exhausted' ? '所在订阅额度耗尽/限流' : '已中断'}`, inst, report);
      } else if (stale) {
        // A non-busy holder (typically a session whose turn ended mid-claim and went
        // idle) produces no work, yet the sidecar heartbeat keeps the server lease
        // fresh forever — `expired` never fires. Reclaim on progress stall instead:
        // progress_at moves only on checkpoint, so staleness means parked work.
        await this.revoke(task, `员工 ${task.currentEmployee} 会话${state === 'idle' ? '空闲' : '已结束'}且超过 ${cfg.stallMinutes} 分钟没有工作进度`, inst, report);
      } else if (expired) {
        await this.revoke(task, `员工 ${task.currentEmployee} 结束本轮但未交接，租约已过期`, inst, report, 'expire');
      }
    }
    for (const notice of await owner.openNotices()) {
      if (insts.some(inst => notice.key.startsWith(`runtime-uncertain:${inst.id}:`)) && !supervised.some(task => task.currentEmployee
        && notice.key === `runtime-uncertain:${task.currentEmployee}:${task.id}`)) await owner.resolveNotice(notice.key);
    }
    for (const inst of insts) {
      if (states.get(inst.id)!=='idle' || (!inst.def || defs.some(d=>d.id===inst.def && d.enabled))) continue;
      if (await this.retireGated(inst, '编制已停用或删除，旧会话完成后正常退出', 'rotation', report)) {
        report.retired.push(inst.id);
        if(inst.paseoAgentId && !inst.workspaceScope) await paseo.archive(inst.paseoAgentId).catch(()=>undefined);
      }
    }
    insts = insts.filter(i => !report.retired.includes(i.id));

    // 2b. Jev decisions: goal triage, release go/no-go, owner-escalation routing. Undecided items stay with owner/product.
    // Lease supervision can release work. Always reload the complete queue before dispatch.
    const tasks = await tickStep('queue', () => wf.tasks());

    await observeRuntimeIdle({instances:insts,states,tasks,now,workforce:wf});
    await this.settleLaneNotes();

    // 2c. Session rotation: a session that has run many turns carries an ever-growing context,
    // so every further turn costs more input tokens. Retire idle instances past the configured
    // size/count and let the next task spawn a fresh, cheap session.
    let domainFacts: SessionTaskFacts | undefined;
    {
      const holding = new Set(tasks.filter(t => t.currentEmployee).map(t => t.currentEmployee!));
      const bound = new Set<string>();
      const rotationHost = this.hostResources();
      const rotationSafe = !(rotationHost && memoryBlocked(rotationHost,cfg.minFreeMemMb));
      // 显式领域复用的上一任务状态：只有 done/void 的会话才可跨任务复用，也只有它们按领域水位换新。
      const domainWatermark = cfg.sessionDomainReuse ? cfg.sessionDomainInputWatermarkK : 0;
      const domainSessions = cfg.sessionDomainReuse && typeof wf.sessionTaskFacts === 'function'
        ? insts.filter(inst => inst.sessionDomain && inst.sessionTask && !inst.activeTask) : [];
      domainFacts = domainSessions.length
        ? await wf.sessionTaskFacts([...new Set(domainSessions.map(inst => inst.sessionTask!))])
          .catch(error => { this.log(`domain session facts unread: ${(error as Error).message}`); return undefined; })
        : undefined;
      if (rotationSafe) {
        const idleRetired = await reclaimIdleSessions({ instances: insts, states, held: holding, bound, now,
          minutes: cfg.sessionIdleMinutes ?? 120, workforce: wf, paseo,
          archiveScene: inst => this.archiveInstScene(inst), log: text => this.log(text),
        }).catch(error => { this.log(`idle cleanup failed safely: ${(error as Error).message}`); return [] as string[]; });
        report.retired.push(...idleRetired);
      }
      if (rotationSafe && cfg.sessionPolicy === 'oneshot' && typeof wf.sessionTaskFacts === 'function') {
        const live = insts.filter(inst => inst.lastTask && !report.retired.includes(inst.id));
        const facts = live.length ? await wf.sessionTaskFacts([...new Set(live.map(inst => inst.lastTask!))])
          .catch(error => { this.log(`finished sessions unread: ${(error as Error).message}`); return undefined; }) : undefined;
        for (const inst of facts ? finishedSessions({ instances: live, states, held: holding, facts }) : []) {
          // 显式领域复用的会话是 oneshot 的唯一例外：留着等同一项目/域的下一个任务，或由水位轮换带交班材料换新。
          if (cfg.sessionDomainReuse && inst.role === 'engineering' && inst.lastPhase === 'execute'
            && inst.sessionDomain && inst.sessionProject) continue;
          if (!await this.retireGated(inst, '一次性会话：任务已结束', 'rotation', report)) continue;
          await paseo.archive(inst.paseoAgentId!).catch(() => undefined);
          await this.archiveInstScene(inst);
          report.retired.push(inst.id);
          this.log(`retired ${inst.id}: task ${inst.lastTask} finished`);
        }
      }
      await this.closeFinishedWorkspaces(insts.filter(i => !isolatedEmployees.has(i.id)), report.retired)
        .catch(error => this.log(`workspace cleanup failed safely: ${(error as Error).message}`));
      let inspected = 0;
      for (const inst of insts) {
        if (!rotationSafe) break;
        if (report.retired.includes(inst.id) || states.get(inst.id) !== 'idle' || holding.has(inst.id) || bound.has(inst.id) || !inst.paseoAgentId) continue;
        const maxWakes = cfg.sessionMaxWakesByRole?.[inst.role] ?? cfg.sessionMaxWakes;
        const overWakes = maxWakes > 0 && (inst.wakeCount ?? 0) >= maxWakes;
        const priorState = inst.sessionTask ? domainFacts?.states.get(inst.sessionTask) : undefined;
        const domainReady = cfg.sessionDomainReuse && inst.role === 'engineering' && inst.lastPhase === 'execute'
          && !!inst.sessionDomain && !!inst.sessionProject && (priorState === 'done' || priorState === 'void');
        let usage: number | undefined;
        let usageRead = false;
        let inputK = 0;
        if (!overWakes && inspected < 8 && ((cfg.sessionMaxInputK > 0 && (inst.wakeCount ?? 0) >= 3) || domainReady)) {
          inspected++;
          usageRead = true;
          usage = await paseo.lastInputTokens(inst.paseoAgentId!).catch(() => undefined);
          inputK = (usage ?? 0) / 1000;
        }
        // Model drift is not a reason to retire anyone. A provider can switch the model under a
        // live subscription (Factory falls back to a cheaper model once the standard allowance is
        // spent) and can switch back when it recovers; the session, its conversation and its seat
        // all stay valid. Realign it in place, and when that is not possible leave it for the next
        // pass rather than throwing the session away.
        const def = defs.find(d => d.id === inst.def);
        // A managed group is chosen per task at spawn: the session's own bound model is its target, not a def-level one.
        const target = !def ? undefined : managedModel(def) ? inst.model : resolveModel(def);
        const served = runtimeModels.get(inst.id) ?? inst.model;
        // Realign only once the subscription has recovered. A provider that switched models because
        // its standard allowance ran out switches back on its own at reset; asking every pass during
        // the fallback is a call that cannot take effect, and Factory keeps serving its fallback model
        // until then. While the provider is out, the drifted session is left alone — never retired.
        const providerReady = !inst.provider ||
          (availabilityOf(health.get(inst.provider), now) !== 'down' && !quotaBlocked.has(inst.provider));
        const staleModel = Boolean(target && served && served !== target);
        if (!staleModel) this.driftWaitLogged.delete(inst.paseoAgentId);
        if (staleModel && providerReady) {
          const realigned = this.deps.realignAgent
            ? await this.deps.realignAgent(inst.paseoAgentId!, target!).catch(() => false)
            : false;
          if (realigned) {
            this.driftWaitLogged.delete(inst.paseoAgentId);
            runtimeModels.set(inst.id, target!);
            (report.realigned ??= []).push(inst.id);
            this.log(`realigned ${inst.id}: ${served} → ${target}`);
          } else {
            this.log(`model drift on ${inst.id} (${served} vs ${target}) left in place: no realign path`);
          }
          continue;
        }
        if (staleModel) {
          // Waiting out a spent subscription can last days; one line per episode keeps the plugin log readable.
          if (this.driftWaitLogged.get(inst.paseoAgentId) !== served) {
            this.driftWaitLogged.set(inst.paseoAgentId, served!);
            this.log(`model drift on ${inst.id} (${served} vs ${target}) waits for ${inst.provider} to recover`);
          }
          continue;
        }
        const usageUnknown = usageRead && (usage === undefined || !Number.isFinite(usage));
        const overDomainWatermark = domainReady && (usageUnknown || (domainWatermark > 0 && inputK >= domainWatermark));
        const overInput = cfg.sessionMaxInputK > 0 && inputK > cfg.sessionMaxInputK;
        if (!overWakes && !overDomainWatermark && !overInput) continue;
        const reason = overDomainWatermark
          ? usageUnknown ? '会话轮换：上一轮用量未知，按保守路径生成交班材料后换新'
            : `会话轮换：上一轮 input ${Math.round(inputK)}k 达领域交班水位 ${domainWatermark}k`
          : overWakes ? `会话轮换：已派工 ${inst.wakeCount} 轮` : `会话轮换：上一轮 input ${Math.round(inputK)}k tokens`;
        // 领域会话换新必须先落一份 2–4KB 的交班材料。生成失败时，只有轮次/200K 上限可以强制换新；
        // 仅因水位换新的会话保留到下一轮重试，避免把上下文丢在空中。
        if (domainReady) {
          const stored = typeof wf.storeSessionHandoff === 'function'
            ? await wf.storeSessionHandoff(inst, { project: inst.sessionProject, domain: inst.sessionDomain, role: inst.role,
              repo: inst.repoHome ?? inst.cwd ?? this.deps.env.opsRepo, reason })
              .catch(error => { this.log(`handoff build failed for ${inst.id}: ${(error as Error).message}`); return undefined; })
            : undefined;
          if (!stored && !(overWakes || overInput)) {
            this.log(`rotation ${inst.id} deferred: handoff material unavailable`);
            continue;
          }
        }
        if (!await this.retireGated(inst, reason, 'rotation', report)) continue;
        await paseo.archive(inst.paseoAgentId!).catch(() => undefined);
        await this.archiveInstScene(inst);
        report.retired.push(inst.id);
        this.log(`retired ${inst.id}: ${reason}`);
      }
      insts = insts.filter(i => !report.retired.includes(i.id));
      for (const id of report.retired) runtimeModels.delete(id);
    }

    // What this pass has read before it decides. The snapshot and the daily brief are taken from these at the end of the tick.
    const domainReuse: DomainReuseFacts | undefined = domainFacts
      ? { enabled: true, finished: new Set([...domainFacts.states].filter(([, state]) => state === 'done' || state === 'void').map(([id]) => id)) }
      : undefined;
    this.passInputs = { providerAllowed: this.deps.providerAllowed, now, cfg, defs, insts, states, health, quotaBlocked, tasks, slots: slotMap, runtimeModels, domainReuse };

    // 3. Owner inbox notices (gates, questions) and staffing gaps.
    await this.ownerNotices(tasks, report, now);
    await this.ownerAging(now, report).catch(error => this.log(`owner aging failed: ${(error as Error).message}`));

    // 4. Work that needs an employee.
    const holding = new Set(tasks.filter(t => t.currentEmployee).map(t => t.currentEmployee!));
    let work = [
      ...tasks.filter(t => !isolatedTasks.has(t.id) && t.state === 'review' && t.reviewerRole !== 'owner' && !t.currentEmployee)
        .map(t => ({ task: t, role: t.reviewerRole, purpose: 'review' as const })),
      ...tasks.filter(t => !isolatedTasks.has(t.id) && (t.state === 'ready' || t.state === 'doing') && !t.currentEmployee)
        .map(t => ({ task: t, role: t.executorRole as string, purpose: 'execute' as const })),
    ];
    let scheduling: Map<string, SchedulingFact>;
    try { scheduling = await wf.schedulingFacts?.(work.map(item => item.task.id)) ?? new Map(); }
    catch {
      await this.notice('scheduling-unavailable', '交付优先级或等待历史暂不可读，本轮保留队列；已在运行的任务继续受监督。', report);
      await this.markGlobal(work, globalBlock('unknown'), now, report);
      report.skipped = 'scheduling-unavailable';
      return report;
    }
    await owner.resolveNotice('scheduling-unavailable');
    work = orderWork(work, scheduling, now * 1000);
    // The owner board shows each queued item's message, so its draft exists before the first dispatch (a rework message included).
    await this.draftQueued(work.map(item => item.task.id));
    // Episodes of work that left the queue end here, before any pass-wide gate below returns early.
    await this.endStaleEpisodes(tasks, new Set(work.map(item => `${item.task.id}:${item.purpose}`)));
    const ownerBlocked: SupervisedTask[] = []; // owner retired: blocked-to-owner waits for the boss in the owner inbox
    const usable = [...new Set(defs.filter(d => d.enabled).filter(d =>
      d.quotaLimited === false || (this.available(health.get(d.provider), now) !== 'down' && !quotaBlocked.has(d.provider)),
    ).map(d => d.provider))];
    if ((work.length || ownerBlocked.length) && usable.length === 0) {
      const exhausted = [...health.values()].filter(h => h.state === 'exhausted')
        .map(h => `${h.provider}（预计 ${new Date((h.until ?? now) * 1000).toLocaleString('zh-CN')} 后重试）`);
      const text = `所有订阅都已耗尽或限流，公司暂停派工。请为以下订阅充值或等待额度恢复：${
        [...exhausted, ...[...quotaBlocked].map(([p, r]) => `${p}（${r}）`)].join('、') || '全部'}`;
      await this.notice('budget', text, report);
      await this.markGlobal(work, globalBlock('budget'), now, report);
      report.skipped = 'budget';
      return report;
    }
    await owner.resolveNotice('budget');
    if (cfg.paused) {
      await this.markGlobal(work, globalBlock('paused'), now, report);
      report.skipped = 'paused';
      return report;
    }

    // Host resource admission: below the configured free floors a spawn/wake would
    // starve every session already running on this host, so the entire dispatch
    // pass waits. Supervision above already ran — stalled leases still get reclaimed.
    // A probe error fails open (logged) rather than halting dispatch forever.
    let host = this.hostResources();
    if (host && memoryBlocked(host,cfg.minFreeMemMb) && (work.length || ownerBlocked.length)) {
      const slept = await reclaimMemoryLru({instances:insts,states,now,workforce:wf,paseo,log:text=>this.log(text)});
      if (slept) {
        states.set(slept.id,'sleeping');
        insts = insts.map(i=>i.id===slept.id?slept:i);
        this.passInputs.insts = insts;
        // One close per pass lets the kernel reclaim pages before sacrificing another warm context.
        const refreshed = this.hostResources();
        if (refreshed) host = refreshed;
      }
    }
    const headroom = cfg.artifactHeadroomMb ?? 0;
    const pressure = Boolean(host && host.freeDiskMb < cfg.minFreeDiskMb + headroom);
    let reclaimAttempt: ArtifactReclaimResult | undefined;
    if (pressure) {
      // Try to buy our way back with terminal-task artifacts before bailing out:
      // no new task can run until free space recovers, and reclaim takes real free
      // space away from nothing (clones only) while the probe is what decides.
      if (this.deps.reclaimArtifacts && !uncertain.length) {
        const targetFreeMb = cfg.minFreeDiskMb + (cfg.artifactHeadroomMb ?? 0);
        const reclaimed = reclaimAttempt = await this.deps.reclaimArtifacts({
          // Emergency: the config switch must not be able to deadlock dispatch; only the
          // env kill switch (SCK_ARTIFACT_RECLAIM=0) can, and then the notice says so.
          trigger: host && host.freeDiskMb < cfg.minFreeDiskMb ? 'pressure' : 'sweep', targetFreeMb, dryRun: false, emergency: true,
        }).catch(error => { this.log(`artifact reclaim failed: ${(error as Error).message}`); return undefined; });
        if (reclaimed && (reclaimed.trimmed.length || reclaimed.removedFiles)) {
          this.log(`artifact reclaim ${reclaimed.runId}: ${summarizeReclaim(reclaimed)}`);
          report.reclaimed = { tasks: new Set(reclaimed.trimmed.map(t => t.taskId)).size, files: reclaimed.removedFiles, freedBytes: reclaimed.freedBytes, trigger: reclaimed.trigger, pressure: reclaimed.mode === 'pressure' };
          if (reclaimed.freeDiskMbAfter !== undefined) {
            const refreshed = this.hostResources();
            if (refreshed) Object.assign(host!, refreshed);
          }
        }
      }
    }
    if (host && (memoryBlocked(host, cfg.minFreeMemMb) || host.freeDiskMb < cfg.minFreeDiskMb)) {
      const diskBlocked=host.freeDiskMb<cfg.minFreeDiskMb;
      const why = diskBlocked && reclaimAttempt?.disabled
        ? `；终态产物回收被${reclaimAttempt.disabledReason === 'env' ? '环境硬停（SCK_ARTIFACT_RECLAIM=0）' : '配置关闭（artifact_reclaim_enabled=false）'}，无法自动腾出空间`
        : '';
      await this.notice('resources',
        `宿主机资源不足，本轮暂停派工：内存压力 ${host.memoryPressure ?? '未知（按空闲内存判断）'}，空闲内存 ${host.freeMemMb} MB（下限 ${cfg.minFreeMemMb} MB）、空闲磁盘 ${(host.freeDiskMb / 1024).toFixed(1)} GB（下限 ${(cfg.minFreeDiskMb / 1024).toFixed(0)} GB）。在办任务不受影响，水位恢复后自动继续派工${why}。`, report);
      if (diskBlocked && reclaimAttempt?.disabled) {
        await this.notice('resources-reclaim-blocked',
          `资源闸门正在阻塞全部派工，但终态产物回收不可用（${reclaimAttempt.disabledReason === 'env' ? 'SCK_ARTIFACT_RECLAIM=0 环境硬停' : 'artifact_reclaim_enabled=false'}）。空闲磁盘 ${host.freeDiskMb} MB，低于下限 ${cfg.minFreeDiskMb} MB。请恢复回收配置，或用 admin reclaim-artifacts --execute 手工回收。`, report, { force: true });
      } else {
        await owner.resolveNotice('resources-reclaim-blocked');
      }
      await this.markGlobal(work, resourceBlocks(host,cfg.minFreeMemMb,cfg.minFreeDiskMb), now, report);
      report.skipped = 'resources';
      return report;
    }
    await owner.resolveNotice('resources');
    await owner.resolveNotice('resources-reclaim-blocked');

    const busyBy = new Map<string, number>();
    let running = 0;
    for (const inst of insts) {
      if (states.get(inst.id) !== 'busy' && !isolatedEmployees.has(inst.id)) continue;
      running++;
      busyBy.set(inst.provider ?? '', (busyBy.get(inst.provider ?? '') ?? 0) + 1);
    }
    const assigned = new Set<string>();
    const rand = this.deps.rand ?? Math.random;
    // The candidate pool is evaluated by staffingPool — the same function the owner
    // page previews — so dispatch gating and the roster can never drift apart.
    // Reserve only pending work; active owner turns are not waiting jobs.
    const activeOwnerTasks = new Set<string>();
    // no owner wake ownership: owner-blocked work stays in the owner inbox
    const preferred = cfg.preferredProvider;
    const factoryCanRoute = !!preferred && subscriptionPeers(preferred).every(peer => availabilityOf(health.get(peer),now) === 'ok' && !quotaBlocked.has(peer));
    const poolBase = { providerAllowed: this.deps.providerAllowed, factoryQueue:undefined as Map<string,number>|undefined, defs, states, holding, health, quotaBlocked, busyBy,
      providerMax: cfg.providerMax, preferredProvider: preferred, lanePreference: cfg.lanePreference, slots: slotMap, runtimeModels, opsRepo: this.deps.env.opsRepo,
      sidecar: !!this.deps.sidecar, now, domainReuse };
    const queueExclusions = new Map<string,ReviewExclusion|undefined>();
    for(const item of work.filter(item=>item.purpose==='review')) queueExclusions.set(item.task.id,await readReviewExclusion(wf,item.task,message=>this.log(message)));
    this.passInputs.exclusions=queueExclusions;
    this.passInputs.assigned=assigned;
    const factoryWaiting = factoryQueue([
      ...work.map(item=>({task:item.task,role:item.role,review:item.purpose==='review'})),
      
    ].filter(item=>factoryCanRoute && factoryConfigured(defs,item.role,item.task,preferred) &&
      (!item.review || queueExclusions.get(item.task.id)!==undefined) &&
      staffingPool({...poolBase,qualificationOnly:true,insts,role:item.role,home:item.task.repoPath??this.deps.env.opsRepo,task:item.task,
        excludeSubmitter:item.review,exclusion:item.review?queueExclusions.get(item.task.id):undefined,
                })
        .some(entry=>sameSubscription(entry.provider,preferred) && entry.eligible))
      .map((item,rank)=>({key:factoryWorkKey(item.role,item.task,item.review),rank})));
    this.passInputs.factoryQueue=factoryWaiting;
    poolBase.factoryQueue=factoryWaiting;
    // Factory reservations follow the same delivery/fairness order; provider preference cannot reorder tasks.
    const poolFor = (role: string, home: string, task?: SupervisedTask, excludeSubmitter = false, exclusion?: ReviewExclusion) =>
      staffingPool({ ...poolBase, insts, role, home, task, excludeSubmitter, exclusion, assigned });
    const eligibleInsts = (role: string, home: string, task?: SupervisedTask, excludeSubmitter = false,
      exclusion?: ReviewExclusion) =>
      poolFor(role, home, task, excludeSubmitter, exclusion).flatMap(e => e.kind === 'reuse' && e.eligible ? [e.inst!] : []);
    // Every pool read names whether it is review work, so the execute gate can never leak into a reviewer spawn.
    const eligibleDefs = (role: string, home: string, task?: SupervisedTask, forReview = false) =>
      poolFor(role, home, task, forReview, undefined).flatMap(e => e.kind === 'spawn' && e.eligible ? [e.def!] : []);
    /**
     * A bound holder is struck when its session cannot take the task back: the employee is no longer live, or this
     * pass observed the session as down — archived, quarantined, or parked in a failure that cannot be restarted. Busy,
     * idle, exhausted and unknown are not struck unless the effective repository has left
     * that session outside the task's repository: waiting cannot move a repository-bound session.
     */
    const ready = (inst: EmployeeInst) => ['idle','sleeping'].includes(states.get(inst.id) ?? '') ||
      (states.get(inst.id) === 'exhausted' && availabilityOf(health.get(inst.provider ?? ''), now) === 'probe');
    // Surfacing: enabled auto defs whose family cannot be resolved right now would silently
    // starve their roles, so escalate once (clears automatically when resolution returns).
    const unresolved = defs.filter(d => d.enabled && (d.model ?? '').startsWith('auto:') && resolveModel(d) === undefined);
    if (unresolved.length) {
      await this.notice('model-unresolved',
        `员工编制 ${unresolved.map(d => `${d.id}（${d.provider}/${d.model}）`).join('、')} 的模型槽位无法解析，相关角色暂不可派工——检查 Paseo 插件的模型刷新或对应订阅。`, report);
    } else {
      await owner.resolveNotice('model-unresolved');
    }
    const pick = (role: string, task?: SupervisedTask, avoid?: string, excludeSubmitter = false,
      exclusion?: ReviewExclusion, anchorHome?: string) => {
      const home = task?.repoPath ?? anchorHome ?? this.deps.env.opsRepo;
      const eligible = eligibleInsts(role, home, task, excludeSubmitter, exclusion);
      // 严重故障单 30 分钟无人接单时选出的替补员工优先；仅当它此刻仍合格、有空时生效。
      if (task?.incidentSubstitute) {
        const substitute = eligible.find(inst => inst.id === task.incidentSubstitute);
        if (substitute) return substitute;
      }
      // Oneshot: a task never lands on an unrelated session's context. No continuing session means a new one,
      // except an explicit same-project/same-domain continuation the pool already admitted.
      if (cfg.sessionPolicy === 'oneshot' && task) {
        const continuity = continuitySession(eligible, states, task, excludeSubmitter);
        if (continuity) return continuity;
        if (cfg.sessionDomainReuse && domainReuse?.enabled && !excludeSubmitter) {
          const reused = eligible.filter(inst => inst.sessionTask !== task.id);
          if (reused.length) return [...reused].sort((a, b) => (b.lastWakeAt ?? 0) - (a.lastWakeAt ?? 0) || a.id.localeCompare(b.id))[0];
        }
        return undefined;
      }
      const factory = preferred ? eligible.filter(i => sameSubscription(i.provider, preferred)) : [];
      const candidates = factory.length ? factory : eligible;
      // A prior hand is demoted in the weighted pick (PRIOR_HAND_WEIGHT_FACTOR), exactly as in the pool.
      const weight = (inst: EmployeeInst) => effectiveWeight(defs.find(d => d.id === inst.def))
        * (exclusion?.hands.has(inst.id) ? PRIOR_HAND_WEIGHT_FACTOR : 1);
      // Continuity beats weights: the previous holder keeps the task when it is still available.
      // Review work never hits this: an author's former holder is already out; a claim-only
      // hand surviving as previousEmployee is continuity, not a conflict.
      // Rework continuity: the last submitter takes its own rework back when it is free; a claim-only
      // previous holder only counts when the task was never submitted.
      const continuation = task?.submittedBy ?? task?.previousEmployee;
      const previous = candidates.find(i => i.id === continuation && ['idle','sleeping'].includes(states.get(i.id) ?? ''));
      if (previous) return previous;
      // A dead (exhausted) session cannot prove a provider recovered; probe with a live one when possible.
      const live = candidates.filter(i => ['idle','sleeping'].includes(states.get(i.id) ?? ''));
      const usable = live.length ? live : candidates;
      const pool = usable.filter(i => i.id !== avoid);
      const available = pool.length ? pool : usable;
      if (available.length && available.every(i => managedModel(defs.find(d => d.id === i.def))))
        return managedRecencyOrder(available, exclusion?.hands)[0];
      return weightedOrder(available, weight, rand)[0];
    };
    const spawnable = (role: string, home: string, task?: SupervisedTask, forReview = false) =>
      eligibleDefs(role, home, task, forReview).every(managedModel)
        ? eligibleDefs(role, home, task, forReview).sort((a,b) => a.id.localeCompare(b.id))
        : weightedOrder(eligibleDefs(role, home, task, forReview), effectiveWeight, rand);

    // Legacy role-level staffing notices (staff:<role>) are superseded by per-task dispatch-blocked notices. Resolve any
    // still open from the previous version, including roles with no queued work, so no stale row is left in the inbox.
    for (const notice of await owner.openNotices()) {
      if (notice.key.startsWith('staff:')) await owner.resolveNotice(notice.key);
    }
    // Work is handled in queue order. Unreadable authorship fails closed for that item alone: it is recorded as unknown
    // and never guessed at, while the rest of the queue keeps moving. Items beyond the concurrency cap are recorded
    // after the loop as blocked by max_running.
    const unplaced: typeof work = [];
    // Two runtimes (Paseo plugin, native runner) dispatch from one roster, each over its own scoped defs. A role whose
    // enabled defs all belong to the other runtime is that runtime's work: an empty pool here is not "no employee".
    let foreignRoles: Set<string> | undefined;
    const ownedElsewhere = async (role: string): Promise<boolean> => {
      if (!foreignRoles) {
        const scoped = new Set((await wf.defs()).map(def => def.id));
        foreignRoles = new Set((await wf.allDefs().catch(() => [])).filter(def => def.enabled && !scoped.has(def.id)).map(def => def.role));
      }
      return foreignRoles.has(role);
    };
    const dispatchWorkItems = async (items: typeof work) => {
      for (const item of items) {
        if (running >= cfg.maxRunning) { unplaced.push(item); continue; }
        const home = item.task.repoPath ?? this.deps.env.opsRepo;
        const last = await wf.lastDispatch(item.task.id, item.task.version, item.purpose);
        if (last && now - last.at < cfg.redispatchMinutes * 60) continue;
        // 验收独立性：review 派工先取本任务回避名单——提交过本任务的作者硬回避
        // （验收自己的交付等于没验收），仅 claim 过未提交的经手人降权兜底、不硬阻断。
        // 历史读失败时名单未知：记为 unknown 并留在队列，不派复核；读取恢复后自动继续。
        const exclusion = item.purpose === 'review' ? queueExclusions.get(item.task.id) : undefined;
        if (item.purpose === 'review' && exclusion === undefined) {
          await this.settleBlocked(item.task, 'review', home, undefined, now, report);
          continue;
        }
        const pickItem = (role: string, task?: SupervisedTask, avoid?: string, excludeSubmitter = false,
          pickExclusion?: ReviewExclusion, anchorHome?: string) => pick(role, task, avoid, excludeSubmitter, pickExclusion, anchorHome);
        const spawnItem = Object.assign((role: string, home: string, task?: SupervisedTask, forReview = false) =>
          spawnable(role, home, task, forReview), {
          skipped: (role: string, home: string, task: SupervisedTask, forReview: boolean, skipExclusion?: ReviewExclusion) =>
            poolFor(role, home, task, forReview, skipExclusion).filter(e => e.kind === 'spawn' && !e.eligible && this.deps.providerAllowed?.(e.provider) !== false).map(e => ({ provider: e.provider, reason: e.reason })),
        });
        this.scopeDenied.delete(item.task.id);
        this.repoLockBusy.delete(item.task.id);
        const result = await this.assign(item.role, item.task, last?.employee, pickItem, spawnItem,
          report, insts, item.purpose === 'review', slotMap, exclusion, undefined, undefined);
        if (!result) {
          // Eligible candidates that still failed to wake or spawn are a runtime failure, not an empty pool. Entries held for
          // non-eligible entries keep their own reason: they were never candidates, so they are not a wake failure.
          // A busy repository lock is a queue on the host: no candidate failed, so it is settled as repo_lock_busy instead.
          const blocked = this.repoLockBusy.has(item.task.id)
            ? { code: 'repo_lock_busy' as const }
            : { code: 'wake_failed' as const, reason: '唤醒或创建失败，下一轮重试' };
          const entries = poolFor(item.role, home, item.task, item.purpose === 'review', exclusion).map(entry => entry.eligible
            ? { ...entry, eligible: false, ...blocked }
            : entry);
          if (entries.length === 0 && await ownedElsewhere(item.role)) continue;
          await this.settleBlocked(item.task, item.purpose, home, entries, now, report, [],
            otherRepoCount(insts, item.role, home, this.deps.env.opsRepo));
          continue;
        }
        await this.clearBlocked(item.task, item.purpose);
        await wf.recordDispatch(item.task.id, item.task.version, item.purpose, result.id, schedulingDecision(item, scheduling, now * 1000));
        running++;
        busyBy.set(result.provider ?? '', (busyBy.get(result.provider ?? '') ?? 0) + 1);
        assigned.add(result.id);
        leaveFactoryQueue(factoryWaiting,factoryWorkKey(item.role,item.task,item.purpose==='review'));
        report.woke.push({ task: item.task.id, employee: result.id, spawned: result.spawned });
      }
    };
    // Older owner work must get its chance before newer jobs borrow Factory capacity.
    const lateWork = work.filter(item => {
      const position=factoryWaiting.get(factoryWorkKey(item.role,item.task,item.purpose==='review'));
      return position!==undefined && [...factoryWaiting].some(([key,n])=>key.endsWith(':owner') && n<position);
    });
    const lateKeys=new Set(lateWork.map(item=>item.task.id));
    await dispatchWorkItems(work.filter(item=>!lateKeys.has(item.task.id)));
    if (unplaced.length) await this.markGlobal(unplaced, globalBlock('max_running'), now, report, true);

    // 老板岗位已撤销：执行窗口、依赖完成、阻塞与故障恢复都由老板在收件箱处理；调度器不再唤醒老板。
    // Factory 保留项在此按原有次序补派。
    const dispatchLateBefore = async (position = Infinity) => {
      const ready=lateWork.filter(item=>(factoryWaiting.get(factoryWorkKey(item.role,item.task,item.purpose==='review'))??Infinity)<position || position===Infinity);
      for(const item of ready) lateWork.splice(lateWork.indexOf(item),1);
      const before=unplaced.length;
      await dispatchWorkItems(ready);
      if(unplaced.length>before) await this.markGlobal(unplaced.slice(before),globalBlock('max_running'),now,report,true);
    };
    await dispatchLateBefore();

    // Jev 拿不准的目标留在老板收件箱，由老板通过 owner 接口分级；不再拉起老板分级会话。
    if (!uncertain.length && maintenanceDue() && now - this.lastSweep >= 600) {
      if (this.deps.routineSweep) this.deps.routineSweep.start(() => this.sweep(now));
      else await this.sweep(now);
    }
    // Slow lazy pass over terminal-task artifacts: keeps evidence/deliverables from growing
    // without bound. Skipped when the resource gate already reclaimed above (pressure path).
    if (this.deps.reclaimArtifacts && !report.reclaimed && !uncertain.length && maintenanceDue()) {
      // `now` here is server time in seconds, not epoch ms: keep the cadence clock local.
      const wall = Date.now();
      if (wall - this.lastArtifactSweep >= 30 * 60_000) {
        this.lastArtifactSweep = wall;
        const reclaimed = await this.deps.reclaimArtifacts({ trigger: 'sweep', dryRun: false }).catch(error => {
          this.log(`artifact reclaim failed: ${(error as Error).message}`); return undefined;
        });
        if (reclaimed && (reclaimed.trimmed.length || reclaimed.removedFiles)) {
          this.log(`artifact reclaim ${reclaimed.runId}: ${summarizeReclaim(reclaimed)}`);
          report.reclaimed = { tasks: new Set(reclaimed.trimmed.map(t => t.taskId)).size, files: reclaimed.removedFiles, freedBytes: reclaimed.freedBytes, trigger: reclaimed.trigger, pressure: false };
        }
      }
    }

    return report;
  }

  /** Every 10 minutes: ownership reclaim (WT02) or legacy done-branch sweep. Dirty / protected trees stay with reasons. */
  private async sweep(now: number) {
    const { git, workforce: wf, env, reclaimWorktrees } = this.deps;
    if (now - this.lastSweep < 600) return;
    if (!reclaimWorktrees && !git) return;
    const sweepStart = performance.now();
    try {
      if (reclaimWorktrees) {
        const result = await tickStep('reclaim', () => reclaimWorktrees());
        for (const path of result.removed) this.log(`reclaimed worktree ${path} scan=${result.scanId}`);
        for (const kept of result.kept) {
          if (this.keptLogged.has(kept.path + kept.reason)) continue;
          this.keptLogged.add(kept.path + kept.reason);
          this.log(`kept worktree ${kept.path}: ${kept.reason}`);
        }
        for (const branch of result.branchesDeleted) this.log(`deleted merged branch ${branch}`);
        for (const retained of result.branchesRetained) this.log(`retained branch ${retained.branch}: ${retained.reason}`);
        return;
      }
      const result = await sweepWorktrees(git!, [env.opsRepo, ...(await wf.projectRepos())], await wf.doneTaskIds());
      for (const path of result.removed) this.log(`removed worktree ${path}`);
      for (const kept of result.kept) {
        if (this.keptLogged.has(kept.path)) continue;
        this.keptLogged.add(kept.path);
        this.log(`kept worktree ${kept.path}: ${kept.reason}`);
      }
    } catch (error) {
      this.log('worktree sweep failed: maintenance unavailable');
    } finally { this.lastSweep = now + Math.floor((performance.now() - sweepStart) / 1000); }
  }

  /**
   * `auto:<family>` resolves through the plugin-maintained slot map; literal model ids pin. A managed (claude) def runs on
   * the magpie group of the task's tier, so the task decides its model; without a task the employee's own tier does.
   * When `task.model` is an allowlisted coordination pin, that route is used instead — never silently replaced by
   * group/sck-*. A non-empty but non-allowlisted pin refuses the seat (undefined) rather than falling back.
   */
  private resolveModel(def: EmployeeDef, slots: Map<string, string>, task?: SupervisedTask): string | undefined {
    if (managedModel(def)) {
      const raw = task?.row?.model;
      if (typeof raw === 'string' && raw.trim()) {
        return taskPinnedModel(task?.row); // undefined if poisoned → fail closed (no group fallback)
      }
      return groupModel(task ? taskTier(task.row) : employeeTier(def.role), def.role);
    }
    const model = def.model ?? '';
    return model.startsWith('auto:') ? slots.get(`${def.provider}:${model.slice(5)}`) : model || undefined;
  }

  private available(h: ProviderHealth | undefined, now: number): 'ok' | 'probe' | 'down' {
    return availabilityOf(h, now);
  }

  /** A recovering provider gets a single probe session until a turn completes cleanly. */
  private capacity(provider: string, cfg: CompanyConfig, health: Map<string, ProviderHealth>, busyBy: Map<string, number>, now: number, quotaBlocked?: Map<string, string>): boolean {
    return providerCapacity(provider, cfg.providerMax, health, busyBy, now, quotaBlocked);
  }

  /** Record a task-side claim denial; keeps the map bounded to the cooldown horizon. */
  private markDenied(task: SupervisedTask): void {
    const now = Date.now();
    for (const [id, deny] of this.taskDeny) if (now - deny.at >= CLAIM_DENY_COOLDOWN_MS) this.taskDeny.delete(id);
    this.taskDeny.set(task.id, { at: now, version: task.version });
  }

  /**
   * 领域会话换新：先落 2–4KB 交班材料，再走共享退休门禁。材料生成失败或退休被拒时返回 false，
   * 调用方必须放弃本轮复用/派工；绝不在没有材料的情况下把超水位上下文带进新任务。
   */
  private async rotateDomainSession(inst: EmployeeInst,
    input: { project?: string; domain?: string; role: string; repo: string; reason: string },
    report: TickReport, insts: EmployeeInst[]): Promise<boolean> {
    const stored = typeof this.deps.workforce.storeSessionHandoff === 'function'
      ? await this.deps.workforce.storeSessionHandoff(inst, input)
        .catch(error => { this.log(`handoff build failed for ${inst.id}: ${(error as Error).message}`); return undefined; })
      : undefined;
    if (!stored) { this.log(`rotation ${inst.id} deferred: handoff material unavailable`); return false; }
    if (!await this.retireGated(inst, input.reason, 'rotation', report)) return false;
    await this.deps.paseo.archive(inst.paseoAgentId!).catch(() => undefined);
    await this.archiveInstScene(inst);
    const at = insts.indexOf(inst);
    if (at >= 0) insts.splice(at, 1);
    report.retired.push(inst.id);
    this.log(`retired ${inst.id}: ${input.reason}`);
    return true;
  }

  private async assign(
    role: string, task: SupervisedTask | undefined, avoid: string | undefined,
    pick: (role: string, task?: SupervisedTask, avoid?: string, excludeSubmitter?: boolean, exclusion?: ReviewExclusion, anchorHome?: string) => EmployeeInst | undefined,
    spawnable: ((role: string, home: string, task?: SupervisedTask, forReview?: boolean) => EmployeeDef[]) & {
      /** 同岗位这次不能新开会话的编制和原因，只用来写“为什么派给它”。 */
      skipped?: (role: string, home: string, task: SupervisedTask, forReview: boolean, exclusion?: ReviewExclusion) => Array<{ provider: string; reason?: string }>;
    },
    report: TickReport, insts: EmployeeInst[], forReview = false,
    slots?: Map<string, string>, exclusion?: ReviewExclusion, anchor?: DispatchAnchor,
    hooks?: AssignHooks,
  ): Promise<(EmployeeInst & { spawned: boolean }) | undefined> {
    const { workforce: wf, paseo, env, sidecar } = this.deps;
    // No sidecar, no employee session: nothing is woken, claimed or spawned. Same outcome as a lost claim.
    if (!sidecar) return undefined;
    const stepFor = (claim?: ClaimResult): MessageStep => task?.state === 'review' ? 'review'
      : claim?.history?.some(h => h.action === 'return' || h.action === 'owner_reject') ? 'rework' : 'execute';
    const nextStep = async (claim?: ClaimResult): Promise<MessageStep> => {
      if (!task) return stepFor(claim);
      return await this.messageStore()?.nextStep(task.id).catch(() => undefined) ?? stepFor(claim);
    };
    // The owner can hold a message before we claim: no lease, no version bump, no audit row this tick.
    // Both the reuse and spawn paths share this gate; the post-claim read stays as a backstop.
    const preStep = await nextStep(undefined);
    if (task && await this.heldMessage(task.id, preStep, report)) return undefined;
    // A rework message waits a bounded time for the analysis of the last return: no lease, no notice.
    if (task && await this.analysisPending(task.id, preStep)) return undefined;
    if (task) {
      const deny = this.taskDeny.get(task.id);
      if (deny && deny.version === task.version && Date.now() - deny.at < CLAIM_DENY_COOLDOWN_MS) return undefined;
    }
    const scopeTask = task ?? anchor?.task;
    const repoHome = scopeTask?.repoPath ?? anchor?.home ?? env.opsRepo;
    const assignCfg = await wf.config();
    // 通道偏好命中的执行工作：只按偏好排新开会话的先后，不套用优先订阅。
    const lane = forReview ? undefined : lanePreferenceFor(assignCfg.lanePreference, role, laneFacts(scopeTask));
    const preferredProvider = lane ? '' : assignCfg.preferredProvider;
    // '' means no preferred subscription: spawn order stays purely weight-ranked.
    let defsOrdered = lane ? byLanePreference(spawnable(role, repoHome, scopeTask, forReview), lane)
      : preferredProvider
      ? factoryFirst(spawnable(role, repoHome, scopeTask, forReview), preferredProvider)
      : spawnable(role, repoHome, scopeTask, forReview);
    // 派出去那一刻记下“为什么派给它”：同一份候选数据，不事后重算。
    const reasonFor = (provider: string, continuing: boolean) => dispatchReason({
      provider, continuing, choice: lane, preferredProvider, ordered: defsOrdered.map(d => ({ id: d.id, provider: d.provider })),
      skipped: scopeTask ? spawnable.skipped?.(role, repoHome, scopeTask, forReview, exclusion) ?? [] : [],
    });
    const candidate = pick(role, scopeTask, avoid, forReview, exclusion, anchor?.home);
    // A free preferred-provider seat is used before another provider's idle session. Once it has no admitted
    // reuse or spawn candidate (quota, health, capacity, exclusion), ordinary fallback takes over.
    // A session continuing its own work keeps it: its context is why it was picked. An explicit
    // same-project/same-domain continuation is the same case for a new task.
    const crossTaskReuse = candidate !== undefined && !!task && candidate.sessionTask !== task.id;
    const continuing = candidate !== undefined && (crossTaskReuse
      || (assignCfg.sessionPolicy === 'oneshot' && (candidate.sessionTask === undefined || candidate.sessionTask === scopeTask?.id)));
    const picked = !continuing && !!preferredProvider && !sameSubscription(candidate?.provider, preferredProvider) && defsOrdered.some(d=>sameSubscription(d.provider,preferredProvider)) ? undefined : candidate;
    const pending = picked && !picked.paseoAgentId ? picked : undefined;
    if (pending) defsOrdered = (await wf.defs()).filter(d => d.id === pending.def && d.enabled && inWorkHours(d.workHours, new Date()));
    let existing = picked?.paseoAgentId && sidecar.canReuse(picked) ? picked : undefined;
    // 显式领域复用的水位闸：本轮复用的是上一任务的会话时，重新核对真实用量。达到水位或用量未知，
    // 先落交班材料再换新；材料无法生成或退休被拒时放弃本轮复用，不把超水位上下文带进新任务。
    if (existing && task && existing.sessionTask !== task.id && assignCfg.sessionDomainReuse) {
      const usage = await paseo.lastInputTokens(existing.paseoAgentId!).catch(() => undefined);
      const usageUnknown = usage === undefined || !Number.isFinite(usage);
      const inputK = (usage ?? 0) / 1000;
      const watermark = assignCfg.sessionDomainInputWatermarkK;
      if (usageUnknown || (watermark > 0 && inputK >= watermark)) {
        const reason = usageUnknown
          ? '会话轮换：上一轮用量未知，按保守路径生成交班材料后换新'
          : `会话轮换：上一轮 input ${Math.round(inputK)}k 达领域交班水位 ${watermark}k`;
        if (!await this.rotateDomainSession(existing, { project: task.projectId, domain: task.discipline, role: task.executorRole,
          repo: repoHome, reason }, report, insts)) return undefined;
        existing = undefined;
      }
    }
    // A message still waiting for its translation is skipped before any lease: no claim churn, no notice. The employee's language is
    // aligned first: a message that never had one queues no translation, so the wait would never end.
    if (task && existing) {
      await this.alignLanguage(task.id, preStep, existing.id);
      if (await this.translationPending(task.id, preStep, existing.id)) return undefined;
    }
    if (existing) {
      const first = !this.onboarded.has(existing.id) && !existing.onboarded;
      let claim: ClaimResult | undefined;
      let workspace: WorktreeAssignment | undefined;
      let externalAttempt = false;
      try {
        if (sidecar && !task) workspace = await sidecar.readWorkspace?.(existing, anchor?.task?.id, anchor?.project);
        if (sidecar && task) {
          claim = await tickStep('lease', () => sidecar.claim(existing, task));
          if (!claim) {
            // A scope lost at claim time is task-wide, so it earns no cooldown: the next pass re-reads the holders.
            if (sidecar.claimDenial(existing.id) === 'worktree_busy') this.scopeDenied.add(task.id);
            else this.markDenied(task);
            this.log(`claim ${task.id} as ${existing.id} lost; skipping`);
            return undefined;
          }
        }
        // 领域复用成功：把会话任务/域/项目改绑到本轮。老租约、老工作树引用与老请求都已在 claim 中失效/替换，
        // 会话只继承对话上下文，不继承任何写权、凭证或复核签署权。
        if (task && existing.sessionTask !== task.id) {
          await wf.recordSessionBinding(existing.id, { task: task.id, domain: task.discipline, project: task.projectId })
            .catch(error => this.log(`session binding for ${existing!.id} not recorded: ${(error as Error).message}`));
          sidecar.setSessionTask?.(existing.id, task.id);
          existing.sessionTask = task.id;
          existing.sessionDomain = task.discipline;
          existing.sessionProject = task.projectId;
        }
        // Home-bound insts park their session on a private comm dir outside any
        // task scene, so a worktree move is their normal case — wake, never
        // retire. The retire+respawn below only applies to legacy tree-bound
        // insts whose cwd still IS a worktree path.
        const instHome = sidecar?.commDirFor(existing.id);
        const sceneBound = !existing.workspaceScope && (!instHome || existing.cwd !== instHome);
        if ((claim?.worktree ?? workspace) && sceneBound && existing.cwd !== (claim?.worktree ?? workspace)!.worktreePath) {
          if (task) await sidecar!.releaseClaim(existing.id, task.id, '工作区路径变化，换新会话接管登记现场');
          else await sidecar?.releaseWorkspace?.(existing);
          claim = undefined;
          // A refused retirement keeps this session: no respawn over it and no wake into the stale tree this pass.
          if (!await this.retireGated(existing, 'managed worktree workspace changed', 'rotation', report)) return undefined;
          await paseo.archive(existing.paseoAgentId!);
          sidecar!.detachAgent(existing.paseoAgentId!);
          report.retired.push(existing.id);
          const retiredAt = insts.indexOf(existing);
          if (retiredAt >= 0) insts.splice(retiredAt, 1);
          // Do not end the round here: fall through to the spawn path. A fresh
          // instance's claim re-resolves the same registered worktree, so its
          // spawn cwd matches by construction.
        } else {
          const prepared = task ? await this.prepareOutbound(task.id, await nextStep(claim), existing.id,
            (claim?.worktree ?? workspace)?.worktreePath, claim?.history) : null;
          if (task && prepared === null) {
            if (claim) await sidecar!.releaseClaim(existing.id, task.id, await this.skipReason(task.id, await nextStep(claim), existing.id));
            return undefined;
          }
          const body = this.outboundBody(prepared);
          if (task && body === null) {
            if (claim) await sidecar!.releaseClaim(existing.id, task.id, '派工消息读取失败，已收回本次预领租约等待重试');
            return undefined;
          }
          if (body === undefined) {
            if (claim && task) await sidecar!.releaseClaim(existing.id, task.id, '无待发消息行，已收回本次预领租约并等待生成');
            this.log(`no outbound message for ${task?.id ?? `dispatch:${role}`}; skip send to ${existing.id}`);
            return undefined;
          }
          await hooks?.beforeExternal?.(existing, 'send');
          // 原因在外部调用之前写：原生执行端的调用要等会话跑完才返回，事后写的话进行中的一轮看不到。只有发出的消息才显示它。
          await this.recordReason(prepared?.message.id, crossTaskReuse
            ? `同项目同域复用上一任务的空闲会话（${existing.id}）`
            : reasonFor(existing.provider ?? '', assignCfg.sessionPolicy === 'oneshot'));
          externalAttempt = true;
          const attempt = await wf.beginDispatchAttempt({ request: randomUUID(), message: prepared?.message.id,
            messageRevision: prepared?.message.dispatchRevision, body: body!, bodyHash: createHash('sha256').update(body!).digest('hex'), employee: existing.id, task: task?.id, kind: 'send',
            agent: existing.paseoAgentId, delivery: claim?.deliveryId, fence: claim?.fence });
          await tickStep('wake', () => paseo.send(existing.paseoAgentId!, body!));
          await wf.acknowledgeDispatchAttempt(attempt, existing.paseoAgentId!);
          await hooks?.afterExternal?.(existing, 'send', existing.paseoAgentId!);
          this.onboarded.add(existing.id);
          this.lastStatus.set(existing.paseoAgentId!, 'running');
          await tickStep('finish', () => wf.finishDispatchAttempt(attempt, existing.paseoAgentId!));
          // 本行已由一个暖会话接续，之前轮换留下的同 scope 交班材料不再投给未来的任务。
          if (task && crossTaskReuse && typeof wf.pendingSessionHandoff === 'function') {
            const stale = await wf.pendingSessionHandoff({ project: task.projectId, domain: task.discipline, role: task.executorRole, repo: repoHome }).catch(() => undefined);
            if (stale) await wf.consumeSessionHandoff?.(stale.employee, stale.key, existing.id).catch(() => undefined);
          }
          this.log(`woke ${existing.id} for ${task?.id ?? `dispatch:${role}`}`);
          return { ...existing, spawned: false };
        }
      } catch (error) {
        // A busy repository lock is a queue on the host, not a failed wake: nothing was sent, and the task waits for a later pass.
        const lockBusy = isRepoLockError(error);
        this.log(lockBusy ? `wake ${existing.id} waiting: ${(error as Error).message}` : `wake ${existing.id} failed: ${(error as Error).message}`);
        if (externalAttempt) throw error; // Never release or redispatch an uncertain external call.
        if (lockBusy && task) this.repoLockBusy.add(task.id);
        if (workspace) await sidecar?.releaseWorkspace?.(existing);
        if (claim && task) await sidecar!.releaseClaim(existing.id, task.id, `wake failed: ${(error as Error).message.slice(0, 120)}`);
        return undefined;
      }
    }
    // The spawn gate runs before any employee is created. Languages live on roles, so a new instance takes the language of the role it is
    // spawned for: the message is aligned to that language and waits for its translation here, before a session is spent on it. An
    // unbound instance is checked under its own id.
    if (task) {
      await this.alignLanguage(task.id, preStep, pending?.id, role);
      if (await this.translationPending(task.id, preStep, pending?.id, role)) return undefined;
    }
    for (const def of defsOrdered) {
      const model = this.resolveModel(def, slots ?? new Map(), task);
      if (!model) continue;
      // The task is written onto the new session before its env is built: model traffic is attributed by it from the first request.
      const inst = pending ?? await wf.spawnInst(def, repoHome, sidecar ? 'maintenance' : undefined, task?.id,
        { domain: task?.discipline, project: task?.projectId });
      let spawnEnv: Record<string, string>;
      let claim: ClaimResult | undefined;
      let workspace: WorktreeAssignment | undefined;
      try {
        await hooks?.beforeClaim?.(inst);
        spawnEnv = sidecar.env(inst);
        // Propagate an allowlisted coordination pin into the launch env so Magpie aliases cannot
        // silently fall back to group/sck-* for subagents on this session.
        if (isCoordinationPinnedModel(model)) spawnEnv = { ...spawnEnv, [SCK_PINNED_MODEL_ENV]: model };
        claim = task ? await tickStep('lease', () => sidecar.claim(inst, task)) : undefined;
        if (!task) workspace = await sidecar.readWorkspace?.(inst, anchor?.task?.id, anchor?.project);
      }
      catch (error) {
        // A busy repository lock queues the task on the host: no session was opened and no employee failed. The unbound seat is
        // retired as a normal rotation (never a failure) and the task waits for a later pass, which spawns a fresh seat if needed.
        const lockBusy = isRepoLockError(error);
        if (lockBusy && task) this.repoLockBusy.add(task.id);
        if (await this.retireGated(inst, lockBusy ? '仓库分配锁忙，未开会话，下一轮重新分配' : 'allocation unavailable',
          lockBusy ? 'rotation' : 'failure', report)) {
          sidecar?.detachAgent(inst.paseoAgentId ?? '');
          report.retired.push(inst.id);
        }
        this.log(`allocation ${task?.id} waiting: ${(error as Error).message}`);
        return undefined;
      }
      if (sidecar && task && !claim) {
        // A scope lost at claim time is task-wide: no other def is tried, and the unbound seat is released.
        const scopeLost = sidecar.claimDenial(inst.id) === 'worktree_busy';
        if (scopeLost) this.scopeDenied.add(task.id); else this.markDenied(task);
        if (await this.retireGated(inst, scopeLost ? 'write scope held' : 'claim denied', 'failure', report)) report.retired.push(inst.id);
        return undefined;
      }
      let externalAttempt = false;
      let attemptId: string | undefined;
      let agentId: string | undefined;
      try {
        // Goal conversations live at the repository root; private comm remains per employee.
        // Worktree allocation stays in claim.json and never changes the Paseo workspace.
        // Legacy instances keep their existing launch directory until normal retirement.
        const instHome = sidecar?.commDirFor(inst.id);
        const workspaceScope = inst.workspaceScope ?? (sidecar ? 'maintenance' : undefined);
        const spawnCwd = workspaceScope ? repoHome : instHome ?? (claim?.worktree ?? workspace)?.worktreePath ?? repoHome;
        // A workspace-scoped session keeps its repo-root cwd, but the workdir line must still name the claim's tree.
        const workdir = (claim?.worktree ?? workspace)?.worktreePath ?? spawnCwd;
        // 轮换时落库的交班材料只投给同项目、同域、同仓库的新会话；跨域或换仓库不匹配，不会被带过去。
        const handoff = task && !forReview && assignCfg.sessionDomainReuse && typeof wf.pendingSessionHandoff === 'function'
          ? await wf.pendingSessionHandoff({ project: task.projectId, domain: task.discipline, role: task.executorRole, repo: repoHome })
            .catch(error => { this.log(`session handoff unread for ${task.id}: ${(error as Error).message}`); return undefined; })
          : undefined;
        const prepared = task ? await this.prepareOutbound(task.id, await nextStep(claim), inst.id,
          workdir, claim?.history, handoff?.text) : null;
        if (task && prepared === null) {
          if (claim) await sidecar!.releaseClaim(inst.id, task.id, await this.skipReason(task.id, await nextStep(claim), inst.id));
          return undefined;
        }
        const body = this.outboundBody(prepared);
        if (task && body === null) {
          if (claim) await sidecar!.releaseClaim(inst.id, task.id, '派工消息读取失败，已收回本次预领租约等待重试');
          return undefined;
        }
        if (task && body === undefined) {
          if (claim) await sidecar!.releaseClaim(inst.id, task.id, '无待发消息行，已收回本次预领租约并等待生成');
          this.log(`no outbound message for ${task.id}; skip spawn for ${inst.id}`);
          return undefined;
        }
        await hooks?.beforeExternal?.(inst, 'spawn');
        await this.recordReason(prepared?.message.id, reasonFor(def.provider, !!pending));
        const container = await this.sessionWorkspace(task ?? anchor?.task, spawnCwd, repoHome);
        externalAttempt = true;
        const attempt = await wf.beginDispatchAttempt({ request: randomUUID(), message: prepared?.message.id,
          messageRevision: prepared?.message.dispatchRevision, body: body!, bodyHash: createHash('sha256').update(body!).digest('hex'),
          activationRequired: !!paseo.activate, binding: { cwd: spawnCwd, repoHome, model, workspaceScope, paseoWorkspace: container.workspaceId }, employee: inst.id, task: task?.id, kind: 'spawn',
          delivery: claim?.deliveryId, fence: claim?.fence });
        attemptId = attempt;
        agentId = await tickStep('spawn', () => paseo.spawn({
          // Magpie group ids and coordination-pinned Flash routes are not Claude thinking targets.
          title: `SCK · ${def.role} · ${inst.id}`, provider: def.provider, model,
          thinking: isGroupModel(model) || isCoordinationPinnedModel(model) ? undefined : def.thinking,
          mode: UNATTENDED_MODE[def.provider], cwd: spawnCwd,
          ...container,
          repoHome,
          labels: { company: 'surreal-ck', employee_id: inst.id, role: def.role, def: def.id, dispatch_request: attempt },
          env: spawnEnv,
          prompt: body!,
        }));
        this.log(`dispatch receipt ${attempt}: ${inst.id} agent=${agentId}`);
        await wf.acknowledgeDispatchAttempt(attempt, agentId);
        await hooks?.afterExternal?.(inst, 'spawn', agentId);
        const cwd = spawnCwd;
        if (paseo.activate) {
          await wf.prepareDispatchActivation(attempt, agentId);
          sidecar.bindAgent(inst.id, agentId);
          await tickStep('activate', () => paseo.activate!(agentId!));
          await wf.confirmDispatchActivation(attempt, agentId);
        }
        await tickStep('finish', () => wf.finishDispatchAttempt(attempt, agentId!));
        // 交班材料只在新会话真正收到消息后消费；发送失败时保留给下一轮重试。
        if (handoff) await wf.consumeSessionHandoff?.(handoff.employee, handoff.key, inst.id)
          .catch(error => this.log(`session handoff not consumed: ${(error as Error).message}`));
        sidecar?.bindAgent(inst.id, agentId);
        const bound = { ...inst, paseoAgentId: agentId, cwd, repoHome, model, workspaceScope, paseoWorkspace: container.workspaceId };
        const prior = insts.findIndex(row => row.id === inst.id);
        if (prior >= 0) insts[prior] = bound; else insts.push(bound);
        this.onboarded.add(inst.id);
        this.lastStatus.set(agentId, 'running');
        this.log(`spawned ${inst.id} (${def.provider}/${model}${def.model?.startsWith('auto:') ? ` ← ${def.model}` : ''}) for ${task?.id ?? `dispatch:${role}`}`);
        return { ...bound, spawned: true };
      } catch (error) {
        const message = (error as Error).message;
        this.log(`spawn ${inst.id} failed: ${message}`);
        // Keep lease, instance and barrier; no next-def fallback. The exceptions are deliveries that provably
        // never happened: a spawn our plugin refused before any session existed (open refused), and a native
        // activation refused before the child process started (activation refused, session recorded notStarted).
        const settled = !!attemptId && (
          (isOpenRefused(error) && await wf.rejectDispatchAttempt(attemptId, message)
            .then(() => true, (rejectError: unknown) => { this.log(`settle refused spawn ${attemptId} failed: ${(rejectError as Error).message}`); return false; }))
          || (!!agentId && isActivationRefused(error) && await wf.rejectActivationAttempt(attemptId, agentId, message)
            .then(() => true, (rejectError: unknown) => { this.log(`settle refused activation ${attemptId} failed: ${(rejectError as Error).message}`); return false; })));
        if (externalAttempt && !settled) throw error;
        if (workspace) await sidecar?.releaseWorkspace?.(inst);
        if (claim) await sidecar!.releaseClaim(inst.id, task!.id, `spawn failed: ${message.slice(0, 120)}`);
        if (await this.retireGated(inst, `spawn failed: ${message.slice(0, 200)}`, 'failure', report)) report.retired.push(inst.id);
        // A quota-flavored spawn failure is the provider's problem, not the def's:
        // cool the provider down instead of eating a strike toward auto-disable.
        // An activation refused before start is executor infrastructure, not the employee def either.
        if (isActivationRefused(error)) {
          // no definition-failure accounting: nothing reached the employee
        } else if (isProviderOutage(message)) {
          await wf.markExhausted(def.provider, message);
          if (!report.exhausted.includes(def.provider)) report.exhausted.push(def.provider);
        } else {
          await this.countDefFailure(def, report);
        }
      }
    }
    return undefined;
  }

  /** Reads the host probe once; a broken probe fails open so a flaky stat can't deadlock dispatch. */
  private hostResources(): HostResources | undefined {
    if (!this.deps.hostResources) return undefined;
    try { return this.deps.hostResources(); }
    catch (error) { this.log(`host resources read failed: ${(error as Error).message}`); return undefined; }
  }

  /**
   * A Paseo daemon restart leaves every session `closed`: the process is gone, the conversation is not, and
   * `agent reload` brings it back from persistence. Read as down, a closed holder is struck and its code is
   * handed to another seat that is just as closed. A closed session that holds a lease or is bound to ready/doing
   * work is resumed in place instead; a lease holder is told to continue, since its interrupted turn will not. A
   * session with no work keeps the retirement path, so one restart does not relaunch every idle seat at once.
   * While resuming fails it stays unknown — not struck, not dispatched — for CLOSED_GRACE_SECONDS.
   */
  private async resumeClosed(inst: EmployeeInst, tasks: SupervisedTask[], now: number, report: TickReport): Promise<InstState | undefined> {
    const agent = inst.paseoAgentId!;
    const holding = tasks.find(t => t.currentEmployee === inst.id);
    if (!holding) {
      this.closedSince.delete(agent);
      return undefined;
    }
    const since = this.closedSince.get(agent) ?? now;
    this.closedSince.set(agent, since);
    if (now - (this.reloadAt.get(agent) ?? 0) >= CLOSED_RELOAD_RETRY_SECONDS) {
      this.reloadAt.set(agent, now);
      try {
        await this.deps.paseo.reload(agent);
        this.closedSince.delete(agent);
        (report.recovered ??= []).push(inst.id);
        this.log(`recovered ${inst.id}: closed session resumed in place${holding ? ` holding ${holding.id}` : ''}`);
        if (!holding) return 'idle';
        try {
          const delivered = await this.sendNotice(holding.id, 'notice', agent, inst.id,
            `公司服务重启打断了上一轮，任务 ${holding.id} 仍在你名下，从中断处继续。`);
          return delivered ? 'busy' : 'idle';
        } catch (error) {
          this.log(`resume notice to ${inst.id} failed: ${(error as Error).message}`);
          return 'idle';
        }
      } catch (error) {
        this.log(`resume closed ${inst.id} failed: ${(error as Error).message}`);
      }
    }
    return now - since < CLOSED_GRACE_SECONDS ? 'unknown' : undefined;
  }

  /**
   * 这次租约的持有者还在干活吗？
   *
   * 先看租约内的工具完成遥测：只有「当前租约（task + delivery + fence）当前那一轮」里成功完成的工具
   * 才算数。原生执行端的会话时间线在整轮里不动，光看它会把一个正在干活的轮次误判成卡住；
   * 反过来，旧会话、别的任务、别的投递、别的围栏、别的轮次、心跳与无关租户的计数都不能延长租约。
   * 遥测缺失或对不上就是「未知」：这时退回时间线与静默窗的既有判据，判据本身仍然是有界的。
   */
  private async holderWorking(inst: EmployeeInst, task: SupervisedTask, stallMinutes: number, now: number): Promise<boolean> {
    const scoped = await this.leaseTurnActivity(inst, task);
    if (!scoped) return this.stillWorking(inst.paseoAgentId!, task, stallMinutes, now);
    // 工具完成时刻是执行端的毫秒时钟；这一层的时间是公司库的统一秒时钟，换算后再比。
    const last = scoped.lastToolCompletedAt === undefined ? undefined : Math.floor(scoped.lastToolCompletedAt / 1000);
    if (last !== undefined && now - last < ACTIVITY_WINDOW_SECONDS) {
      // 这一轮刚成功完成过工具：还在干。记下这一刻，让「安静下来」从最后一次完成起算。
      this.turnSeen.set(inst.paseoAgentId!, { turn: scoped.turn, at: now, task: task.id });
      return true;
    }
    // 有遥测但这一轮已经安静：先给一次有界核对（提醒写 checkpoint），再按静默窗回收。
    const seen = this.turnSeen.get(inst.paseoAgentId!);
    if (!seen || seen.task !== task.id || seen.turn !== scoped.turn) {
      this.turnSeen.set(inst.paseoAgentId!, { turn: scoped.turn, at: now, task: task.id });
      await this.requestCheckpoint(task, inst.paseoAgentId!, stallMinutes);
      return true;
    }
    return now - seen.at < ACTIVITY_WINDOW_SECONDS;
  }

  /**
   * 这一次租约（task + delivery + fence）当前那一轮的工具完成遥测。
   * 任何一项对不上——持有者、任务、投递、围栏、轮次——都不是本租约的证据，按没有证据处理。
   */
  private async leaseTurnActivity(inst: EmployeeInst, task: SupervisedTask): Promise<LeaseTurnActivity | undefined> {
    const bridge = this.deps.sidecar;
    if (!bridge?.turnActivity) return undefined;
    let scoped: LeaseTurnActivity | undefined;
    try { scoped = bridge.turnActivity(inst.id, task.id); } catch { scoped = undefined; }
    if (!scoped) return undefined;
    if (scoped.agent !== inst.paseoAgentId) return undefined;
    if (scoped.proof.taskId !== task.id) return undefined;
    if (!task.row.delivery_id || scoped.proof.deliveryId !== task.row.delivery_id) return undefined;
    if (!Number.isInteger(task.row.fence) || scoped.proof.fence !== task.row.fence) return undefined;
    return scoped;
  }

  /**
   * 提醒持有者写 checkpoint。只有拿到投递回执（ACK）才算「已提醒」；
   * 持有者正忙着的时候不去打断它：这一轮不收外部消息，催办就留到下一轮，
   * 投递失败也不谎称已送达。
   */
  private async requestCheckpoint(task: SupervisedTask, agent: string, stallMinutes: number): Promise<boolean> {
    const deliverable = this.deps.paseo.canSend?.(agent) ?? true;
    if (!deliverable) {
      this.log(`stalled ${task.id}: holder busy, checkpoint nudge not delivered (no interruption)`);
      return false;
    }
    const sent = await this.sendNotice(task.id, 'nudge', agent, task.currentEmployee ?? '',
      `任务 ${task.id} 已 ${stallMinutes} 分钟没有 checkpoint，到下一个节点调用 sck call checkpoint 写明进展。`);
    this.log(sent
      ? `stalled ${task.id}: busy holder still observed, checkpoint nudge delivered`
      : `stalled ${task.id}: busy holder still observed, checkpoint nudge drafted but not delivered`);
    return sent;
  }

  /**
   * progress_at moves only on checkpoint, so a long build or test run looks exactly like a hung turn. A busy holder
   * past stallMinutes keeps its turn while its timeline tail keeps changing; one whose tail stood still for
   * ACTIVITY_WINDOW_SECONDS is hung. The first stalled sighting of a task also asks the employee for a checkpoint.
   */
  private async stillWorking(agent: string, task: SupervisedTask, stallMinutes: number, now: number): Promise<boolean> {
    const tail = await this.deps.paseo.logsTail(agent, 20).catch(() => undefined);
    if (tail === undefined) return false;
    const seen = this.activity.get(agent);
    if (!seen || seen.task !== task.id) {
      this.activity.set(agent, { tail, at: now, task: task.id });
      await this.requestCheckpoint(task, agent, stallMinutes);
      return true;
    }
    if (seen.tail !== tail) this.activity.set(agent, { tail, at: now, task: task.id });
    return now - this.activity.get(agent)!.at < ACTIVITY_WINDOW_SECONDS;
  }

  /**
   * System notices (resume, stall): every send still passes through outbound_message so the owner can
   * preview and hold it. The row is created, sent verbatim (no template), and marked sent only after
   * the external send succeeded; a send failure leaves the draft for the next pass.
   */
  private async sendNotice(taskId: string, step: MessageStep, agent: string, employeeId: string, text: string): Promise<boolean> {
    const store = this.messageStore();
    if (!store) return false;
    let messageId = '';
    try {
      const draft = await store.createDraft(taskId, step, 'system', false, 'doing', text);
      messageId = draft.id;
      const body = renderMessage(text, { sckBin: this.deps.env.sckBin, commDir: this.deps.sidecar?.commDirFor(employeeId) ?? '$SCK_COMM_DIR', taskId });
      await this.deps.paseo.send(agent, body);
      await store.markSent(messageId, employeeId, body);
      return true;
    } catch (error) {
      this.log(`${step} notice to ${agent} failed: ${(error as Error).message}`);
      return false;
    }
  }

  private async revoke(task: SupervisedTask, reason: string, inst: EmployeeInst | undefined, report: TickReport, trigger: 'revoke' | 'expire' = 'revoke') {
    const cfg = await this.deps.workforce.config();
    const log = inst?.paseoAgentId ? await this.deps.paseo.logsTail(inst.paseoAgentId, LOG_TAIL_ENTRIES) : '';
    const handover = [
      '【交接包】前任员工未完成交接。以下是其会话最后的活动记录（自动截取，可能不完整）。',
      `前任会话：${inst?.id ?? task.currentEmployee}${inst?.paseoAgentId ? `（Paseo agentId ${inst.paseoAgentId}；完整时间线：paseo logs ${inst.paseoAgentId}）` : ''}`,
      '先核对任务分支/工作目录中的实际改动与已有 checkpoint，再继续；不要重复已完成且已验证的步骤。',
      log ? `\n---\n${log.slice(-cfg.handoverChars)}` : '（无可用会话日志）',
    ].join('\n');
    const holder = task.currentEmployee ?? inst?.id;
    if (await this.deps.workforce.revokeLease(task.id, task.currentEmployee!, reason, handover)) {
      report.revoked.push(task.id);
      // The sidecar may still hold a local claim whose heartbeat died first;
      // drop it or the instance stays un-claimable until the next restart.
      if (holder) this.deps.sidecar?.dropLease?.(holder, task.id);
      // Event point: a revoke/expire that released the scene's last reference reclaims it in
      // place; a recovery ref keeps the scene for the next holder. Never block the tick.
      const scene = task.row.worktree;
      if (scene) await this.deps.reclaimWorktrees?.({ trigger, treeId: scene.id, repo: scene.repo }).catch(() => undefined);
      this.log(`revoked ${task.id} from ${task.currentEmployee}: ${reason}`);
    }
  }

  /**
   * Retires through the shared gate (SYS-DISP R1). A refusal writes nothing: the instance keeps its session, credential and lease,
   * so the caller must not archive, detach or respawn it, and the tick reports it as refused instead of retired. Returns false then.
   */
  private async retireGated(inst: EmployeeInst, reason: string, kind: RetirementKind, report: TickReport): Promise<boolean> {
    try {
      await this.deps.workforce.retire(inst.id, reason, kind);
      return true;
    } catch (error) {
      if (!isRetireRefused(error)) throw error;
      report.refused?.push(inst.id);
      this.log(`retire ${inst.id} refused (${reason}): ${(error as Error).message}`);
      return false;
    }
  }

  /** Returns false when the gate refused the retirement; the session is then left in place (see retireGated). */
  private async retireBroken(inst: EmployeeInst, reason: string, defs: EmployeeDef[], report: TickReport, countFailure = true, kind: RetirementKind = 'failure'): Promise<boolean> {
    if (!await this.retireGated(inst, reason, kind, report)) return false;
    if (inst.paseoAgentId) this.deps.sidecar?.detachAgent(inst.paseoAgentId);
    // Revoke the identity and stop its process, keeping goal conversation history visible.
    if (inst.paseoAgentId && inst.workspaceScope && kind !== 'archive') await this.deps.paseo.stop(inst.paseoAgentId).catch(() => undefined);
    if (inst.paseoAgentId && !inst.workspaceScope) await this.deps.paseo.archive(inst.paseoAgentId).catch(() => undefined);
    await this.archiveInstScene(inst);
    report.retired.push(inst.id);
    this.log(`retired ${inst.id}: ${reason}`);
    const def = defs.find(d => d.id === inst.def);
    if (def && countFailure) await this.countDefFailure(def, report);
    return true;
  }

  /**
   * Home-bound insts park a Paseo workspace on their private comm dir; retiring
   * must archive it or orphaned workspaces pile up in the Paseo roster.
   * Tree-bound insts leave their workspace to the scene cleaner instead.
   */
  private async archiveInstScene(inst: EmployeeInst) {
    const home = this.deps.sidecar?.commDirFor(inst.id);
    if (!home || inst.cwd !== home) return;
    const workspaces = await this.deps.paseo.listWorkspaces().catch(() => [] as PaseoWorkspaceInfo[]);
    for (const w of workspaces.filter(w => w.cwd === home)) {
      await this.deps.paseo.archiveWorkspace(w.workspaceId).catch(() => undefined);
    }
  }

  /** A Paseo workspace holds the sessions of one goal: every task of a chain lands in its root's container. */
  private async sessionWorkspace(task: { id: string; title?: string } | undefined, cwd: string, repoHome: string): Promise<{ workspaceId?: string; workspaceTitle: string }> {
    const { paseo, workforce: wf } = this.deps;
    if (!task) return { workspaceTitle: MAINTENANCE_WORKSPACE };
    if (typeof wf.chainRoot !== 'function' || typeof paseo.createWorkspace !== 'function') return { workspaceTitle: workspaceTitleOf(task.title) };
    const root = await wf.chainRoot(task.id);
    const workspaceTitle = workspaceTitleOf(root.title);
    const known = root.workspaces.find(w => w.cwd === cwd);
    if (known && (await paseo.listWorkspaces()).some(w => w.workspaceId === known.id)) return { workspaceId: known.id, workspaceTitle };
    const workspaceId = await paseo.createWorkspace(workspaceTitle, cwd, repoHome);
    await wf.saveChainWorkspaces(root.id, [...root.workspaces.filter(w => w.cwd !== cwd), { cwd, id: workspaceId }]);
    return { workspaceId, workspaceTitle };
  }

  /** A finished goal's container goes once its last session is off the roster; archiving it ends whatever is still inside. */
  private async closeFinishedWorkspaces(insts: EmployeeInst[], retired: string[]) {
    const { paseo, workforce: wf } = this.deps;
    if (typeof wf.finishedChains !== 'function') return;
    const occupied = new Set(insts.filter(inst => !retired.includes(inst.id)).map(inst => inst.paseoWorkspace));
    for (const chain of await wf.finishedChains()) {
      const kept = chain.workspaces.filter(w => occupied.has(w.id));
      for (const workspace of chain.workspaces.filter(w => !occupied.has(w.id))) {
        try { await paseo.archiveWorkspace(workspace.id); }
        catch (error) { if (!goneSceneError(error)) { kept.push(workspace); this.log(`workspace ${workspace.id} kept: ${(error as Error).message}`); } }
      }
      if (kept.length !== chain.workspaces.length) await wf.saveChainWorkspaces(chain.id, kept);
    }
  }

  private async countDefFailure(def: EmployeeDef, report: TickReport) {
    const streak = await this.deps.workforce.defFailure(def.id);
    if (streak >= 3) {
      await this.deps.workforce.disableDef(def.id, `连续 ${streak} 次会话异常`);
      await this.notice(`def:${def.id}`, `员工定义 ${def.id}（${def.provider}/${def.model}）连续 ${streak} 次启动或运行异常，已自动停用。请检查该订阅/模型后在 employee_def 中重新启用。`, report);
    }
  }

  private async ownerNotices(tasks: SupervisedTask[], report: TickReport, nowSec: number = Date.now() / 1000) {
    const { owner } = this.deps;
    const live = new Set<string>();
    for (const task of tasks) {
      if (task.state === 'review' && task.reviewerRole === 'owner') {
        const key = `gate:${task.id}:${task.version}`;
        live.add(key);
        await this.notice(key, `关口待你决定：${task.title}（任务 ${task.id}）。查看：company owner inbox`, report);
      } else if (task.state === 'blocked' && task.blockedTo === 'owner') {
        const key = `question:${task.id}:${task.version}`;
        live.add(key);
        await this.notice(key, `员工需要你回答：${task.title}（任务 ${task.id}）。查看：company owner inbox`, report);
      }
    }
    for (const notice of await owner.openNotices()) {
      if (/^(gate|question):/.test(notice.key) && !live.has(notice.key)) await owner.resolveNotice(notice.key);
    }
  }

  /** True when the task kept bouncing between employee and owner and was handed to the owner instead of waking the owner again. */
  private async breakLoop(task: SupervisedTask, cfg: CompanyConfig, report: TickReport,
      prefetched?: { loops: number; reasons: string[] }): Promise<boolean> {
    if (cfg.blockLoopLimit <= 0) return false;
    const { owner } = this.deps;
    const { loops, reasons } = prefetched ?? await owner.blockLoops(task.id);
    if (loops < cfg.blockLoopLimit || !(await owner.escalateLooping(task, loops, reasons))) return false;
    report.decisions.push(`escalate-loop:${task.id}`);
    this.log(`task ${task.id} blocked on owner ${loops} times; loop recovery handled`);
    return true;
  }

  private lastAging = 0;
  private briefedOn = '';

  /** Re-raises gates and questions that have waited on the owner too long, with what they are holding up. */
  private async ownerAging(now: number, report: TickReport) {
    if (now - this.lastAging < 300) return;
    this.lastAging = now;
    const { owner } = this.deps;
    const live = new Set<string>();
    for (const item of await owner.waitingOnOwner()) {
      const hours = (now * 1000 - item.sinceMs) / 3_600_000;
      const level = agingLevel(hours);
      if (!level) continue;
      const key = `aging:${item.taskId}:${item.version}:${level}`;
      live.add(key);
      await this.notice(key, agingText(item, hours), report, { force: level >= 2 });
    }
    for (const notice of await owner.openNotices()) {
      if (notice.key.startsWith('aging:') && !live.has(notice.key)) await owner.resolveNotice(notice.key);
    }
  }

  /** The snapshot of this pass: the inputs it read, and the verdicts it recorded. */
  private async buildSnapshot(p: PassInputs): Promise<DispatchSnapshot> {
    const { workforce: wf, env, sidecar } = this.deps;
    return snapshotOf(p, { opsRepo: env.opsRepo, sidecar: !!sidecar, sckBin: env.sckBin,
      commDirFor: sidecar ? instId => sidecar.commDirFor(instId) : undefined, log: message => this.log(message) },
      [...this.verdicts.values()], wf);
  }

  /** One brief per local day, from the configured hour on; survives restarts via the stored notice key. `verdicts` are this pass's. */
  private async dailyBrief(now: number, cfg: CompanyConfig, report: TickReport, verdicts: DispatchVerdict[] = []) {
    if (cfg.ownerBriefHour < 0) return;
    const at = new Date(now * 1000);
    const date = localDate(at);
    if (at.getHours() < cfg.ownerBriefHour || this.briefedOn === date) return;
    const { owner } = this.deps;
    const key = `brief:${date}`;
    if (await owner.hasNotice(key)) { this.briefedOn = date; return; }
    const { workforce: wf } = this.deps;
    const quotaRows = await this.deps.quota?.().catch(() => [] as ProviderQuota[]) ?? [];
    const capacity = roleCapacity(await wf.defs(), quotaBlockedProviders(quotaRows, cfg, Date.now()), await wf.providerHealth(), now);
    const { summary, text } = renderBrief(await owner.briefData(now * 1000, date, capacity, verdicts));
    await this.notice(key, text, report, { force: true, popup: summary });
    this.briefedOn = date;
    for (const notice of await owner.openNotices()) {
      if (notice.key.startsWith('brief:') && notice.key !== key) await owner.resolveNotice(notice.key);
    }
  }

  private async notice(key: string, text: string, report: TickReport, opts: { force?: boolean; popup?: string } = {}) {
    if (!(await this.deps.owner.raiseNotice(key, text))) return;
    report.notices.push(key);
    if (!this.deps.notify) return;
    // Jev triage: a calibrated noul decides whether this notice deserves an immediate
    // desktop popup; the notice always lands in the owner inbox regardless. Fail-open.
    const jev = this.deps.jev;
    if (jev && !opts.force) {
      try {
        const cfg = await this.deps.workforce.config();
        if (cfg.jevNotifyTriage) {
          const pending = (await this.deps.owner.openNotices()).length;
          const { answers } = await jev.ask(
            { notice: { key, text }, pendingInOwnerInbox: pending },
            { urgent: { type: 'noul', instructions: '这条公司系统提醒需要立即弹窗打扰老板吗？（充值、闸门决策、员工严重异常算紧急；常规状态汇报可等老板自己看收件箱）' } });
          const noul = answers.urgent;
          if (noul?.type === 'noul' && (noul.noul ?? 1) < 0.5) {
            this.log(`jev triaged notice ${key} as non-urgent (${noul.noul?.toFixed(2)})`);
            return;
          }
        }
      } catch { /* fail-open: still popup */ }
    }
    await this.deps.notify('Surreal CK 公司', opts.popup ?? text).catch(() => undefined);
  }
}
