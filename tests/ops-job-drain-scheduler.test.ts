/**
 * AC-H1 修前/修后认领时序回归（禁止仅 await drain() 一次冒充证明）。
 *
 * 失效模式：drain 只在长派工临界区结束后调用 → claim ≈ criticalMs（现场 ~65s）> JOB_WAIT 25s。
 * 修复：独立 interval / LIVE 在临界区进行中仍触发 drain → claim ≪ 25s。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import { OpsJobRunner, type OpsJobDeps, type OpsJobState } from '../src/cloud/ops-jobs.ts';
import { MCP_CLOUD_DIAGNOSE_JOB } from '../src/mcp-bound-jobs.ts';
import { JOB_WAIT_MS } from '../owner-end/src/jobs.ts';
import {
  OPS_JOB_DRAIN_MS,
  legacyDrainAfterCriticalSection,
  startOpsJobDrain,
} from '../src/runner/ops-job-drain.ts';

type Row = {
  id: RecordId;
  command: string;
  input?: unknown;
  actor?: unknown;
  state: OpsJobState;
  runner?: string;
  result?: unknown;
  error?: unknown;
  created_at?: unknown;
  started_at?: number;
  finished_at?: number;
};

function fakeClock() {
  let now = 0;
  type Timer = { id: number; due: number; fn: () => void; interval?: number };
  let nextId = 1;
  const timers: Timer[] = [];
  return {
    now: () => now,
    setInterval: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ id, due: now + ms, fn, interval: ms });
      return id;
    },
    clearInterval: (handle: unknown) => {
      const i = timers.findIndex(t => t.id === handle);
      if (i >= 0) timers.splice(i, 1);
    },
    async sleep(ms: number) {
      const target = now + ms;
      while (true) {
        const due = timers.filter(t => t.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0];
        if (!due) break;
        now = due.due;
        if (due.interval !== undefined) due.due = now + due.interval;
        else timers.splice(timers.indexOf(due), 1);
        due.fn();
        await Promise.resolve();
        for (let n = 0; n < 20; n++) await Promise.resolve();
      }
      now = target;
      await Promise.resolve();
      for (let n = 0; n < 20; n++) await Promise.resolve();
    },
  };
}

function queuedDiagnoseJob(correlationId: string): Row {
  return {
    id: new RecordId('ops_job', correlationId),
    command: MCP_CLOUD_DIAGNOSE_JOB,
    input: JSON.stringify({
      subject: 'mcp-grant:g_sched',
      projects: ['sck_company'],
      roles: ['engineering'],
      expiresAt: '2099-01-01T00:00:00.000Z',
      project: 'sck_company',
      action: 'health',
      opsTool: 'ops_health',
      args: {},
      correlationId,
    }),
    actor: 'mcp:mcp-grant:g_sched',
    state: 'queued',
    created_at: 0,
  };
}

function runnerFor(rows: Row[], clock: { now: () => number }, onClaim: (ms: number) => void) {
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      if (sql.startsWith('SELECT')) return [rows.filter(r => r.state === 'queued').map(r => ({ ...r }))];
      if (sql.includes("SET state = 'running'")) {
        const row = rows.find(r => String(r.id) === String(vars.job));
        if (row && row.state === 'queued') {
          row.state = 'running';
          row.runner = String(vars.runner);
          row.started_at = clock.now();
          onClaim(clock.now());
          return [[{ ...row }]];
        }
        return [[]];
      }
      if (sql.includes("SET state = 'done'") || sql.includes("SET state = 'error'")) {
        const row = rows.find(r => String(r.id) === String(vars.id));
        if (row && row.state === 'running' && row.runner === vars.runner) {
          if (sql.includes("SET state = 'done'")) {
            row.state = 'done';
            row.result = vars.result;
          } else {
            row.state = 'error';
            row.error = vars.error;
          }
          row.finished_at = clock.now();
          return [[{ ...row }]];
        }
        return [[]];
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  } as unknown as Surreal;

  const deps: OpsJobDeps = {
    db,
    runner: 'native:mac-native',
    runnerOnlyCommands: new Set(),
    opsCall: async () => ({}),
    runnerOnly: async () => ({}),
    hostExec: async () => ({}),
    // url-only 合法修后：快速 not_configured（本回归只证明认领时序，不伪造健康 JSON）。
    mcpBound: async () => {
      const err = Object.assign(new Error('project sck_company has no healthUrl for cloud_diagnose health'), {
        code: 'not_configured',
      });
      throw err;
    },
  };
  return new OpsJobRunner(deps);
}

describe('ops-job-drain 调度：长临界区 vs 独立 interval/LIVE', () => {
  test('修前模型：drain 只在 60s 临界区结束后 → claimMs > JOB_WAIT_MS', async () => {
    const clock = fakeClock();
    const correlationId = 'legacy-crit-60s';
    const rows = [queuedDiagnoseJob(correlationId)];
    let claimMs = -1;
    const ops = runnerFor(rows, clock, (ms) => { claimMs = ms; });

    // 作业在 t=0 入队；临界区（长 tick）占住 60s，结束后才 drain——复现现场 ~65s。
    await legacyDrainAfterCriticalSection({
      criticalMs: 60_000,
      sleep: (ms) => clock.sleep(ms),
      drain: () => ops.drain(),
    });

    expect(claimMs).toBeGreaterThan(JOB_WAIT_MS);
    expect(claimMs).toBe(60_000);
    expect(rows[0]!.state).toBe('error'); // not_configured 写回
    expect(String(rows[0]!.error)).toMatch(/not_configured|healthUrl/);
  });

  test('修后模型：临界区 60s 进行中，独立 interval 仍在 JOB_WAIT_MS 内认领', async () => {
    const clock = fakeClock();
    const correlationId = 'fixed-interval-during-crit';
    const rows = [queuedDiagnoseJob(correlationId)];
    let claimMs = -1;
    const ops = runnerFor(rows, clock, (ms) => { claimMs = ms; });

    const scheduler = startOpsJobDrain({
      intervalMs: OPS_JOB_DRAIN_MS,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      drain: () => ops.drain(),
    });

    // 模拟「派工长 tick 占住 60s」：主线程只 sleep，不调用 drain；认领必须靠独立 interval。
    await clock.sleep(60_000);
    scheduler.stop();

    expect(claimMs).toBeGreaterThanOrEqual(0);
    expect(claimMs).toBeLessThan(JOB_WAIT_MS);
    expect(claimMs).toBeLessThanOrEqual(OPS_JOB_DRAIN_MS);
    expect(rows[0]!.state).toBe('error');
    expect(String(rows[0]!.error)).toMatch(/not_configured|healthUrl/);
  });

  test('修后模型：LIVE ops_job 在临界区中途立即认领（不等 interval）', async () => {
    const clock = fakeClock();
    const correlationId = 'fixed-live-mid-crit';
    const rows = [queuedDiagnoseJob(correlationId)];
    let claimMs = -1;
    const ops = runnerFor(rows, clock, (ms) => { claimMs = ms; });

    const scheduler = startOpsJobDrain({
      intervalMs: 60_000, // 故意把 interval 拉长，证明认领来自 LIVE 而非周期
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      drain: () => ops.drain(),
    });

    // 临界区进行到 3s 时 LIVE 通知 ops_job 入队
    await clock.sleep(3_000);
    scheduler.onLiveOpsJob();
    await Promise.resolve();
    for (let n = 0; n < 30; n++) await Promise.resolve();

    expect(claimMs).toBe(3_000);
    expect(claimMs).toBeLessThan(JOB_WAIT_MS);
    scheduler.stop();
    expect(rows[0]!.state).toBe('error');
  });

  test('写出修前/修后对照证据（SCK_WRITE_DIAG_EVIDENCE）', async () => {
    const clock = fakeClock();
    const legacyRows = [queuedDiagnoseJob('evidence-legacy')];
    let legacyClaim = -1;
    const legacyOps = runnerFor(legacyRows, clock, (ms) => { legacyClaim = ms; });
    await legacyDrainAfterCriticalSection({
      criticalMs: 60_000,
      sleep: (ms) => clock.sleep(ms),
      drain: () => legacyOps.drain(),
    });

    const clock2 = fakeClock();
    const fixedRows = [queuedDiagnoseJob('evidence-fixed-interval')];
    let fixedClaim = -1;
    const fixedOps = runnerFor(fixedRows, clock2, (ms) => { fixedClaim = ms; });
    const scheduler = startOpsJobDrain({
      intervalMs: OPS_JOB_DRAIN_MS,
      setInterval: clock2.setInterval,
      clearInterval: clock2.clearInterval,
      drain: () => fixedOps.drain(),
    });
    await clock2.sleep(60_000);
    scheduler.stop();

    expect(legacyClaim).toBeGreaterThan(JOB_WAIT_MS);
    expect(fixedClaim).toBeLessThan(JOB_WAIT_MS);

    if (process.env.SCK_WRITE_DIAG_EVIDENCE) {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const dir = process.env.SCK_WRITE_DIAG_EVIDENCE;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/claim-timing-before-after.json`, `${JSON.stringify({
        jobWaitMs: JOB_WAIT_MS,
        drainIntervalMs: OPS_JOB_DRAIN_MS,
        criticalSectionMs: 60_000,
        before: {
          model: 'legacyDrainAfterCriticalSection',
          correlationId: 'evidence-legacy',
          claimMs: legacyClaim,
          exceedsJobWait: legacyClaim > JOB_WAIT_MS,
          finalState: legacyRows[0]!.state,
          error: String(legacyRows[0]!.error),
          note: 'drain 仅在 60s 临界区结束后调用——复现现场 ~65s upstream_error',
        },
        after: {
          model: 'startOpsJobDrain independent interval during critical section',
          correlationId: 'evidence-fixed-interval',
          claimMs: fixedClaim,
          withinJobWait: fixedClaim < JOB_WAIT_MS,
          finalState: fixedRows[0]!.state,
          error: String(fixedRows[0]!.error),
          note: '主线程 60s 不调用 drain；认领靠独立 interval；url-only → 快速 not_configured（非伪造健康 JSON）',
        },
        productionHealthUrl: {
          sck_company: 'absent',
          expectedAfterFix: 'not_configured until project_env.health_url points at JSON health surface',
          spaTrap: 'https://company.maplayer.top/health is text/html SPA — must not count as success',
        },
      }, null, 2)}\n`);
    }
  });
});
