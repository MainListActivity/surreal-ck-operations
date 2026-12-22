/**
 * 恢复通知的关联与去重：按来源 + 告警键 + 本次故障（occurrence）追加到原故障单。
 *
 * - 只追加审计与原单的 recovered_at：不关闭任务、不改状态、不新建「已恢复」故障单。
 * - 同一告警键的重复故障会合并进同一张仍然打开的单，恢复通知必须回到这张单上，
 *   不能因为 occurrence 只记在建单那一刻就找不到原单而丢弃恢复事实。
 * - 找不到可关联的原单时不丢弃恢复事实：写成可重放的待办（company_meta），等原单建出后补记。
 */
import { RecordId, isRetryableConflict, type Surreal } from 'surrealdb';

export interface RecoveryInput {
  source: string;
  /** 告警键：同一来源下的同一个告警流。 */
  key: string;
  /** 本次故障的起始时刻（告警首次 occurred_at / 执行端告警 openedAt）。 */
  occurrence: string | number | Date;
  at?: number;
}

export interface RecoveryOutcome {
  status: 'recorded' | 'duplicate' | 'pending';
  taskId?: string;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const isConflict = (error: unknown) => isRetryableConflict(error) || /transaction conflict|write conflict|can be retried/i.test(errorText(error));
const isDuplicate = (error: unknown) => /incident-recovery:duplicate|already exists/i.test(errorText(error));
const isSkipped = (error: unknown) => /incident-recovery:changed/i.test(errorText(error));

export async function withConflictRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (error) {
      if (!isConflict(error) || attempt >= 2) throw error;
      await sleep(25 + Math.floor(Math.random() * 50));
    }
  }
}

export function bareId(value: unknown, table?: string): string {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value && typeof value === 'object') {
    const inner = (value as { id?: unknown }).id;
    text = typeof inner === 'string' ? inner : inner !== undefined ? bareId(inner) : String(value);
  } else text = String(value ?? '');
  text = text.replace(/^⟨|⟩$/g, '');
  if (table && text.startsWith(`${table}:`)) text = text.slice(table.length + 1).replace(/^⟨|⟩$/g, '');
  return text;
}

export function occurrenceIso(input: string | number | Date): string {
  if (input instanceof Date) return input.toISOString();
  if (typeof input === 'number') return new Date(input).toISOString();
  if (typeof input === 'string') {
    const parsed = Date.parse(input);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : input;
  }
  const value = input as unknown as { toDate?: () => Date };
  if (value && typeof value.toDate === 'function') return value.toDate().toISOString();
  return String(input);
}

export function timeMs(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  if (value && typeof value === 'object' && 'toDate' in value && typeof (value as { toDate?: unknown }).toDate === 'function') {
    return (value as { toDate(): Date }).toDate().getTime();
  }
  return NaN;
}

/** 恢复审计：同一 (来源, 告警键, 本次故障) 只记一次。 */
export const RECOVERY_RECEIPT = (source: string, key: string, occurrence: string) =>
  new RecordId('audit', ['incident-recovery', source, key, occurrence]);

/** 找不到原单时的可重放待办：恢复事实留在公司库，等原单建出后补记。 */
export const PENDING_RECOVERY_ID = (source: string, key: string, occurrence: string) =>
  new RecordId('company_meta', ['incident-recovery-pending', source, key, occurrence]);

/** 同一 (来源, 告警键) 的告警聚合行。 */
export const AGGREGATE_ID = (source: string, key: string) => new RecordId('ops_alert', [source, key]);

/**
 * 恢复类投递的键形态：<原键>:recovery:<标记>（探测与扫描脚本的通用写法）。
 * 返回原故障的告警键；不是恢复类投递时返回 undefined。
 */
export function recoveryBaseKey(key: string): string | undefined {
  const match = /^(.+?):recovery(?::|$)/.exec(key);
  return match ? match[1] : undefined;
}

interface CandidateRow {
  id: RecordId;
  state?: string;
}

/**
 * 找本次故障应该追加到哪张原单：
 * 先按 (来源, 告警键, 本次故障) 精确匹配；匹配不到时退到同一告警键仍然打开的单
 * （同一告警键的重复故障会合并进同一张单，occurrence 只记在建单那一刻）。
 */
async function findRecoveryTarget(db: Surreal, source: string, key: string, occurrence: string): Promise<CandidateRow | undefined> {
  const [exact] = await db.query<[CandidateRow[]]>(
    `SELECT id, state FROM task WHERE type = 'incident' AND incident_source = $source AND incident_key = $key
       AND (incident_occurrence = <datetime>$occurrence OR <datetime>$occurrence IN (incident_occurrences ?? []))
       ORDER BY created_at DESC LIMIT 1;`,
    { source, key, occurrence });
  if (exact?.[0]) return exact[0];
  const [open] = await db.query<[CandidateRow[]]>(
    `SELECT id, state FROM task WHERE type = 'incident' AND incident_source = $source AND incident_key = $key
       AND state NOT IN ['done', 'void'] ORDER BY created_at DESC LIMIT 1;`,
    { source, key });
  return open?.[0];
}

/** 把恢复事实写成可重放待办：找不到原单时不丢弃，等原单建出后补记。 */
export async function recordPendingIncidentRecovery(db: Surreal, input: {
  source: string; key: string; occurrence: string; at: string;
}): Promise<void> {
  await db.query(`UPSERT $id CONTENT {
    kind: 'incident_recovery_pending', source: $source, key: $key,
    occurrence: <datetime>$occurrence, at: <datetime>$at, created_at: time::now()
  } RETURN NONE;`, {
    id: PENDING_RECOVERY_ID(input.source, input.key, input.occurrence),
    source: input.source, key: input.key, occurrence: input.occurrence, at: input.at,
  }).retry(false);
}

