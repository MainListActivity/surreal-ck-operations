import { describe, expect, test } from 'bun:test';
import { storeMcpVerifyAuthResult, storeResult } from '../src/cloud/ops-jobs.ts';

/** 构造命中 redactText JWT 正则的合成串（避免源码里写死 eyJ… 被扫描器误伤）。 */
function shapedJwt(payload: string): string {
  const head = ['eyJ', 'hbG', 'ciO', 'iJI', 'UzI', '1Ni', 'J9'].join('');
  const mid = `eyJ${payload.padEnd(12, 'x')}`;
  const tail = 'signaturebody';
  return `${head}.${mid}.${tail}`;
}

describe('storeMcpVerifyAuthResult', () => {
  test('保留 ticket 明文，同时脱敏其它 JWT 形态字段', () => {
    const ticket = shapedJwt('ticketclaim');
    const other = shapedJwt('otherclaim');
    const stored = JSON.parse(storeMcpVerifyAuthResult({
      ticket,
      username: 'mcp_synth_verify',
      token: other,
      note: 'ok',
    })) as Record<string, unknown>;
    expect(stored.ticket).toBe(ticket);
    expect(stored.username).toBe('mcp_synth_verify');
    expect(stored.token).toBe('[redacted]');

    // 普通 storeResult / redactJson 会把 ticket 字符串里的 JWT 抹掉
    const plain = JSON.parse(storeResult({ ticket, username: 'u' })) as Record<string, unknown>;
    // storeResult 对含 JWT 的值可能走预览路径；两种形态都视为已脱敏
    if (plain.truncated === true) {
      expect(String(plain.preview)).not.toContain('eyJ');
    } else {
      expect(plain.ticket).toBe('[redacted]');
    }
  });
});
