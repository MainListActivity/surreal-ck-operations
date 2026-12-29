/**
 * 完工分析：员工每次交出结果后，读任务卡与这次结果，写下完成情况、还缺什么、建议下一条消息的开头一段和把握。
 *
 * 分析只记录、展示，并由派工消息表把退回的分析写进返工消息的开头（见 outbound-messages.ts 的 attachAnalysis）：不决定任务流转（流转仍只认首行结论，见 runner/lifecycle.ts 的 workResult）。
 * 模型没有工具；员工的输出是待分析的数据，不能改变这里的规则。把握不只听模型自评：证据被截断时一律记为把握不足。
 */
import { RecordId, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { requirementOf } from './dispatcher/brief.ts';
import { sha256Hex } from './sha256.ts';

/** 需要分析的结果：提交、复核退回、老板驳回、受阻。通过与老板答复不分析：前者任务已结束，后者是老板自己的话。 */
export const ANALYSIS_ACTIONS = ['submit', 'return', 'owner_reject', 'block'] as const;
/** 交给模型的结果正文上限；更长的截断并记为把握不足。 */
export const ANALYSIS_TEXT_LIMIT = 12_000;
export const ANALYSES_PER_RUN = 2;
const SUMMARY_LIMIT = 400, NEXT_LIMIT = 800, NEED_LIMIT = 200, NEEDS_MAX = 5;
const WINDOW_DAYS = 3;
const MAX_ATTEMPTS = 3;
// 旧补跑第四次只走主模型。仅允许独立备用接手一次，普通失败仍为三次封顶。
const MANUAL_TIMEOUT = 'manual: upstream_error 译文服务超时';
const RETRY_MS = 10 * 60_000;
// 第三次留到另一个时段，避开同一波上游故障。
const RECOVERY_MS = 8 * 60 * 60_000;

export interface TurnAnalysisInput {
  /** 这次结果是什么：提交、退回、老板驳回还是受阻。 */
  action: string;
  task: { title: string; requirement: string; resources?: string; acceptance?: string };
  /** 这次结果的原文（可能已截断）。 */
  result: string;
  /** 退回与驳回时：被退回的那次提交，供对照。 */
  submitted?: string;
}

export interface TurnAnalysis {
  /** completed：按验收做完了；partial：做了一部分；blocked：缺前置条件做不下去；rejected：复核或老板不认可。 */
  status: 'completed' | 'partial' | 'blocked' | 'rejected';
  summary: string;
  /** 员工（或返工的执行岗）接下来缺什么：账号、资料、决定、明确的验收口径。没有就是空。 */
  needs: string[];
  /** 建议下一条消息开头的一段：上轮情况、这轮先做什么。 */
  next: string;
  confidence: 'high' | 'low';
}

export type AnalyzeTurn = (input: TurnAnalysisInput, retry?: { previous: number; error?: string }) => Promise<unknown>;

/**
 * 校验模型输出。完成情况与把握必须在枚举内、摘要必须有，否则抛错由调用方记失败。长度和条数不靠模型自己数：
 * 超出的截断，needs 里不是文本的丢掉，next 可以为空（已按验收完成时没什么要接着说的）。
 */
export function turnAnalysis(value: unknown): TurnAnalysis {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CompanyError('invalid', '完工分析结果格式错误');
  const v = value as Record<string, unknown>;
  if (!['completed', 'partial', 'blocked', 'rejected'].includes(String(v.status))) throw new CompanyError('invalid', '完工分析的完成情况无效');
  if (!['high', 'low'].includes(String(v.confidence))) throw new CompanyError('invalid', '完工分析的把握无效');
  const text = (raw: unknown, max: number): string =>
    (typeof raw === 'string' ? raw : '').trim().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, max);
  const summary = text(v.summary, SUMMARY_LIMIT);
  if (!summary) throw new CompanyError('invalid', '完工分析缺少摘要');
  const needs = (Array.isArray(v.needs) ? v.needs : []).map(item => text(item, NEED_LIMIT)).filter(Boolean).slice(0, NEEDS_MAX);
  return { status: v.status as TurnAnalysis['status'], summary, needs, next: text(v.next, NEXT_LIMIT), confidence: v.confidence as TurnAnalysis['confidence'] };
}

