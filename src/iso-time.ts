/**
 * 时间归一化：数据库 datetime 在不同 SDK 版本里的 JS 形态不一样，读取路径必须都能认出它。
 *
 * surrealdb 2.x 给的 datetime 不是 Date 实例，而是自带的 DateTime 对象（`instanceof Date` 为 false，
 * `String(value)` 是带纳秒的 ISO 文本）。只认 `value instanceof Date` 的转换会把这类时间整个读成 null 或空串：
 * 线上协调身份读到的报告与验收证据时间全为空，就是这个原因。
 *
 * 这里统一两种形态：
 * - `isoDateTimeOf`：datetime（Date 或 DateTime 对象或 ISO 文本）→ 毫秒 ISO；认不出时返回空串（不编造时间）。
 * - `isoSecondsOf`：unix 秒（任务的租约与进展字段）→ 毫秒 ISO。
 *
 * 纳秒被截到毫秒：同一时间戳在不同写入路径下文本一致，比较与排序不再退化。
 */
export const ISO_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/** datetime（Date、SDK 的 DateTime 对象或 ISO 文本）→ 毫秒 ISO；认不出时返回空串。 */
export const isoDateTimeOf = (value: unknown): string => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  const match = ISO_TIME.exec(String(value ?? ''));
  if (!match) return '';
  const ms = Date.parse(`${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}${match[3]}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
};

/** unix 秒 → 毫秒 ISO；不是有限数时返回 null。 */
export const isoSecondsOf = (value: unknown): string | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return new Date(value * 1000).toISOString();
};
