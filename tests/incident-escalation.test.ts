import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INCIDENT_ESCALATION_DRILL_TITLE, INCIDENT_ESCALATION_LEVEL1_MS, INCIDENT_ESCALATION_LEVEL2_MS,
  dispatchStallReasonText, dueEscalationLevels, formatWaitDuration, incidentEscalationBadge,
  isEscalatableIncident, isIncidentRed,
} from '../src/incident-escalation-shared.ts';
import { orderWork, type SchedulingFact } from '../src/dispatcher/scheduling.ts';
import { recoveryBaseKey } from '../src/incident-recovery.ts';

const base = { type: 'incident', incident_escalation_policy: 1, incident_severity: 'critical', title: '[P0] 线上故障', created_at: '2026-12-21T00:00:00Z' };

test('30 分钟与 4 小时边界：恰好到点才算，未到点不升级', () => {
  const createdAt = Date.parse('2026-12-21T00:00:00Z');
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS - 1, currentLevel: 0, regressed: false })).toEqual([]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL1_MS, currentLevel: 0, regressed: false })).toEqual([1]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS - 1, currentLevel: 1, regressed: false })).toEqual([]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS, currentLevel: 1, regressed: false })).toEqual([2]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS, currentLevel: 0, regressed: false })).toEqual([1, 2]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + INCIDENT_ESCALATION_LEVEL2_MS, currentLevel: 2, regressed: false })).toEqual([]);
});

test('有进展后又回到等待直接触发第二级；重复评估不重复升级', () => {
  const createdAt = Date.parse('2026-12-21T00:00:00Z');
  expect(dueEscalationLevels({ createdAt, now: createdAt + 60_000, currentLevel: 0, regressed: true })).toEqual([2]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + 60_000, currentLevel: 1, regressed: true })).toEqual([2]);
  expect(dueEscalationLevels({ createdAt, now: createdAt + 60_000, currentLevel: 2, regressed: true })).toEqual([]);
});

test('只认上线后新建的 critical / [P0] 故障单', () => {
  expect(isEscalatableIncident(base)).toBe(true);
  expect(isEscalatableIncident({ ...base, incident_escalation_policy: undefined })).toBe(false);
  expect(isEscalatableIncident({ ...base, incident_escalation_policy: 0 })).toBe(false);
  expect(isEscalatableIncident({ ...base, type: 'task' })).toBe(false);
  expect(isEscalatableIncident({ ...base, incident_severity: 'warning', title: '普通告警' })).toBe(false);
  expect(isEscalatableIncident({ ...base, incident_severity: 'warning', title: '[P0] 标题仍然严重' })).toBe(true);
  expect(isEscalatableIncident({ ...base, created_at: 'not-a-date' })).toBe(false);
});

test('老板端标红：第二级或 red 标记为红，第一级只提示升级', () => {
  expect(isIncidentRed({ incident_escalation_level: 1 })).toBe(false);
  expect(isIncidentRed({ incident_escalation_level: 2 })).toBe(true);
  expect(isIncidentRed({ incident_red: true })).toBe(true);
  expect(incidentEscalationBadge({ incident_escalation_level: 1, incident_priority_boost: true })).toEqual({ text: 'P0 已升级（优先，缺替补）', tone: 'warn' });
  expect(incidentEscalationBadge({ incident_escalation_level: 1, incident_substitute: 'employee-a' })).toEqual({ text: 'P0 已升级（替补 employee-a）', tone: 'warn' });
  expect(incidentEscalationBadge({ incident_escalation_level: 2, incident_red: true })).toEqual({ text: 'P0 标红 · 已升级至第二级', tone: 'red' });
  expect(incidentEscalationBadge({ state: 'ready' })).toBeUndefined();
});

test('老板端停滞原因与已停时长文案', () => {
  expect(dispatchStallReasonText('update_drain', 'prepared_update')).toContain('更新排空');
  expect(dispatchStallReasonText('update_drain', 'prepared_update')).toContain('prepared_update');
  expect(dispatchStallReasonText('skipped_streak', '连续 3 轮跳过')).toContain('连续跳过');
  expect(dispatchStallReasonText('no_available_employee')).toContain('没有可用员工');
  expect(dispatchStallReasonText('paused')).toContain('暂停');
  expect(dispatchStallReasonText('tick_failed')).toContain('失败');
  expect(dispatchStallReasonText('unknown-code')).toContain('unknown-code');
  expect(formatWaitDuration(0)).toBe('不足 1 分钟');
  expect(formatWaitDuration(29 * 60_000 + 59_000)).toBe('29 分钟');
  expect(formatWaitDuration(30 * 60_000)).toBe('30 分钟');
  expect(formatWaitDuration(4 * 3_600_000 + 5 * 60_000)).toBe('4 小时 5 分钟');
  expect(formatWaitDuration(12 * 3_600_000)).toBe('12 小时');
});

test('升级后的严重故障单排到普通等待单（含已到公平等待上限的普通单）之前', () => {
  const now = 10_000_000;
  const ordinary = { task: { id: 'ordinary', row: {} }, purpose: 'execute' };
  const aged = { task: { id: 'aged', row: {} }, purpose: 'execute' };
  const escalated = { task: { id: 'incident', row: {} }, purpose: 'execute' };
  const facts = new Map<string, SchedulingFact>([
    ['ordinary', { readyAt: now - 1000, priority: 0, requirement: 'r', revision: 1 }],
    ['aged', { readyAt: now - 5 * 3_600_000 }],
    ['incident', { readyAt: now - 60_000, escalated: true }],
  ]);
  const ordered = orderWork([ordinary, aged, escalated], facts, now).map(item => item.task.id);
  expect(ordered).toEqual(['incident', 'aged', 'ordinary']);
});

test('演练键固定且标题注明演练', () => {
  expect(INCIDENT_ESCALATION_DRILL_TITLE).toContain('演练');
  expect(INCIDENT_ESCALATION_LEVEL1_MS).toBe(30 * 60_000);
  expect(INCIDENT_ESCALATION_LEVEL2_MS).toBe(4 * 3_600_000);
});

test('恢复类投递的键形态：只有 <原键>:recovery:<标记> 才算恢复通知', () => {
  expect(recoveryBaseKey('security-scan-freshness:surreal_ck:recovery:2026012213058')).toBe('security-scan-freshness:surreal_ck');
  expect(recoveryBaseKey('host:recovery')).toBe('host');
  expect(recoveryBaseKey('host:recovery:mark')).toBe('host');
  expect(recoveryBaseKey('security-scan-freshness:surreal_ck')).toBeUndefined();
  expect(recoveryBaseKey('runner:dispatch:0123456789abcdef:tick:synthetic')).toBeUndefined();
  expect(recoveryBaseKey('host:recovery-service:probe')).toBeUndefined();
});

test('升级与恢复实现不包含任何外发通道', () => {
  for (const file of ['incident-escalation.ts', 'incident-recovery.ts', 'runner/health-alert.ts']) {
    const source = readFileSync(join(import.meta.dir, '..', 'src', file), 'utf8');
    for (const forbidden of ['fetch(', 'nodemailer', 'sendmail', 'smtp', 'twilio', 'webhook', 'outbound_message', 'paused = true', 'paused:true']) {
      expect(`${file}:${source.toLowerCase()}`).not.toContain(forbidden.toLowerCase());
    }
  }
});
