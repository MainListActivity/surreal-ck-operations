import { describe, expect, test } from 'bun:test';
import { isoDateTimeOf, isoSecondsOf } from '../src/iso-time.ts';

/**
 * SDK 2.2.2 给的数据库 datetime 不是 Date 实例（instanceof Date 为 false），而是 DateTime 对象：
 * String() 得到带纳秒的 ISO 文本。只认 Date 的读法会把这类时间全部读成 null（线上 coord.task 的
 * 报告与证据时间全为 null 就是这个根因）。这里用同样的形状锁住归一化。
 */
class DateTimeLike {
  constructor(private readonly text: string) {}
  toString(): string { return this.text; }
}

describe('时间归一化：数据库 datetime', () => {
  test('DateTime 对象读成毫秒 ISO（纳秒截断到毫秒）', () => {
    const value = new DateTimeLike('2026-12-17T00:19:01.123456789Z');
    expect(value instanceof Date).toBe(false);
    expect(isoDateTimeOf(value)).toBe('2026-12-17T00:19:01.123Z');
  });

  test('带时区偏移的时间归一到 UTC', () => {
    expect(isoDateTimeOf(new DateTimeLike('2026-12-17T08:19:01.5+08:00'))).toBe('2026-12-17T00:19:01.500Z');
  });

  test('Date 实例、ISO 文本与空值', () => {
    expect(isoDateTimeOf(new Date('2026-12-17T00:19:01.123Z'))).toBe('2026-12-17T00:19:01.123Z');
    expect(isoDateTimeOf('2026-12-17T00:19:01.123Z')).toBe('2026-12-17T00:19:01.123Z');
    expect(isoDateTimeOf('2026-12-17T00:19:01Z')).toBe('2026-12-17T00:19:01.000Z');
    for (const bad of ['', 'not a time', null, undefined, {}, new Date('nope'), Number.NaN]) {
      expect(isoDateTimeOf(bad), String(bad)).toBe('');
    }
  });
});

describe('时间归一化：unix 秒', () => {
  test('任务租约与进展字段是 unix 秒', () => {
    expect(isoSecondsOf(1797466741)).toBe('2026-12-17T00:19:01.000Z');
    expect(isoSecondsOf(1797466741.5)).toBe('2026-12-17T00:19:01.500Z');
    for (const bad of [undefined, null, '1797466741', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isoSecondsOf(bad), String(bad)).toBeNull();
    }
  });
});
