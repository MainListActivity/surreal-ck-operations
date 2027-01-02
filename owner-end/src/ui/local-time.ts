/** Browser display helpers. Keep API timestamps and calendar-date keys unchanged. */
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function parsedDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const d = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  return Number.isFinite(d.getTime()) ? d : undefined;
}

export function localDateKey(d: Date = new Date()): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
}

export function timeText(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const d = parsedDate(value);
  if (!d) return String(value);
  return `${localDateKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function clientTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时区';
}

// Only a complete timezone-qualified instant denotes an instant. Date keys and
// unspecified wall times are not converted. Keep opaque addresses/IDs unchanged.
const inlineInstant = /(?:https?:\/\/[^\s<>]+)|(?<![A-Za-z0-9_./-])(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))(?![A-Za-z0-9_])/g;
export function reportLocalText(source: string): string {
  return source.replace(inlineInstant, (original, instant: string | undefined) => {
    if (!instant) return original;
    const d = parsedDate(instant);
    const civilDate = instant.slice(0,10), midnight = new Date(civilDate+'T00:00:00Z');
    if (!d || !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0,10)!==civilDate ||
        Number(instant.slice(11,13))>23 || Number(instant.slice(14,16))>59 || Number(instant.slice(17,19))>59) return original;
    const fractional = /\.\d+/.exec(instant)?.[0] ?? '';
    const offset = -d.getTimezoneOffset(), abs = Math.abs(offset);
    return `${timeText(d)}:${pad(d.getSeconds())}${fractional} UTC${offset<0?'-':'+'}${pad(Math.floor(abs/60))}:${pad(abs%60)}`;
  });
}

/** Window bounds include milliseconds and the actual offset at each instant
 * so that a repeated/skipped local hour at a DST transition is unambiguous. */
function preciseLocalTime(d: Date): string {
  const offset = -d.getTimezoneOffset(), absolute = Math.abs(offset);
  return `${timeText(d)}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)} UTC${offset<0?'-':'+'}${pad(Math.floor(absolute/60))}:${pad(absolute%60)}`;
}
export function reportWindowText(start: unknown, end: unknown, hours?: number): string | undefined {
  const a = parsedDate(start), b = parsedDate(end);
  if (!a || !b || b.getTime() <= a.getTime()) return undefined;
  const duration = (b.getTime()-a.getTime())/3600000;
  // Do not round, infer or silently invent a window for legacy rows.
  if (hours !== undefined && hours !== duration) return undefined;
  return `${preciseLocalTime(a)} ~ ${preciseLocalTime(b)}（${clientTimeZone()}，${duration} 小时）`;
}
