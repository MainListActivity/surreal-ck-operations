import { createHash } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';
import { dbSessionRejected } from '../db-session-error.ts';

// Back-compat alias: every existing caller keeps the established runner naming;
// the predicate itself lives in the shared zero-dependency leaf module.
export const runnerScopeRejected = dbSessionRejected;

const phases = ['init', 'config', 'recovery', 'tick', 'heartbeat'] as const;
const categories = ['schema', 'conflict', 'timeout', 'transport', 'authorization', 'unknown'] as const;
export type DispatchPhase = typeof phases[number];
type FailureCategory = typeof categories[number];
export type DispatchFault = { phase: DispatchPhase; category: FailureCategory };
export type RunnerAlert = { nodeId: string; openedAt: number; recoveredAt?: number } & (
  DispatchFault | { phase: 'update'; category: 'deferred' } | { phase: 'tick'; category: 'synthetic' }
);

// Back-compat alias: every existing caller keeps the established runner naming;
// the predicate itself lives in the shared zero-dependency leaf module.

export function dispatchCause(error: unknown) {
  if (runnerScopeRejected(error)) return 'runner_scope_rejected';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/must be connected to a SurrealDB instance/i.test(message)) return 'not_connected';
  if (/connection was closed/i.test(message)) return 'connection_closed';
  if (error instanceof Error && ['ConnectionUnavailableError', 'CallTerminatedError',
    'UnexpectedConnectionError', 'HttpConnectionError', 'TimeoutError'].includes(error.name)) return error.name;
  return 'other';
}

export function dispatchCategory(error: unknown): FailureCategory {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/couldn.t coerce|schemafull|type mismatch|field .* expected/i.test(message)) return 'schema';
  if (/transaction conflict|write conflict/i.test(message)) return 'conflict';
  if (/timeout|timed out|deadline/i.test(message)) return 'timeout';
  const cause = dispatchCause(error);
  if (cause === 'TimeoutError') return 'timeout';
  if (cause === 'runner_scope_rejected') return 'authorization';
  if (cause !== 'other') return 'transport';
  if (/disconnect|socket|network|connection|ECONN/i.test(message)) return 'transport';
  if (/unauthori[sz]ed|permission|forbidden|authentication/i.test(message)) return 'authorization';
  return 'unknown';
}

export function runnerAlertKey(event: RunnerAlert): string {
  const { phase, category } = event;
  // 包括从磁盘恢复的记录：不信任 TS 类型，不拼接未知字符串。
  if (!(phase === 'update' ? category === 'deferred' :
    phases.includes(phase) && (category === 'synthetic' ? phase === 'tick' : categories.includes(category)))) {
    throw new Error('invalid runner alert');
  }
  const node = createHash('sha256').update(event.nodeId).digest('hex').slice(0, 16);
  return `runner:${phase === 'update' ? 'update' : 'dispatch'}:${node}:${phase}:${category}`;
}

