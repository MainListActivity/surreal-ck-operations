import { describe, expect, test } from 'bun:test';
import {
  dispatchStallReasonText, formatWaitDuration, incidentEscalationBadge, isIncidentRed, summarizeDispatchStall,
} from '../../src/incident-escalation-shared.ts';

describe('老板端严重故障单标红与停滞展示', () => {
  test('第二级升级或 red 标记标红；第一级提示已升级和替补', () => {
    expect(isIncidentRed({ incident_escalation_level: 1 })).toBe(false);
    expect(isIncidentRed({ incident_escalation_level: 2 })).toBe(true);
    expect(isIncidentRed({ incident_red: true })).toBe(true);
    expect(incidentEscalationBadge({ incident_escalation_level: 1, incident_priority_boost: true })).toEqual({
      text: 'P0 已升级（优先，缺替补）', tone: 'warn',
    });
    expect(incidentEscalationBadge({ incident_escalation_level: 1, incident_substitute: 'engineering-claude-a' })).toEqual({
      text: 'P0 已升级（替补 engineering-claude-a）', tone: 'warn',
    });
    expect(incidentEscalationBadge({ incident_escalation_level: 2, incident_red: true })).toEqual({
      text: 'P0 标红 · 已升级至第二级', tone: 'red',
    });
    expect(incidentEscalationBadge({ type: 'task', state: 'ready' })).toBeUndefined();
  });

  test('停滞提示写明原因与已停多久', () => {
    const since = Date.parse('2026-12-21T00:00:00Z');
    const summary = summarizeDispatchStall({
      stalled: true, reason: 'update_drain', detail: 'prepared_update', since: new Date(since).toISOString(),
    }, since + 12 * 3_600_000 + 5 * 60_000);
    expect(summary).toMatchObject({
      stalled: true,
      reasonText: '执行端更新排空，暂不领取新任务（prepared_update）',
      durationText: '已停 12 小时 5 分钟',
    });
    expect(summarizeDispatchStall({ stalled: false }, since)).toBeUndefined();
    expect(dispatchStallReasonText('skipped_streak', '连续 4 轮跳过')).toContain('连续 4 轮跳过');
    expect(formatWaitDuration(30 * 60_000)).toBe('30 分钟');
  });
});
