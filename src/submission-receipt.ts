import { createHash } from 'node:crypto';
import { clip, redactText } from './ops/redact.ts';

/**
 * 交卷回执的三态投影。
 *
 * 一轮受管执行只产生一个交卷结论，而「交卷工具返回 ok」「结果文件暂存」「外发通知还是草稿」
 * 都不等于已经入审：只有权威审计里的 submit/owner_submit 才算入审。暂存与入审之间一旦被打断
 * （调度回收、租约被撤、通道回滚），这一轮的结论必须仍然可辨：同任务的新持有人只读核实到旧轮
 * 做过什么、交到哪一步，并看见旧轮与当前投递的边界。
 */
export type SubmissionState = 'staged' | 'submitted' | 'interrupted' | 'none';

export const SUBMISSION_LABELS: Record<SubmissionState, string> = {
  staged: '仅暂存，结束本轮后送审',
  submitted: '已入审',
  interrupted: '中断待核实/未入审',
  none: '本轮暂无交卷记录',
};

/** Holder-only and local to the current managed round. Not an audit action or proof of submission. */
const FORMAL_SUBMIT_NEXT = {
  github_repository_missing: '请让项目负责人核对工单绑定的 GitHub 仓库。取得同一提交、同一验收环境的正式 CI 证据后再送审；当前仍未入审。',
  acceptance_environment_mismatch: '按工单声明的验收环境补齐同一提交的已验证证据，再送审；不要切换环境或使用别的提交。',
  acceptance_head_mismatch: '核对正式 PR 的当前提交与执行端提交。以当前正式提交重新取得验收证据后再送审。',
  verified_evidence_missing: '在当前工单查看所缺验收项，补齐同一提交、同一环境的正式证据后再送审。',
  ci_pending: '等待当前提交的正式 CI 结果。暂存不是入审，无需为了催结果重复交卷。',
  ci_failed: '查看当前提交的失败 CI 检查，修复并重跑正式检查后再送审。',
  refusal_detail_unavailable: '执行端没有收到可展示的具体拒绝项，请按当前工单查看验收要求或上报协调席；不要把暂存当作入审。',
} as const;
export type FormalSubmitReason = keyof typeof FORMAL_SUBMIT_NEXT;
export interface FormalSubmitDiagnostic {
  reason: FormalSubmitReason;
  acIds?: string[];
}
export interface FormalSubmitRefusal extends FormalSubmitDiagnostic {
  phase: 'formal-submit';
  status: 'not-in-review';
  nextStep: string;
}
const objectOf = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/** Never propagate server text, task text, paths or raw details, including when loading a durable local row. */
function normalizeFormalSubmitDiagnostic(value: unknown): FormalSubmitDiagnostic | undefined {
  const record = objectOf(value);
  if (!record || typeof record.reason !== 'string' || !Object.hasOwn(FORMAL_SUBMIT_NEXT, record.reason)) return undefined;
  const reason = record.reason as FormalSubmitReason;
  const acIds = Array.isArray(record.acIds) ? [...new Set(record.acIds.filter((id): id is string =>
    typeof id === 'string' && /^AC-[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(id) && redactText(id) === id))].slice(0, 8) : [];
  return { reason, ...(acIds.length ? { acIds } : {}) };
}

/** Preserve only coded facts. Errors without a definite refusal cannot imply that a write failed. */
export function diagnosticFromFormalSubmitError(error: unknown): FormalSubmitDiagnostic | undefined {
  const err = objectOf(error);
  const details = objectOf(err?.details);
  const explicit = normalizeFormalSubmitDiagnostic(details?.formalSubmit);
  if ((err?.code === 'invalid' || err?.code === 'conflict') && explicit) return explicit;
  if (err?.code === 'invalid' && details?.phase === 'submit' && Array.isArray(details.unmet)) {
    return normalizeFormalSubmitDiagnostic({ reason: 'verified_evidence_missing', acIds: details.unmet.map(item => objectOf(item)?.acId) });
  }
  if (err?.code === 'ci_pending' || err?.code === 'ci_failed') return { reason: err.code };
  if (err?.code === 'invalid') return { reason: 'refusal_detail_unavailable' };
  return undefined;
}
export function currentFormalSubmitRefusal(value: unknown): FormalSubmitRefusal | undefined {
  const diagnostic = normalizeFormalSubmitDiagnostic(value);
  if (!diagnostic) return undefined;
  return { ...diagnostic, phase: 'formal-submit', status: 'not-in-review', nextStep: FORMAL_SUBMIT_NEXT[diagnostic.reason] };
}

/** 暂存检查点在审计里的动作名：与 submit/owner_submit 不同名，读侧不会把暂存读成入审。 */
export const STAGED_AUDIT_ACTION = 'submit_staged';

/** 权威入审动作：只有它们能证明某一轮真的入审了。其余审计动作（催报草稿、通知、复核结论）都不算。 */
export const AUTHORITATIVE_SUBMIT_ACTIONS = ['submit', 'owner_submit'] as const;

/** 暂存摘要进审计前先脱敏再截断：交接窗口与只读入口只看见必要的那一段。 */
export const STAGED_EXCERPT_CHARS = 300;

/** 只读入口带出的旧轮回执上限：最近的几轮足够核实，更早的轮次只留在审计里。 */
export const HISTORY_LIMIT = 5;

/** 任务当前的投递边界：当前投递与 fence 决定「这一轮是不是现在这一轮」。 */
export interface SubmissionBoundary {
  deliveryId?: string;
  fence?: number;
  taskState?: string;
}

/** 一轮投递的交卷回执。 */
export interface SubmissionRound {
  /** 本轮投递号；上线前的历史权威行没有这个字段（undefined）。 */
  delivery?: string;
  fence?: number;
  state: SubmissionState;
  label: string;
  /** current：当前投递；previous：旧轮投递。 */
  boundary: 'current' | 'previous';
  at?: number;
  /** 暂存结论的摘要指纹与脱敏片段：新持有人只读核实到必要的那一段。 */
  summaryDigest?: string;
  summaryExcerpt?: string;
  sha?: string;
  /** 耐久检查点或权威审计行的引用。 */
  auditRef?: string;
  /** 证明它入审了的权威动作名。 */
  confirmedBy?: string;
  note: string;
}

export interface SubmissionView {
  state: SubmissionState;
  label: string;
  deliveryId?: string;
  fence?: number;
  taskState?: string;
  /** 当前投递的回执（没有则 undefined）。 */
  current?: SubmissionRound;
  /** 旧轮投递的回执，最新在前：只读核实用，不构成任何入审。 */
  history: SubmissionRound[];
  note: string;
}

export const stagedDigest = (text: string): string => createHash('sha256').update(text).digest('hex');

/** 脱敏后的摘要片段：交接只带必要的那一段，凭证形状的内容先抹掉。 */
export const stagedExcerpt = (text: string): string => clip(redactText(text).replace(/\s+/g, ' ').trim(), STAGED_EXCERPT_CHARS);

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const atOf = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export interface SubmissionAuditRow {
  id?: unknown;
  action?: unknown;
  delivery?: unknown;
  staged_action?: unknown;
  fence?: unknown;
  at?: unknown;
  version?: unknown;
  evidence?: unknown;
  summary_digest?: unknown;
  sha?: unknown;
}

interface StagedInfo {
  delivery: string;
  fence?: number;
  at?: number;
  excerpt?: string;
  digest?: string;
  sha?: string;
  id?: string;
}

interface ConfirmInfo {
  action: string;
  at?: number;
  id?: string;
}

/**
 * 三态投影。
 *
 * - 已入审：该投递在权威审计里有投递号完全一致的 submit/owner_submit。工具 ok、暂存文件与外发
 *   草稿都不算；别的投递号的权威行也不能替这一轮入审。
 * - 仅暂存：暂存检查点属于当前投递，且还没有权威入审动作。
 * - 中断待核实/未入审：暂存检查点属于旧轮投递，没有对应的权威入审动作——是否入审未知，需要
 *   人工核实，且不得据此自动接纳或复投。
 */
export function buildSubmission(boundary: SubmissionBoundary, rows: SubmissionAuditRow[]): SubmissionView {
  const staged = new Map<string, StagedInfo>();
  const confirmed = new Map<string, ConfirmInfo>();
  let legacy: ConfirmInfo | undefined;

  for (const row of rows) {
    const action = text(row.action);
    if (!action) continue;
    const at = atOf(row.at);
    if (action === STAGED_AUDIT_ACTION) {
      const delivery = text(row.delivery);
      if (!delivery) continue; // 没有投递边界的暂存行无法归属到任何一轮
      const info: StagedInfo = {
        delivery, fence: number(row.fence), at,
        excerpt: text(row.evidence), digest: text(row.summary_digest), sha: text(row.sha), id: text(row.id),
      };
      const prior = staged.get(delivery);
      // 同一投递只留最新的一条：同号重启后新成果不被旧成果覆盖。
      if (!prior || (at ?? 0) >= (prior.at ?? 0)) staged.set(delivery, info);
      continue;
    }
    if (!(AUTHORITATIVE_SUBMIT_ACTIONS as readonly string[]).includes(action)) continue;
    const delivery = text(row.delivery);
    if (!delivery) {
      // 早于投递边界上线的历史权威行没有投递号：无法归属到某一轮，只作为独立的历史事实。
      if (!legacy || (at ?? 0) >= (legacy.at ?? 0)) legacy = { action, at, id: text(row.id) };
      continue;
    }
    const prior = confirmed.get(delivery);
    if (!prior || (at ?? 0) >= (prior.at ?? 0)) confirmed.set(delivery, { action, at, id: text(row.id) });
  }

  const rounds: SubmissionRound[] = [];
  for (const delivery of new Set([...staged.keys(), ...confirmed.keys()])) {
    const stagedInfo = staged.get(delivery);
    const confirm = confirmed.get(delivery);
    // 只有投递号完全一致的权威行才证明这一轮入审。
    const state: SubmissionState = confirm ? 'submitted' : delivery === boundary.deliveryId ? 'staged' : 'interrupted';
    const at = Math.max(stagedInfo?.at ?? 0, confirm?.at ?? 0) || undefined;
    const current = delivery === boundary.deliveryId;
    rounds.push({
      delivery, ...(stagedInfo?.fence !== undefined ? { fence: stagedInfo.fence } : {}),
      state, label: SUBMISSION_LABELS[state], boundary: current ? 'current' : 'previous',
      ...(at !== undefined ? { at } : {}),
      ...(stagedInfo?.digest ? { summaryDigest: stagedInfo.digest } : {}),
      // 摘要片段只给还没核实的轮次：要核实的那一轮才需要看见交了什么；已入审的轮次留指纹与审计引用即可。
      ...(stagedInfo?.excerpt && !confirm ? { summaryExcerpt: stagedInfo.excerpt } : {}),
      ...(stagedInfo?.sha ? { sha: stagedInfo.sha } : {}),
      ...(confirm?.id ? { auditRef: confirm.id } : stagedInfo?.id ? { auditRef: stagedInfo.id } : {}),
      ...(confirm ? { confirmedBy: confirm.action } : {}),
      note: submissionNote(state, delivery, boundary.deliveryId, confirm?.action, confirm?.id ?? stagedInfo?.id),
    });
  }
  if (legacy) {
    rounds.push({
      state: 'submitted', label: SUBMISSION_LABELS.submitted, boundary: 'previous',
      ...(legacy.at !== undefined ? { at: legacy.at } : {}),
      ...(legacy.id ? { auditRef: legacy.id } : {}), confirmedBy: legacy.action,
      note: submissionNote('submitted', undefined, boundary.deliveryId, legacy.action, legacy.id),
    });
  }
  rounds.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

  const current = rounds.find(round => round.boundary === 'current');
  const allHistory = rounds.filter(round => round.boundary !== 'current');
  const history = allHistory.slice(0, HISTORY_LIMIT);
  const state = topState(current, allHistory, boundary);
  return {
    state, label: SUBMISSION_LABELS[state],
    ...(boundary.deliveryId ? { deliveryId: boundary.deliveryId } : {}),
    ...(boundary.fence !== undefined ? { fence: boundary.fence } : {}),
    ...(boundary.taskState ? { taskState: boundary.taskState } : {}),
    ...(current ? { current } : {}),
    history,
    note: viewNote(state, boundary, current, history, allHistory.length),
  };
}

/**
 * 顶层状态：当前投递有结论就看它；当前投递还在跑但没有结论时，看上一轮是否仍未核实——
 * 未核实的旧轮必须显式说「中断待核实」，不能被一句「暂无记录」盖过去。
 */
const topState = (current: SubmissionRound | undefined, history: SubmissionRound[], boundary: SubmissionBoundary): SubmissionState => {
  if (current) return current.state;
  const newest = history[0];
  if (!newest) return 'none';
  if (boundary.deliveryId) return newest.state === 'interrupted' ? 'interrupted' : 'none';
  return newest.state;
};

/** 一条回执的中文说明：说清这一轮交到哪一步，以及凭什么这么说。 */
export const submissionNote = (
  state: SubmissionState, delivery: string | undefined, currentDelivery: string | undefined, action?: string, ref?: string,
): string => {
  const where = delivery ? `投递 ${delivery}` : '历史投递（未记录投递号）';
  const tail = ref ? `（审计 ${ref}）` : '';
  if (state === 'submitted') return `已入审：${where} 的权威审计动作 ${action ?? 'submit'} 已写入${tail}。`;
  if (state === 'staged') return `仅暂存：${where} 的交卷结论已暂存${tail}，结束本轮后由执行端送审；尚无权威审计动作，不代表已入审。`;
  return `中断待核实/未入审：${where} 只有暂存结论${tail}，没有对应的权威入审动作，是否入审未知，需人工核实；当前投递 ${currentDelivery ?? '无'}，不得据此自动接纳、复投或跨版本重发。`;
};

const viewNote = (
  state: SubmissionState, boundary: SubmissionBoundary, current: SubmissionRound | undefined,
  history: SubmissionRound[], historyCount: number,
): string => {
  const parts: string[] = [];
  parts.push(`当前投递 ${boundary.deliveryId ?? '无'}${boundary.fence !== undefined ? `（fence ${boundary.fence}）` : ''}${boundary.taskState ? `，任务状态 ${boundary.taskState}` : ''}。`);
  parts.push('只有权威审计里的 submit/owner_submit 算已入审；交卷工具返回 ok、结果暂存与未送达的外发草稿都不算。');
  if (current) parts.push(current.note);
  const interrupted = history.find(round => round.state === 'interrupted');
  if (interrupted) parts.push(interrupted.note);
  if (historyCount) parts.push(`另有 ${historyCount} 轮旧投递的交卷回执可只读核实${historyCount > HISTORY_LIMIT ? `（此处只带最近 ${HISTORY_LIMIT} 轮，更早的仍在审计里）` : ''}。`);
  return parts.join('');
};
