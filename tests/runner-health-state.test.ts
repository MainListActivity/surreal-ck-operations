/**
 * v0.13.157（AC-M1）执行端本机健康摘要：实际记录、有限窗口、未知/未记录不报 0。
 */
import { beforeEach, expect, test } from 'bun:test';
import {
  noteRunnerDrainState, noteRunnerScopeRejection, resetRunnerHealthStateForTests,
  runnerHealthSnapshot, startRunnerHealthObservation,
} from '../src/runner/health-state.ts';

beforeEach(() => resetRunnerHealthStateForTests());

const release = { version: '0.13.157', sha: 'a'.repeat(40) };

test('before observation starts, scope rejection count is unknown rather than zero', () => {
  const snapshot = runnerHealthSnapshot({ release, now: 1_000_000 });
  expect(snapshot.scopeRejected).toEqual({
    state: 'unknown', windowMinutes: 60, count: null, firstAt: null, lastAt: null, observedFrom: null,
  });
  expect(snapshot.drain).toBeNull();
});

test('records drain, switch/start time and bounded-window rejections with freshness', () => {
  const now = 10_000_000;
  startRunnerHealthObservation(now - 3_600_000);
  noteRunnerDrainState({ drain: true, reason: 'update_drain' }, now - 1_000);
  noteRunnerScopeRejection(now - 50 * 60_000);
  noteRunnerScopeRejection(now - 5 * 60_000);
  noteRunnerScopeRejection(now - 2 * 60_000);
  const snapshot = runnerHealthSnapshot({ release, now, windowMinutes: 30 });
  expect(snapshot).toMatchObject({ state: 'ok', source: 'runner-local', version: '0.13.157', sha: release.sha, freshnessSeconds: 0 });
  expect(snapshot.drain).toEqual({ active: true, reason: 'update_drain', at: new Date(now - 1_000).toISOString() });
  expect(snapshot.scopeRejected).toMatchObject({
    state: 'ok', windowMinutes: 30, count: 2,
    firstAt: new Date(now - 5 * 60_000).toISOString(),
    lastAt: new Date(now - 2 * 60_000).toISOString(),
  });
  expect(snapshot.lastSwitchAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
});

test('missing release info is unknown (never guessed) while still reporting recorded drain', () => {
  const now = 5_000_000;
  startRunnerHealthObservation(now - 1000);
  noteRunnerDrainState({ drain: false, reason: 'none' }, now);
  const snapshot = runnerHealthSnapshot({ release: { version: null, sha: null }, now });
  expect(snapshot.state).toBe('unknown');
  expect(snapshot.version).toBeNull();
  expect(snapshot.sha).toBeNull();
  expect(snapshot.drain).toEqual({ active: false, reason: 'none', at: new Date(now).toISOString() });
  expect(snapshot.scopeRejected.count).toBe(0);
});
