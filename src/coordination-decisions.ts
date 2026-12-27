/**
 * coordination_task 的只读裁决摘要投影：从真实 audit 的 return/accept/owner_approve 行提取正文与来源。
 * 不改任务状态、权限或验收语义；不新增表或工具；正文只做有界脱敏。
 */
import { RecordId } from 'surrealdb';
import { isoDateTimeOf } from './iso-time.ts';
import { redactText } from './ops/redact.ts';

const recordText = (value: unknown): string => value instanceof RecordId ? value.toString() : String(value ?? '');
const keyOf = (value: unknown): string | undefined => value instanceof RecordId ? String(value.id)
  : typeof value === 'string' ? value.replace(/^(?:task|project|employee):/, '') : undefined;
const isoOf = isoDateTimeOf;

/**
 * 只读裁决摘要（coordination_task）：从真实审计行提取 QA 退回/验收正文与来源。
 * 与 reports 自报分开；不改变任务状态、权限或验收语义，也不把协调席退回写成独立 QA 裁决。
 * - 协调席（actor 以 coordinator: 开头，或非 employee 记录且非当前验收人的 return）记为 coordination_return（返工/补证），
 *   不是独立 QA；owner_approve 记为 owner 裁决；
 * - 员工 return / accept 只在 actor 是任务当前验收人且非提交人时记为 independent_qa（独立 QA），
 *   历史行保留原 action/version/at，是否对应当前版本由 current 标明，不据此声称当前已通过；
 * - 正文先按既有 redactText 脱敏，并对跨 SQL 切片边界的未闭合私钥/JWT/Bearer/URL 账号口令兜底遮蔽，
 *   再截断到 1000 字符；无正文为空串，不编造。
 */
const DECISION_TEXT_LIMIT = 1000;
const DECISION_ROWS = 20;
const DECISION_KEEP = 5;
const DECISION_BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const DECISION_URL_CREDENTIAL = /(?<![a-z0-9+.-])(?=([a-z0-9+.-]*[a-z][a-z0-9+.-]*))\1:\/\/[^\s/?#@"']+@/gi;
const DECISION_URL_UNCLOSED_CREDENTIAL = /(?<![a-z0-9+.-])(?=([a-z0-9+.-]*[a-z][a-z0-9+.-]*))\1:\/\/[^\s/?#@"']*:[^\s/?#@"']*$/gi;
const DECISION_KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{8,}/g;
// SQL 只取前 4000 字符，完整私钥/JWT/URL 凭证可能被切在边界上；未闭合形状必须从敏感起点遮蔽到末尾。
const DECISION_UNCLOSED_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/;
const DECISION_PARTIAL_JWT = /\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)*/g;
export const redactProjectionText = (value: string): string => redactText(value)
  .replace(DECISION_UNCLOSED_PRIVATE_KEY, '[redacted]')
  .replace(DECISION_PARTIAL_JWT, '[redacted]')
  .replace(DECISION_BEARER, 'Bearer [redacted]')
  .replace(DECISION_URL_CREDENTIAL, '$1://[redacted]@')
  .replace(DECISION_URL_UNCLOSED_CREDENTIAL, '$1://[redacted]')
  .replace(DECISION_KEY_SHAPE, '[redacted]');
const summaryTextOf = (evidence: unknown): string => {
  if (typeof evidence !== 'string') return '';
  return redactProjectionText(evidence).slice(0, DECISION_TEXT_LIMIT);
};
const tableOfRecord = (value: unknown): string | undefined => {
  if (value instanceof RecordId) {
    const table = (value as unknown as { tb?: unknown }).tb;
    if (typeof table === 'string') return table;
    const text = String(value);
    const colon = text.indexOf(':');
    return colon > 0 ? text.slice(0, colon) : undefined;
  }
  if (typeof value === 'string') {
    const colon = value.indexOf(':');
    if (colon > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value.slice(0, colon))) return value.slice(0, colon);
  }
  return undefined;
};
const actorNameOf = (value: unknown): string | undefined => {
  if (value instanceof RecordId) return String(value.id);
  if (typeof value === 'string' && value !== '') return value.replace(/^(?:employee|owner|auditor):/, '');
  return undefined;
};
const numericOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

interface CoordinationDecisionSource {
  decision: 'return' | 'accept' | 'owner_approve';
  /** qa：员工流转 return/accept 行（是否独立 QA 看 source/independentQa）；owner：老板批准；coordination：协调席返工/补证（不是独立 QA）。 */
  kind: 'qa' | 'owner' | 'coordination';
  independentQa: boolean;
  action: string;
  actor: string;
  actorTable: string | null;
  version: number | null;
  at: string;
  text: string;
}

