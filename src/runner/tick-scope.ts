import { AsyncLocalStorage } from 'node:async_hooks';

// Scoped to one pass, never shared by concurrent owner/API or background work.
import { registerTickContext, type Step, type Stat } from './tick-step.ts';
export { tickStep } from './tick-step.ts';
const context = new AsyncLocalStorage<{ started: number; active: boolean; queueRetried?: boolean; steps: Partial<Record<Step, Stat>> }>();
registerTickContext(() => context.getStore());
export const RPC_MS = 15_000;
export function inTick() { return context.getStore()?.active === true; }

// One recovery per pass, shared by all queue snapshots (including concurrent reads).
export function takeQueueRecovery() {
  const scope = context.getStore();
  // At most 40s extra for reconnect/probe/read, leaving ~20s for persistence
  // at the 180s SLO. No deadline is applied to a whole side-effecting tick.
  if (!scope?.active || scope.queueRetried || performance.now() - scope.started >= 120_000) return false;
  scope.queueRetried = true;
  return true;
}

export async function scopedTick<T>(run: () => Promise<T>, report: (steps: Partial<Record<Step, Stat>>) => void) {
  const scope = { started: performance.now(), active: true, steps: {} };
  try { return await context.run(scope, run); }
  finally { scope.active = false; report(scope.steps); }
}

// One per native runner. A second pass never queues another job. The runner
// joins this exact promise before closing its runtime/db, including on update.
export class PeriodicSweep {
  private running?: Promise<void>;
  start(job: () => Promise<void>) {
    if (this.running) return;
    const started = performance.now();
    this.running = scopedTick(job, steps => console.log('dispatch maintenance: ' + JSON.stringify({
      at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started), steps,
    }))).catch(() => console.warn('dispatch maintenance: reclaim failed')).finally(() => { this.running = undefined; });
  }
  async drain() { await this.running; }
}
