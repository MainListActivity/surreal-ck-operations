/**
 * 执行端本机健康摘要（v0.13.157，AC-M1）。
 *
 * 只汇总本进程实际可信记录：当前发行目录的 version/SHA、进程启动（最近一次切换后启动）时间、
 * 本进程计算出的 drain 状态、以及有限窗口内实际发生的 runner_scope_rejected 事件。
 * 不读取别的节点、不输出原始日志、不展开项目→节点可见范围；未开始观测/未记录时明确 unknown 而非 0。
 */
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { serviceHome } from './env.ts';

const PROCESS_STARTED_MS = Date.now() - Math.round(process.uptime() * 1000);
const MAX_EVENTS = 1000;

let observedFrom: number | null = null;
let drain: { active: boolean; reason: string; at: number } | null = null;
let rejections: number[] = [];

export interface RunnerDrainSnapshot {
  active: boolean;
  reason: string;
  at: string;
}

export interface RunnerScopeRejectedSnapshot {
  state: 'ok' | 'unknown';
  windowMinutes: number;
  count: number | null;
  firstAt: string | null;
  lastAt: string | null;
  observedFrom: string | null;
}

export interface RunnerHealthSnapshot {
  state: 'ok' | 'unknown';
  source: 'runner-local';
  version: string | null;
  sha: string | null;
  drain: RunnerDrainSnapshot | null;
  lastSwitchAt: string | null;
  scopeRejected: RunnerScopeRejectedSnapshot;
  observedAt: string;
  freshnessSeconds: number;
}

export function startRunnerHealthObservation(at = Date.now()): void {
  if (observedFrom === null) observedFrom = at;
}

export function noteRunnerDrainState(state: { drain: boolean; reason: string }, at = Date.now()): void {
  if (observedFrom === null) observedFrom = at;
  drain = { active: state.drain, reason: state.reason.slice(0, 120), at };
}

export function noteRunnerScopeRejection(at = Date.now()): void {
  if (observedFrom === null) observedFrom = at;
  rejections.push(at);
  if (rejections.length > MAX_EVENTS) rejections = rejections.slice(-MAX_EVENTS);
}

/** 测试隔离：清空本进程累积状态。 */
export function resetRunnerHealthStateForTests(): void {
  observedFrom = null;
  drain = null;
  rejections = [];
}

function releaseOf(home = serviceHome()): { version: string | null; sha: string | null } {
  try {
    const target = realpathSync(join(home, 'current'));
    const dir = dirname(target);
    const release = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')) as Record<string, unknown>;
    const version = typeof release.version === 'string' && release.version ? release.version : null;
    const sha = typeof release.sha === 'string' && release.sha
      ? release.sha
      : /^[0-9a-f]{40}$/.test(basename(dir)) ? basename(dir) : null;
    return { version, sha };
  } catch {
    return { version: null, sha: null };
  }
}

export function runnerHealthSnapshot(input: {
  windowMinutes?: number;
  now?: number;
  release?: { version: string | null; sha: string | null };
  home?: string;
} = {}): RunnerHealthSnapshot {
  const now = input.now ?? Date.now();
  const windowMinutes = Math.min(120, Math.max(5, Math.trunc(input.windowMinutes ?? 60)));
  const release = input.release ?? releaseOf(input.home);
  const windowStart = now - windowMinutes * 60_000;
  const windowEvents = observedFrom === null
    ? []
    : rejections.filter(at => at >= windowStart && at <= now);
  const scopeRejected: RunnerScopeRejectedSnapshot = observedFrom === null
    ? { state: 'unknown', windowMinutes, count: null, firstAt: null, lastAt: null, observedFrom: null }
    : {
        state: 'ok',
        windowMinutes,
        count: windowEvents.length,
        firstAt: windowEvents.length ? new Date(Math.min(...windowEvents)).toISOString() : null,
        lastAt: windowEvents.length ? new Date(Math.max(...windowEvents)).toISOString() : null,
        observedFrom: new Date(observedFrom).toISOString(),
      };
  return {
    state: release.version && release.sha ? 'ok' : 'unknown',
    source: 'runner-local',
    version: release.version,
    sha: release.sha,
    drain: drain ? { active: drain.active, reason: drain.reason, at: new Date(drain.at).toISOString() } : null,
    lastSwitchAt: new Date(PROCESS_STARTED_MS).toISOString(),
    scopeRejected,
    observedAt: new Date(now).toISOString(),
    freshnessSeconds: 0,
  };
}
