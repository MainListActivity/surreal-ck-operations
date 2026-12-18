import type { CoordinationRow } from './coordination.ts';

interface ObservationRef { taskId: string; eventId: string; at: string }
interface PersonWork {
  employee: string;
  held: number;
  observed: number;
  observationUnknown: number;
  submittedAwaitingReview: number;
  independentlyAccepted: number;
  lastActivity: ObservationRef | null;
}

export interface CoordinationWorkforce {
  basis: 'visible_tasks_only';
  people: PersonWork[];
  openWithoutHolder: { none: number; expired: number; unknown: number };
  reviewWithoutSubmitter: number;
  unknownStage: number;
  efficiency: 'not_assessed';
  quality: 'not_assessed';
}

const cmp = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const newer = (a: ObservationRef, b: ObservationRef): boolean =>
  (Date.parse(a.at) - Date.parse(b.at) || cmp(a.taskId, b.taskId) || cmp(a.eventId, b.eventId)) > 0;

/** 只汇总当前协调主体已经可见的投影，不查员工名册，不推断在线、效率或质量。 */
export function summarizeCoordinationWork(rows: readonly CoordinationRow[]): CoordinationWorkforce {
  const people = new Map<string, PersonWork>();
  const openWithoutHolder = { none: 0, expired: 0, unknown: 0 };
  let reviewWithoutSubmitter = 0, unknownStage = 0;
  const person = (employee: string): PersonWork => {
    const existing = people.get(employee);
    if (existing) return existing;
    const entry: PersonWork = { employee, held: 0, observed: 0, observationUnknown: 0,
      submittedAwaitingReview: 0, independentlyAccepted: 0, lastActivity: null };
    people.set(employee, entry);
    return entry;
  };
  for (const row of rows) {
    // 完工后的遗留租约字段不表示还在手；未能独立验收的 done 也不计入已验收。
    if (row.stage === 'accepted') {
      if (row.acceptance && row.submittedBy) person(row.submittedBy).independentlyAccepted++;
      continue;
    }
    if (row.stage === 'unaccepted') continue;
    if (row.stage === 'unknown') { unknownStage++; continue; }
    if (row.stage === 'review') {
      if (row.submittedBy) person(row.submittedBy).submittedAwaitingReview++;
      else reviewWithoutSubmitter++;
    }
    if (row.lease !== 'active' || !row.holder) {
      openWithoutHolder[row.lease === 'active' ? 'unknown' : row.lease]++;
      continue;
    }
    const p = person(row.holder);
    p.held++;
    const event = row.activity;
    if (!event || event.actor !== row.holder || !Number.isFinite(Date.parse(event.at))) {
      p.observationUnknown++;
      continue;
    }
    p.observed++;
    const ref = { taskId: row.id, eventId: event.id, at: event.at };
    if (!p.lastActivity || newer(ref, p.lastActivity)) p.lastActivity = ref;
  }
  return {
    basis: 'visible_tasks_only', people: [...people.values()].sort((a, b) => cmp(a.employee, b.employee)),
    openWithoutHolder, reviewWithoutSubmitter, unknownStage,
    // 没有工作量基准、分段工时、跨轮返工记录与独立质量判断，不能把计数换算成个人评分。
    efficiency: 'not_assessed', quality: 'not_assessed',
  };
}
