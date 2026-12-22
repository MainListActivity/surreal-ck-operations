/**
 * 严重故障单（critical / [P0]）升级与派工停滞展示的共用规则。
 * 纯函数、无运行环境依赖，执行端与老板端页面共用；不引入任何外发通道。
 */

export const INCIDENT_ESCALATION_LEVEL1_MS = 30 * 60_000;
export const INCIDENT_ESCALATION_LEVEL2_MS = 4 * 60 * 60_000;

/** 生产演练固定键与标题（标题必须注明「演练」）。 */
export const INCIDENT_ESCALATION_DRILL_KEY = 'drill:incident-escalation:p0';
export const INCIDENT_ESCALATION_DRILL_ALERT_TITLE = '【演练】P0 故障单两级升级';
/** 严重告警建单后由 ops_alert 加上 [P0] 前缀。 */
export const INCIDENT_ESCALATION_DRILL_TITLE = '[P0] 【演练】P0 故障单两级升级';

export type IncidentEscalationLevel = 0 | 1 | 2;

/** 以建单时间为起点，返回此刻还需执行的升级级别（只升不降，各自去重由调用方落库保证）。 */
export function dueEscalationLevels(input: { createdAt: number; now: number; currentLevel: number; regressed: boolean }): Array<1 | 2> {
  const { createdAt, now, currentLevel, regressed } = input;
  if (!Number.isFinite(createdAt) || !Number.isFinite(now)) return [];
  const age = now - createdAt;
  const due: Array<1 | 2> = [];
  if (currentLevel < 1 && age >= INCIDENT_ESCALATION_LEVEL1_MS) due.push(1);
  if (currentLevel < 2 && (age >= INCIDENT_ESCALATION_LEVEL2_MS || regressed)) due.push(2);
  return due;
}

const timeMs = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  if (value && typeof value === 'object' && 'toDate' in value && typeof (value as { toDate?: unknown }).toDate === 'function') {
    return (value as { toDate(): Date }).toDate().getTime();
  }
  return NaN;
};

/** 只处理上线后新建的严重故障单：新建时写入 policy=1，且创建时级别为 critical 或标题为 [P0]。 */
export function isEscalatableIncident(task: Record<string, unknown>): boolean {
  if (task.type !== 'incident') return false;
  if (task.incident_escalation_policy !== 1) return false;
  const severe = task.incident_severity === 'critical' || (typeof task.title === 'string' && task.title.startsWith('[P0] '));
  if (!severe) return false;
  return Number.isFinite(timeMs(task.created_at));
}

export function isIncidentRed(task: Record<string, unknown>): boolean {
  if (task.incident_red === true) return true;
  const level = Number(task.incident_escalation_level ?? 0);
  return Number.isFinite(level) && level >= 2;
}

export interface EscalationBadge {
  text: string;
  tone: 'warn' | 'red';
}

/** 老板端列表/详情上的升级标记；第二级标红。 */
export function incidentEscalationBadge(task: Record<string, unknown>): EscalationBadge | undefined {
  if (isIncidentRed(task)) return { text: 'P0 标红 · 已升级至第二级', tone: 'red' };
  const level = Number(task.incident_escalation_level ?? 0);
  if (level >= 1 || task.incident_priority_boost === true) {
    const substitute = typeof task.incident_substitute === 'string' && task.incident_substitute ? task.incident_substitute : undefined;
    return substitute
      ? { text: `P0 已升级（替补 ${substitute}）`, tone: 'warn' }
      : { text: 'P0 已升级（优先，缺替补）', tone: 'warn' };
  }
  return undefined;
}

export type DispatchStallReason =
  | 'paused' | 'budget' | 'resources' | 'scheduling-unavailable'
  | 'update_drain' | 'skipped_streak' | 'tick_failed' | 'no_available_employee' | 'runner_offline';

const STALL_REASON_TEXT: Record<string, string> = {
  paused: '老板暂停了派工',
  budget: '所有订阅额度耗尽或限流',
  resources: '宿主机资源不足（内存或磁盘低于下限）',
  'scheduling-unavailable': '派工优先级/等待历史暂不可读',
  update_drain: '执行端更新排空，暂不领取新任务',
  skipped_streak: '派工连续跳过',
  tick_failed: '派工 tick 失败',
  no_available_employee: '没有可用员工（无符合条件的空闲员工）',
  runner_offline: '执行端离线（心跳超时）',
};

/** 老板端显示的停滞原因；未知代码原样显示，细节补充在括号里。 */
export function dispatchStallReasonText(reason: string | undefined, detail?: string): string {
  if (!reason) return '原因未知';
  const base = STALL_REASON_TEXT[reason] ?? reason;
  return detail ? `${base}（${detail}）` : base;
}

/** 已停时长文案（按整分钟向下取整，小时+分钟）。 */
export function formatWaitDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return '不足 1 分钟';
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${minutes} 分钟`;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

export interface DispatchStallView {
  stalled?: boolean;
  reason?: string;
  detail?: string;
  since?: unknown;
  at?: unknown;
  skipped?: string;
  consecutive?: number;
}

export interface DispatchStallSummary {
  stalled: boolean;
  reasonText: string;
  durationText: string;
}

/** 老板端停滞提示：原因 + 已停多久。 */
export function summarizeDispatchStall(stall: DispatchStallView | undefined, now: number): DispatchStallSummary | undefined {
  if (!stall?.stalled) return undefined;
  const since = timeMs(stall.since ?? stall.at);
  const detail = typeof stall.detail === 'string' && stall.detail ? stall.detail : undefined;
  return {
    stalled: true,
    reasonText: dispatchStallReasonText(stall.reason, detail),
    durationText: Number.isFinite(since) ? `已停 ${formatWaitDuration(Math.max(0, now - since))}` : '已停时长未知',
  };
}
