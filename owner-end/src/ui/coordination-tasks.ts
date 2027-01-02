import type { ReportAsset } from './coordination-report.ts';

export const STATES = ['blocked', 'awaiting_reply', 'claimed', 'queued', 'open', 'done'] as const;
export type TaskState = typeof STATES[number];
export type StatusFilter = 'all' | TaskState;
export const stateNames: Record<StatusFilter, string> = {
  all: '全部', blocked: '受阻', awaiting_reply: '待回复', claimed: '执行中', queued: '排队中', open: '待派发', done: '已结案',
};
export const actionNames: Record<string, string> = {
  coordinator_open: '协调者新建', owner_open: '老板新建', owner_message: '老板留言', dispatch: '派发指令',
  claim: '领取指令', block: '上报阻塞', supplement: '补充指令', report: '提交报告', rework: '退回重做', next: '下一指令',
  accept: '验收通过', owner_cancel:'老板已取消', reply_owner: '回复老板', lease_expired: '租约到期', session_revoked: '会话吊销',
};

export interface TaskRow {
  taskId: string; title: string; state: TaskState; version: number; project: string; projectLabel?: string; scope: string;
  coordinatorId?: string; clientKind?: string; coordinatorSub: string; coordinatorLabel?: string; coordinatorIdentityKey?: string;
  executorSub?: string; executorLabel?: string; executorIdentityKey?: string;
  updatedAt?: string; latestAction?: { action: string; message?: string; at?: string } | null; hasReport: boolean;
}
export interface TaskList { tasks: TaskRow[]; counts: Record<StatusFilter, number>; nextCursor?: string }
export interface AuditEvent {
  eventKey: string; version: number; at?: string; action: string; actor: string; state?: TaskState; title?: string;
  message?: string; reportMarkdown?: string; assets?: ReportAsset[];
}
export interface AuditList { events: AuditEvent[]; nextCursor?: string }
export interface TaskFilters { project: string; coordinatorId: string; coordinatorSub: string; executorSub: string; keyword: string }
export function filtersOf(params: Record<string,string>): TaskFilters {
  return { project: params.project ?? '', coordinatorId: params.coordinatorId ?? '', coordinatorSub: params.coordinatorSub ?? '', executorSub: params.executorSub ?? '', keyword: params.keyword ?? '' };
}
export function filterArgs(filters: TaskFilters, state: StatusFilter): Record<string,string> {
  const args: Record<string,string> = {};
  for (const [key,v] of Object.entries(filters)) if (v.trim()) args[key] = v.trim();
  if (state !== 'all') args.state = state;
  return args;
}
export function shortSub(s?: string): string {
  if (!s) return '待分配';
  return s.length <= 5 ? s[0] + '…' : s.slice(0, Math.min(8, Math.floor(s.length/2))) + '…' + s.slice(-3);
}
export function readState(value: string | undefined): StatusFilter {
  return STATES.includes(value as TaskState) ? value as TaskState : 'all';
}
/** Preserve immutable records; overlap across page boundaries is never a second event. */
export function timelineOf(pages: AuditList[]): AuditEvent[] {
  const seen = new Map<string, AuditEvent>();
  for (const page of pages) for (const e of page.events) if (!seen.has(e.eventKey)) seen.set(e.eventKey, e);
  return [...seen.values()].sort((a,b) => a.version-b.version || a.eventKey.localeCompare(b.eventKey));
}