export type CoordinationDecisionSourceKind = 'independent_qa' | 'coordinator' | 'owner' | 'unknown';

export interface CoordinationDecision extends CoordinationDecisionSource {
  id: string;
  /** 来源：仅任务当前验收人（非提交人）签署的 QA 裁决为 independent_qa；协调席返工为 coordinator。 */
  source: CoordinationDecisionSourceKind;
  /** 协调席返工/补证与任务自己的状态分开命名，避免被读成独立 QA 退回。 */
  verdict: 'qa_return' | 'qa_accept' | 'owner_approve' | 'coordination_return';
  /** true：审计行 version 与任务当前 version 一致；false：历史裁决，不代表当前状态。 */
  current: boolean;
  /** 只有独立 QA 通过、且任务当前为 done、且这条是任务当前版本的最终通过时才为 false；其余都不能当作当前已通过。 */
  superseded: boolean;
  /** 正文缺失或为空时 unknown，不编造。 */
  textStatus: 'available' | 'unknown';
}

/**
 * 从真实 audit 行生成有界裁决摘要（最多 5 条，最新在前）。任务当前状态只读快照，不因历史行改变。
 * 流转审计行上的 version 是落库后的任务版本：只有与任务当前 version 相同的裁决行才算 current。
 * 导出的纯函数供 coordination.test.ts 直接测试，不查库、不写库。
 */
export function coordinationDecisionsOf(
  task: Record<string, unknown>, rows: readonly Record<string, unknown>[],
): CoordinationDecision[] {
  const state = typeof task.state === 'string' ? task.state : '';
  const reviewerRole = typeof task.reviewer_role === 'string' ? task.reviewer_role : '';
  const taskVersion = numericOrNull(task.version);
  const submittedBy = keyOf(task.submitted_by);
  const acceptedBy = keyOf(task.accepted_by);
  const candidates = (rows ?? []).slice(0, DECISION_ROWS).flatMap((row): Array<CoordinationDecisionSource & { id: string }> => {
    const action = typeof row.action === 'string' ? row.action : '';
    if (action !== 'return' && action !== 'accept' && action !== 'owner_approve') return [];
    const id = recordText(row.id);
    const actor = actorNameOf(row.actor) ?? '';
    const table = tableOfRecord(row.actor) ?? null;
    const version = numericOrNull(row.version);
    const at = isoOf(row.at);
    const text = summaryTextOf(row.evidence);
    if (actor.startsWith('coordinator:') || table === 'coordinator' || table === 'coordinator_principal') {
      return [{ id, decision: 'return' as const, kind: 'coordination' as const, independentQa: false,
        action, actor, actorTable: table, version, at, text }];
    }
    if (action === 'owner_approve') {
      return [{ id, decision: 'owner_approve' as const, kind: 'owner' as const, independentQa: false,
        action, actor, actorTable: table, version, at, text }];
    }
    // 真实员工流转把 actor 写成 employee 记录；协调席 coordination_return 的 actor 是授权主体（纯字符串）。
    // 非员工记录、也不是当前验收人的 return 一律按协调席返工/其他处理，不能当成独立 QA。
    if (action === 'return' && table !== 'employee' && actor !== acceptedBy) {
      return [{ id, decision: 'return' as const, kind: 'coordination' as const, independentQa: false,
        action, actor, actorTable: table, version, at, text }];
    }
    return [{ id, decision: action as 'return' | 'accept', kind: 'qa' as const, independentQa: false,
      action, actor, actorTable: table, version, at, text }];
  });
  return candidates.slice(0, DECISION_KEEP).map((item) => {
    // 流转审计的 version 是落库后的任务版本：只有与当前任务版本相同的裁决才算当前行。
    const current = item.version !== null && taskVersion !== null && item.version === taskVersion;
    const independent = item.kind === 'qa' && reviewerRole === 'qa' && acceptedBy !== null && item.actor === acceptedBy
      && !(submittedBy !== null && item.actor === submittedBy);
    const verdict: CoordinationDecision['verdict'] = item.kind === 'coordination' ? 'coordination_return'
      : item.kind === 'owner' ? 'owner_approve'
      : item.decision === 'accept' ? 'qa_accept' : 'qa_return';
    const acceptedNow = independent && item.decision === 'accept'
      && state === 'done' && taskVersion !== null && item.version === taskVersion;
    const source: CoordinationDecisionSourceKind = item.kind === 'coordination' ? 'coordinator'
      : item.kind === 'owner' ? 'owner'
      : independent ? 'independent_qa' : 'unknown';
    return {
      ...item, source, independentQa: independent, verdict, current, superseded: !acceptedNow,
      textStatus: item.text === '' ? 'unknown' : 'available',
    } satisfies CoordinationDecision;
  });
}
