import { BoundExcluded, DateTime, RecordIdRange, type RecordId, type Surreal } from 'surrealdb';
import { feedbackReceiptKey, trialReplayMarker } from './feedback.ts';
import { isTrialApplication, TRIAL_PROJECT } from './trial-application.ts';

const PAGE_SIZE = 100;

/** 24 个日历月，以 UTC 计。若目标月没有原来的日期，落在目标月最后一天。 */
export function trialExpiresAt(received: DateTime): DateTime {
  const [seconds, nanoseconds] = received.toCompact();
  const expiry = new Date(Number(seconds) * 1000);
  const month = expiry.getUTCMonth();
  expiry.setUTCFullYear(expiry.getUTCFullYear() + 2);
  if (expiry.getUTCMonth() !== month) expiry.setUTCDate(0);
  return new DateTime([expiry.getTime() / 1000, nanoseconds]);
}

interface FeedbackRow {
  id: RecordId;
  body: string;
  request_key?: string;
  first_received_at?: unknown;
  created_at?: unknown;
}

export async function cleanupTrialApplications(
  db: Surreal,
  { now = new Date(), deleteExpired = false }: { now?: Date; deleteExpired?: boolean } = {},
) {
  const result = { eligible: 0, deleted: 0, needsReview: 0, failed: 0 };
  try {
    const cutoff = new DateTime(now);
    let after: RecordId | undefined;
    for (;;) {
      const range = new RecordIdRange('product_feedback', after && new BoundExcluded(after.id), undefined);
      const [rows] = await db.query<[FeedbackRow[]]>(
        'SELECT id, body, request_key, first_received_at, created_at FROM $range WHERE project = $project ORDER BY id LIMIT $limit;',
        { range, project: TRIAL_PROJECT, limit: PAGE_SIZE },
      );
      for (const row of rows) {
        let body: unknown;
        try { body = JSON.parse(row.body); } catch { continue; }
        if (!isTrialApplication(TRIAL_PROJECT, body)) continue;
        const received = row.first_received_at === undefined ? row.created_at : row.first_received_at;
        if (!(received instanceof DateTime) || received.compare(cutoff) > 0
          || row.request_key !== body.requestKey || row.id.id !== await feedbackReceiptKey(TRIAL_PROJECT, body.requestKey)) {
          result.needsReview++;
          continue;
        }
        if (trialExpiresAt(received).compare(cutoff) > 0) continue;
        result.eligible++;
        if (deleteExpired !== true) continue;

        // 核对扫描后的并发变更，删除与防重放标记一起提交。只返回计数。
        const [, , deleted] = await db.transaction<[null, null, number]>([db.query(`
          LET $deleted = array::len(DELETE $id
            WHERE project = $project AND request_key = $request_key AND body = $body
              AND (IF first_received_at = NONE THEN created_at ELSE first_received_at END) = $received
            RETURN BEFORE);
          IF $deleted = 1 AND !record::exists($replay) { CREATE $replay RETURN NONE; };
          $deleted;`, {
          id: row.id,
          project: TRIAL_PROJECT,
          request_key: row.request_key,
          body: row.body,
          received,
          replay: await trialReplayMarker(String(row.id.id)),
        })], { retry: true });
        result.deleted += deleted;
      }
      if (rows.length < PAGE_SIZE) break;
      after = rows.at(-1)?.id;
    }
  } catch {
    // SDK 错误可能带查询参数。失败只计数，下轮从头扫描，已提交的删除无需回放。
    result.failed++;
  }
  return result;
}
