/**
 * 有界、脱敏的 Magpie 逐请求摘要（v0.13.157，AC-M1）。
 *
 * 输入只来自受信 task→session 映射的 Magpie usage 行；输出只保留验收允许的字段：
 * status / model / provider / 输入输出与缓存计数 / priced / cost / handed_on / 脱敏时间。
 * - 缺字段、缺时间或读取失败都是 unknown，**不补 0**；
 * - failed（HTTP 失败）与 unpriced（未计价）是两条独立维度，不互相冒充；
 * - 行数、分页与时间窗由调用方固定上限，投影永远不超过 limit 行。
 */

export interface MagpieRequestView {
  at: string | null;
  handedOn: string | null;
  status: number | null;
  model: string | null;
  provider: string | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  priced: boolean | null;
  cost: number | null;
  failed: boolean | null;
}

export interface MagpieRequestsTotals {
  requests: number;
  failed: number | null;
  unpriced: number | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  pricedCostUsd: number | null;
}

export interface MagpieRequestsSummary {
  state: 'ok' | 'truncated' | 'unknown';
  source: 'magpie-requests';
  observedAt: string;
  window: { period: '24h' | '7d' | '30d'; from: string | null; to: string | null };
  pagination: { offset: number; limit: number; matched: number; returned: number };
  rows: MagpieRequestView[];
  totals: MagpieRequestsTotals;
  complete: boolean | null;
  notes?: string[];
}

const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const integerOrNull = (value: unknown): number | null => {
  const n = numberOrNull(value);
  return n !== null && Number.isInteger(n) ? n : null;
};

const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= 200 ? text : null;
};

function isoOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    // Magpie 的 handed_on 既可能是 unix 秒，也可能是毫秒；按量级判，不猜未来时间。
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

/** 一行 usage → 验收允许的脱敏请求视图；未知字段保持 null。 */
export function magpieRequestView(row: Record<string, unknown>): MagpieRequestView {
  const status = integerOrNull(row.status);
  const priced = typeof row.priced === 'boolean' ? row.priced : null;
  const cost = priced === true ? numberOrNull(row.cost) : null;
  return {
    at: isoOrNull(row.t ?? row.at),
    handedOn: isoOrNull(row.handed_on ?? row.handedOn),
    status,
    model: textOrNull(row.model ?? row.served),
    provider: textOrNull(row.provider),
    input: integerOrNull(row.in ?? row.input),
    output: integerOrNull(row.out ?? row.output),
    cacheRead: integerOrNull(row.cache_read ?? row.cacheRead),
    cacheWrite: integerOrNull(row.cache_write ?? row.cacheWrite),
    priced,
    cost,
    failed: status === null ? null : status >= 400,
  };
}

const sumKnown = (values: Array<number | null>): number | null =>
  values.length > 0 && values.every((value): value is number => value !== null)
    ? values.reduce((sum, value) => sum + value, 0)
    : null;

const countKnown = (values: Array<boolean | null>, wanted: boolean): number | null =>
  values.length > 0 && values.every((value): value is boolean => value !== null)
    ? values.filter(value => value === wanted).length
    : null;

/**
 * 把一批真实 usage 行投影成摘要。rows === undefined 表示来源不可读：state=unknown，所有统计为 null。
 * 空数组同样不能证明“0 次请求”（Magpie 可能滞后或超出保留期），保持 unknown。
 */
export function summarizeMagpieRequests(
  rows: ReadonlyArray<Record<string, unknown>> | undefined,
  options: { limit?: number; offset?: number; observedAt?: string; period?: '24h' | '7d' | '30d' } = {},
): MagpieRequestsSummary {
  const limit = Math.min(20, Math.max(1, Math.trunc(options.limit ?? 20)));
  const offset = Math.min(500, Math.max(0, Math.trunc(options.offset ?? 0)));
  const observedAt = options.observedAt ?? new Date().toISOString();
  const period = options.period ?? '30d';
  const views = (rows ?? []).map(magpieRequestView);
  // 稳定顺序：时间新的在前；没有时间的行保持原始相对顺序排在最后。
  const sorted = views
    .map((view, index) => ({ view, index, at: view.at ? Date.parse(view.at) : Number.NEGATIVE_INFINITY }))
    .sort((a, b) => (b.at - a.at) || (a.index - b.index))
    .map(item => item.view);
  const matched = sorted.length;
  const page = sorted.slice(offset, offset + limit);

  if (rows === undefined || matched === 0) {
    return {
      state: 'unknown',
      source: 'magpie-requests',
      observedAt,
      window: { period, from: null, to: null },
      pagination: { offset, limit, matched, returned: 0 },
      rows: [],
      totals: {
        requests: matched,
        failed: null,
        unpriced: null,
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        pricedCostUsd: null,
      },
      complete: null,
      notes: [rows === undefined ? 'Magpie 来源不可读，缺失数据不能当作 0' : '有界窗口内没有匹配请求，不证明零请求'],
    };
  }

  const times = sorted.map(view => view.at).filter((value): value is string => value !== null);
  const from = times.length ? times.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b)) : null;
  const to = times.length ? times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
  const truncated = matched > offset + page.length;
  const pricedRows = page.filter(view => view.priced === true);
  const pricedCostUsd = pricedRows.length === 0
    ? null
    : pricedRows.every(view => view.cost !== null)
      ? pricedRows.reduce((sum, view) => sum + (view.cost ?? 0), 0)
      : null;
  return {
    state: truncated ? 'truncated' : 'ok',
    source: 'magpie-requests',
    observedAt,
    window: { period, from, to },
    pagination: { offset, limit, matched, returned: page.length },
    rows: page,
    totals: {
      requests: matched,
      failed: countKnown(page.map(view => view.failed), true),
      unpriced: countKnown(page.map(view => view.priced), false),
      input: sumKnown(page.map(view => view.input)),
      output: sumKnown(page.map(view => view.output)),
      cacheRead: sumKnown(page.map(view => view.cacheRead)),
      cacheWrite: sumKnown(page.map(view => view.cacheWrite)),
      pricedCostUsd,
    },
    complete: !truncated,
  };
}