/** 把恢复信息落到同一告警键的聚合行：告警流已恢复，但不改单、不关单。 */
export async function markAlertStreamRecovered(db: Surreal, source: string, key: string, at: string, title?: string): Promise<void> {
  await db.query(`UPDATE $aggregate SET severity = 'info', detail = {status: true},
    occurred_at = <datetime>$at, last_at = <datetime>$at, received_at = time::now()
    ${title ? ', title = $title' : ''} RETURN NONE;`, {
    aggregate: AGGREGATE_ID(source, key), at, title,
  }).retry(false);
}

/**
 * 恢复通知：按来源 + 告警键 + 本次故障关联到原故障单，用固定审计 id 去重。
 * 只追加审计（及原单 recovered_at），不关闭任务、不改状态、不新建「已恢复」故障单；
 * 原单尚未建出时返回 pending，并把恢复事实留成可重放待办。
 */
export async function recordIncidentRecovery(db: Surreal, input: RecoveryInput): Promise<RecoveryOutcome> {
  const occurrence = occurrenceIso(input.occurrence);
  const at = new Date(input.at ?? Date.now()).toISOString();
  const receipt = RECOVERY_RECEIPT(input.source, input.key, occurrence);
  const [existing] = await db.query<[unknown]>('SELECT * FROM ONLY $receipt;', { receipt });
  if (existing !== null && existing !== undefined) {
    const task = (existing as { task?: unknown }).task;
    const taskId = task === undefined || task === null ? undefined : bareId(task, 'task');
    return { status: 'duplicate', ...(taskId ? { taskId } : {}) };
  }
  const target = await findRecoveryTarget(db, input.source, input.key, occurrence);
  if (!target) {
    await recordPendingIncidentRecovery(db, { source: input.source, key: input.key, occurrence, at });
    return { status: 'pending' };
  }
  try {
    const status = await withConflictRetry(async () => {
      try {
        const [again] = await db.query<[unknown]>('SELECT * FROM ONLY $receipt;', { receipt });
        if (again !== null && again !== undefined) return 'duplicate' as const;
        await db.query(`BEGIN TRANSACTION;
          LET $t = SELECT * FROM ONLY $task;
          LET $existing = SELECT * FROM ONLY $receipt;
          IF $t = NONE OR $t.type != 'incident' OR $t.incident_source != $source OR $t.incident_key != $key
            OR NOT ($t.incident_occurrence = <datetime>$occurrence
              OR <datetime>$occurrence IN ($t.incident_occurrences ?? [])
              OR $t.state NOT IN ['done', 'void']) THEN THROW 'incident-recovery:changed'; END;
          IF $existing = NONE {
            CREATE $receipt CONTENT {
              task: $task, actor: 'system:ops-alert', action: 'incident_recovered', alert_key: $key,
              source: $source, occurrence: $occurrence, evidence: '恢复通知：本次故障已恢复',
              at: <datetime>$at
            };
            UPDATE ONLY $task SET incident_recovered_at = <datetime>$at;
          };
          COMMIT TRANSACTION;`, {
          task: target.id, receipt, source: input.source, key: input.key, occurrence, at,
        }).retry(false);
        return 'recorded' as const;
      } catch (error) {
        if (isDuplicate(error)) return 'duplicate' as const;
        if (isSkipped(error)) return 'pending' as const;
        throw error;
      }
    });
    return { status, taskId: bareId(target.id, 'task') };
  } catch (error) {
    if (isSkipped(error)) {
      // 写入前状态变了：同样不能丢恢复事实，留下可重放待办。
      await recordPendingIncidentRecovery(db, { source: input.source, key: input.key, occurrence, at });
      return { status: 'pending' };
    }
    throw error;
  }
}

/**
 * 重放可重放的恢复待办：原单建出后把恢复事实补记上去。
 * 与派工 tick 无关，由独立的定时评估调用；派工停滞时照样生效。
 */
export async function replayPendingIncidentRecoveries(db: Surreal, now = Date.now()): Promise<{ applied: number; pending: number }> {
  const [rows] = await db.query<[Array<{ id: RecordId; source?: unknown; key?: unknown; occurrence?: unknown; at?: unknown }>]>(
    `SELECT id, source, key, occurrence, at FROM company_meta WHERE kind = 'incident_recovery_pending'
       ORDER BY created_at, id LIMIT 32;`);
  let applied = 0;
  for (const row of rows ?? []) {
    if (typeof row.source !== 'string' || typeof row.key !== 'string') continue;
    const occurrence = occurrenceIso((row.occurrence ?? '') as string);
    if (!occurrence) continue;
    const at = timeMs(row.at);
    const outcome = await recordIncidentRecovery(db, {
      source: row.source, key: row.key, occurrence,
      at: Number.isFinite(at) ? at : now,
    });
    if (outcome.status === 'pending') continue;
    await db.query('DELETE $id RETURN NONE;', { id: row.id }).retry(false);
    applied += 1;
    await markAlertStreamRecovered(db, row.source, row.key, new Date(Number.isFinite(at) ? at : now).toISOString());
  }
  return { applied, pending: (rows?.length ?? 0) - applied };
}
