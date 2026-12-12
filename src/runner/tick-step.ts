export type Step = 'queue_closed' | 'queue_supervise' | 'queue' | 'lease' | 'spawn' | 'activate' | 'wake' | 'start_wait' | 'finish' | 'reclaim'
  | 'reconcile' | 'refs' | 'authority' | 'git_status' | 'scene' | 'snapshot';
export type Stat = { count: number; ms: number; maxMs: number; failed: number };
type Scope = { started: number; active: boolean; steps: Partial<Record<Step, Stat>> };
// WorktreeRegistry is also used by the Worker; only the native entry installs async context.
let current: () => Scope | undefined = () => undefined;
export function registerTickContext(read: () => Scope | undefined) { current = read; }

export function maintenanceDue() {
  const scope = current();
  return !scope?.active || performance.now() - scope.started < 120_000;
}

export async function tickStep<T>(step: Step, run: () => PromiseLike<T>): Promise<T> {
  const scope = current();
  if (!scope?.active) return run();
  const start = performance.now();
  const stat = scope.steps[step] ??= { count: 0, ms: 0, maxMs: 0, failed: 0 };
  const slow = setTimeout(() => console.warn(`dispatch slow at=${new Date().toISOString()} step=${step} elapsedMs=10000`), 10_000);
  try { return await run(); }
  catch (error) { stat.failed++; throw error; }
  finally {
    clearTimeout(slow);
    const ms = Math.round(performance.now() - start);
    stat.count++; stat.ms += ms; stat.maxMs = Math.max(ms, stat.maxMs);
  }
}