/** 执行端代收结果时加在最前面的说明行：不是员工写的，交给模型前去掉，免得被当成交付格式的疑点。 */
const RUNNER_PREFIX = /^\s*执行端自动收集的工作结果[:：]?[ \t]*\n*/;
const clip = (raw: string): { text: string; cut: boolean } => clipped(raw.replace(RUNNER_PREFIX, ''));
const clipped = (text: string): { text: string; cut: boolean } =>
  text.length > ANALYSIS_TEXT_LIMIT ? { text: text.slice(0, ANALYSIS_TEXT_LIMIT), cut: true } : { text, cut: false };

interface AuditRow { id: RecordId; task: RecordId; action: string; evidence: string; at: unknown }

/**
 * 分析最近还没分析过的结果，每轮最多 ANALYSES_PER_RUN 条（与补译共用老板端的一分钟）。先分析没失败过的；失败后分别隔 10 分钟、8 小时再试，
 * 三次后放弃。写库用审计行做键，同一条结果只有一条分析。
 */
export async function analyzeTurns(db: Surreal, analyze: AnalyzeTurn, now = Date.now(), distinctBackup = false): Promise<{ analyzed: number; failed: number }> {
  const result = { analyzed: 0, failed: 0 };
  // 心跳：返工消息只在分析任务确实在跑时才等分析（见 OutboundMessageStore.awaitingAnalysis）。
  await db.query('UPSERT company_meta:analysis SET at = time::now();').catch(() => undefined);
  // 每分钟都跑：先只取编号，选出本轮要分析的再读正文（一条结果最长近三万字）。【通道回滚】是执行端自己的记录，不是员工的工作结果。
  const [candidates] = await db.query<[Array<{ id: RecordId; at: unknown }>]>(
    `SELECT id, at FROM audit WHERE at > time::now() - ${WINDOW_DAYS}d AND action IN $actions
      AND type::is_string(evidence) AND evidence != '' AND !string::starts_with(evidence, '【通道回滚】')
      AND id NOT IN (SELECT VALUE source FROM turn_analysis WHERE at > time::now() - ${WINDOW_DAYS}d
        AND (summary != NONE OR (attempts >= $max AND !($distinctBackup AND attempts = 4 AND error = $manualTimeout)) OR failed_at >= <datetime>$cutoff OR (attempts = 2 AND failed_at >= <datetime>$recovery)))
      ORDER BY at DESC LIMIT 60;`, { actions: [...ANALYSIS_ACTIONS], max: MAX_ATTEMPTS, distinctBackup, manualTimeout: MANUAL_TIMEOUT, recovery: new Date(now - RECOVERY_MS).toISOString(), cutoff: new Date(now - RETRY_MS).toISOString() });
  if (!candidates?.length) return result;
  const [done] = await db.query<[Array<{ source: RecordId; summary?: string; attempts?: number; error?: string; failed_at?: unknown }>]>(
    'SELECT source, summary, attempts, error, failed_at FROM turn_analysis WHERE source IN $ids;', { ids: candidates.map(row => row.id) });
  const prior = new Map((done ?? []).map(row => [String(row.source.id), row]));
  const failedAt = (row: { id: RecordId }) => { const at = prior.get(String(row.id.id))?.failed_at; return at ? new Date(at as string).getTime() || 0 : 0; };
  const pending = candidates.filter(row => {
    const seen = prior.get(String(row.id.id));
    return !seen || (!seen.summary && ((seen.attempts ?? 0) < MAX_ATTEMPTS ||
      (distinctBackup && seen.attempts === 4 && seen.error === MANUAL_TIMEOUT)) && failedAt(row) < now - (seen.attempts === 2 ? RECOVERY_MS : RETRY_MS));
  }).sort((a, b) => failedAt(a) - failedAt(b)).slice(0, ANALYSES_PER_RUN);
  if (!pending.length) return result;
  const [rows] = await db.query<[AuditRow[]]>('SELECT id, task, action, evidence, at FROM audit WHERE id IN $ids;', { ids: pending.map(row => row.id) });
  for (const row of rows ?? []) {
    const rid = new RecordId('turn_analysis', String(row.id.id));
    const hash = sha256Hex(row.evidence);
    const recovery = prior.get(String(row.id.id))?.attempts === 4;
    if (recovery) {
      const [claimed] = await db.query<[unknown[]]>(
        `UPDATE $rid SET attempts = 5, elapsed_ms = NONE, error = 'backup: pending', at = time::now()
         WHERE summary = NONE AND attempts = 4 AND error = $manualTimeout AND source = $source
           AND source_hash = $hash AND task = $task AND action = $action RETURN AFTER;`,
        { rid, manualTimeout: MANUAL_TIMEOUT, source: row.id, hash, task: row.task, action: row.action });
      if (!claimed.length) continue;
    }
    let stage = 'load';
    const started = Date.now();
    try {
      const [tasks] = await db.query<[Array<{ title?: string; context?: string; requirement?: string; resources?: string; acceptance_text?: string; state?: string }>]>(
        'SELECT title, context, requirement, resources, acceptance_text, state FROM $task;', { task: row.task });
      const task = tasks?.[0];
      if (!task || task.state === 'void') {
        // 任务已作废：不花模型额度，记一条放弃，之后不再选中。
        await db.query('UPSERT $rid SET source = $source, task = $task, action = $action, source_hash = $hash, attempts = $max, failed_at = time::now(), at = time::now();',
          { rid, source: row.id, task: row.task, action: row.action, hash, max: recovery ? 5 : MAX_ATTEMPTS });
        continue;
      }
      const shown = clip(row.evidence);
      let submitted: { text: string; cut: boolean } | undefined;
      if (row.action === 'return' || row.action === 'owner_reject') {
        const [subs] = await db.query<[Array<{ evidence?: string; at: unknown }>]>(
          "SELECT evidence, at FROM audit WHERE task = $task AND action IN ['submit', 'owner_submit'] AND at < $at ORDER BY at DESC LIMIT 1;", { task: row.task, at: row.at });
        if (typeof subs?.[0]?.evidence === 'string' && subs[0].evidence) submitted = clip(subs[0].evidence);
      }
      const last = prior.get(String(row.id.id));
      stage = 'model';
      const answerRaw = await analyze({
        action: row.action,
        task: { title: String(task.title ?? ''), requirement: clip(task.requirement?.trim() || requirementOf(task.context ?? '')).text,
          ...(task.resources ? { resources: task.resources } : {}), ...(task.acceptance_text ? { acceptance: clip(task.acceptance_text).text } : {}) },
        result: shown.text, ...(submitted ? { submitted: submitted.text } : {}),
      }, { previous: last?.attempts ?? 0, error: last?.error });
      stage = 'validate';
      const parsed = turnAnalysis(answerRaw);
      stage = 'persist';
      // 把握不只听模型自评：它没看全的结果，一律按把握不足。
      const lowReason = shown.cut || submitted?.cut ? '结果原文过长，模型只看了前一部分' : undefined;
      await db.query(`UPSERT $rid SET source = $source, task = $task, action = $action, source_hash = $hash, status = $status, summary = $summary,
        needs = $needs, next = $next, confidence = $confidence, low_reason = $low_reason, failed_at = NONE, error = NONE, elapsed_ms = $elapsed, at = time::now();`,
        { rid, source: row.id, task: row.task, action: row.action, hash, status: parsed.status, summary: parsed.summary, needs: parsed.needs,
          next: parsed.next || undefined, confidence: lowReason ? 'low' : parsed.confidence, low_reason: lowReason, elapsed: Date.now() - started });
      result.analyzed++;
    } catch (error) {
      // 记下哪一步失败、错误类别与耗时；CompanyError 的文字是本模块自己写的形态描述，其它错误只留类别，模型正文与员工输出不进库也不进日志。
      const lane = stage === 'model' && error instanceof CompanyError
        ? ((error as { fallbackAttempted?: boolean }).fallbackAttempted ? 'backup' : 'primary') : '';
      const reason = `${stage}${lane ? "/" + lane : ""}: ${error instanceof CompanyError ? `${error.code} ${error.message}` : error instanceof SyntaxError ? 'invalid_json' : stage === 'persist' || stage === 'load' ? 'database_error' : 'error'}`.slice(0, 300);
      const previous = prior.get(String(row.id.id))?.attempts ?? 0;
      // A successful retry clears the row error. Keep a bounded, content-free journal event per model refusal.
      if (lane && error instanceof CompanyError && error.code === 'upstream_error' && error.message === '译文服务返回 403') {
        console.warn('turn_analysis: model_forbidden', JSON.stringify({ lane, status: 403, attempt: previous + 1 }));
      }
      const params = { rid, source: row.id, task: row.task, action: row.action, hash, error: reason,
        elapsed: Date.now() - started, previous: recovery ? 5 : previous, nextAttempt: previous + 1 };
      // 仅重试诊断写入。第一次已提交但响应丢失时，条件阻止再计数及覆盖更新的结果。
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const [changed] = await db.query<[{ attempts: number }[]]>(
            `UPSERT $rid SET source = $source, task = $task, action = $action, source_hash = $hash,
              attempts = $nextAttempt, failed_at = time::now(), error = $error, elapsed_ms = $elapsed, at = time::now()
              WHERE summary = NONE AND (attempts ?? 0) = $previous AND (source = NONE OR source = $source) RETURN AFTER;`, params);
          if (!changed?.length) {
            const [existing] = await db.query<[unknown[]]>(
              'SELECT id FROM $rid WHERE source = $source AND (summary != NONE OR attempts >= $nextAttempt);', params);
            if (!existing?.length) throw new Error('diagnostic_unconfirmed');
          }
          break;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : '';
          const category = /transaction conflict|resource busy/i.test(message) ? 'conflict'
            : /timed? ?out|deadline/i.test(message) ? 'timeout'
            : /session|token|expired/i.test(message) ? 'session'
            : /network|connection|socket/i.test(message) ? 'transport'
            : /field|schema/i.test(message) ? 'schema' : 'unknown';
          console.error('turn_analysis: failure_record_write_failed', JSON.stringify({ stage, lane, attempt, category }));
          if (attempt === 2) throw new Error('turn_analysis: failure_record_write_failed');
          await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
        }
      }
      result.failed++;
    }
  }
  return result;
}

export interface TurnAnalysisView extends TurnAnalysis { lowReason?: string; at: string }

/** 一批审计行的分析（审计编号 → 分析）；只返回已经有结论的。 */
export async function turnAnalysesOf(db: Surreal, audits: ReadonlyArray<{ id?: unknown }>): Promise<Record<string, TurnAnalysisView>> {
  const ids = audits.map(row => row.id).filter((id): id is RecordId => id instanceof RecordId);
  if (!ids.length) return {};
  const [rows] = await db.query<[Array<Record<string, unknown>>]>(
    'SELECT source, status, summary, needs, next, confidence, low_reason, at FROM turn_analysis WHERE source IN $ids AND summary != NONE;', { ids });
  return Object.fromEntries((rows ?? []).map(row => [String((row.source as RecordId).id), {
    status: row.status as TurnAnalysis['status'], summary: String(row.summary), needs: Array.isArray(row.needs) ? row.needs.map(String) : [],
    next: String(row.next ?? ''), confidence: row.confidence === 'high' ? 'high' as const : 'low' as const,
    ...(typeof row.low_reason === 'string' ? { lowReason: row.low_reason } : {}),
    at: row.at instanceof Date ? row.at.toISOString() : String(row.at ?? ''),
  }]));
}
