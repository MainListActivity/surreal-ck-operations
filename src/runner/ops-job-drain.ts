/**
 * 运维作业独立排空调度（v0.13.154）。
 *
 * 根因：drain 若只在派工 tick 开头调用，长 tick（60–120s）期间新入队的
 * mcp.cloud_diagnose.run 会超过 VPS JOB_WAIT_MS=25s。本模块把排空从派工
 * 临界区解耦：短周期 interval + ops_job LIVE 立即触发。
 *
 * 时钟/定时器可注入，便于用假时钟证明「临界区卡住时仍能认领」。
 */

export const OPS_JOB_DRAIN_MS = 1_000;

export interface OpsJobDrainSchedulerOptions {
  /** 实际排空；返回值忽略（OpsJobRunner.drain 返回 number）。 */
  drain: () => unknown;
  intervalMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /** 可选：错误只记录，不打断周期。 */
  onError?: (error: unknown) => void;
}

export interface OpsJobDrainScheduler {
  /** LIVE 订阅到 ops_job 变化时调用：不等 interval。 */
  onLiveOpsJob(): void;
  /** 派工 tick 开头的互补触发（与 interval 单飞合并）。 */
  kick(): void;
  stop(): void;
}

/**
 * 启动独立排空。调用方负责在 stop 时拆除 LIVE 订阅。
 * 同一时刻只跑一个 drain；busy 期间 kick/LIVE 会在结束后补跑一轮。
 */
export function startOpsJobDrain(options: OpsJobDrainSchedulerOptions): OpsJobDrainScheduler {
  const intervalMs = options.intervalMs ?? OPS_JOB_DRAIN_MS;
  const setInt = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = options.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  let stopped = false;
  let busy = false;
  let again = false;

  const run = () => {
    if (stopped) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    again = false;
    Promise.resolve()
      .then(() => options.drain())
      .catch((error) => options.onError?.(error))
      .finally(() => {
        busy = false;
        if (!stopped && again) run();
      });
  };

  const handle = setInt(() => run(), intervalMs);

  return {
    onLiveOpsJob: () => run(),
    kick: () => run(),
    stop() {
      stopped = true;
      clearInt(handle);
    },
  };
}

/**
 * 修前对照模型：只在「长临界区」结束后 drain 一次。
 * 用于回归测试复现 65s 认领；生产路径不得再使用。
 */
export async function legacyDrainAfterCriticalSection(input: {
  criticalMs: number;
  drain: () => unknown;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  await input.sleep(input.criticalMs);
  await input.drain();
}