/** 入队和游标一起提交；丢回包、重启重投时，即使投递行已转成 incident 也不会再次入队。 */
export async function publishRunnerAlert(db: Surreal, event: RunnerAlert): Promise<void> {
  const key = runnerAlertKey(event);
  const recovered = event.recoveredAt !== undefined;
  const at = event.recoveredAt ?? event.openedAt;
  if (!Number.isSafeInteger(event.openedAt) || !Number.isSafeInteger(at) || at < event.openedAt) throw new Error('invalid alert time');
  const subject = event.category === 'synthetic' ? '【演练】调度告警通路验证' :
    event.phase === 'update' ? '节点更新持续暂缓（update/deferred）' : `调度异常（${event.phase}/${event.category}）`;
  try {
    await db.query(`BEGIN TRANSACTION;
    LET $prior = SELECT * FROM ONLY $cursor;
    IF $restored {
      IF $prior = NONE OR $prior.opened_ms < $opened { THROW 'runner-alert:missing-opening'; };
      IF $prior.opened_ms = $opened AND !$prior.recovered {
        LET $incident = SELECT * FROM ONLY $aggregate;
        IF $incident = NONE OR $incident.task = NONE OR $incident.last_at < <datetime>$open_at {
          -- 原单还没建出：这一轮不消费恢复（路由完成后由执行端重试），
          -- 恢复事实由调用方另写成可重放待办，不会被丢弃。
          THROW 'runner-alert:incident-pending';
        } ELSE {
          -- Recovery only appends to the ticket that carries this occurrence: match the
          -- occurrence first, and fall back to the ticket this alert key currently points
          -- at. A repeated fault on the same key merges into the same open ticket, and that
          -- ticket only remembers the occurrence it was created with.
          LET $exact = (SELECT id, state FROM task WHERE type = 'incident' AND incident_source = 'surreal-ck-host'
            AND incident_key = $key AND (incident_occurrence = <datetime>$open_at
              OR <datetime>$open_at IN (incident_occurrences ?? []))
            ORDER BY created_at DESC LIMIT 1);
          LET $linked = (SELECT id, state FROM task WHERE id = $incident.task LIMIT 1);
          LET $bound = IF array::len($exact) > 0 { $exact } ELSE { $linked };
          IF array::len($bound) = 0 { THROW 'runner-alert:incident-pending'; };
          -- Recovery never enters the generic alert outbox. During rolling upgrades
          -- an older reconciler would otherwise interpret it as a new incident.
          UPSERT ONLY $receipt CONTENT {
            task: $bound[0].id, actor: 'system:ops-alert', action: 'incident_recovered',
            alert_key: $key, source: 'surreal-ck-host', occurrence: $open_at, evidence: '执行端恢复', at: <datetime>$at
          } RETURN NONE;
          UPDATE ONLY $bound[0].id SET incident_recovered_at = <datetime>$at;
          UPDATE ONLY $aggregate SET severity = 'info', title = '执行端恢复', detail = {status:true},
            occurred_at = <datetime>$at, last_at = <datetime>$at, received_at = time::now() RETURN NONE;
          UPDATE ONLY $cursor SET recovered = true RETURN NONE;
        };
      };
    } ELSE IF $prior = NONE OR $prior.opened_ms < $opened {
      LET $route = SELECT * FROM ONLY route:incident;
      IF $route.enabled != true OR $route.executor_role = NONE OR $route.executor_role = 'owner'
         OR $route.reviewer_role = NONE OR $route.reviewer_role = 'owner' {
        THROW 'runner-alert:route-unavailable';
      };
      CREATE ops_alert SET source = 'surreal-ck-host', key = $key, title = $title,
        severity = 'warning', detail = { status: false },
        occurred_at = <datetime>$at, received_at = time::now() RETURN NONE;
      UPSERT $cursor CONTENT { opened_ms: $opened, recovered: false } RETURN NONE;
    };
    COMMIT TRANSACTION;`, {
    cursor: new RecordId('company_meta', ['runner-alert', key]), key,
    aggregate: new RecordId('ops_alert', ['surreal-ck-host', key]),
    receipt: new RecordId('audit', ['incident-recovery', 'surreal-ck-host', key, new Date(event.openedAt).toISOString()]),
    pending: new RecordId('company_meta', ['incident-recovery-pending', 'surreal-ck-host', key, new Date(event.openedAt).toISOString()]),
    title: subject, opened: event.openedAt, restored: recovered,
    open_at: new Date(event.openedAt).toISOString(), at: new Date(at).toISOString(),
    }).retry(false).signal(AbortSignal.timeout(5000));
  } catch (error) {
    // 恢复通知在原单还没建出时不消费，但恢复事实不能丢：另起一条写入留成可重放待办，
    // 等原单建出后由重放补记；本轮照旧回滚并让执行端重试。
    if (recovered && /runner-alert:incident-pending/.test(error instanceof Error ? error.message : String(error))) {
      await db.query(`UPSERT $pending CONTENT {
        kind: 'incident_recovery_pending', source: 'surreal-ck-host', key: $key,
        occurrence: <datetime>$open_at, at: <datetime>$at, created_at: time::now()
      } RETURN NONE;`, {
      pending: new RecordId('company_meta', ['incident-recovery-pending', 'surreal-ck-host', key, new Date(event.openedAt).toISOString()]),
      key, open_at: new Date(event.openedAt).toISOString(), at: new Date(at).toISOString(),
      }).retry(false).signal(AbortSignal.timeout(5000)).catch(() => {});
    }
    throw error;
  }
}
