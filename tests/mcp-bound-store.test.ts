import { describe, expect, test } from 'bun:test';
import { storeMcpVerifyAuthResult, storeResult } from '../src/cloud/ops-jobs.ts';
import { createMcpTicketSealKeypair, sealMcpTicket } from '../src/mcp-ticket-seal.ts';

/** 构造命中 redactText JWT 正则的合成串（避免源码里写死 eyJ… 被扫描器误伤）。 */
function shapedJwt(payload: string): string {
  const head = ['eyJ', 'hbG', 'ciO', 'iJI', 'UzI', '1Ni', 'J9'].join('');
  const mid = `eyJ${payload.padEnd(12, 'x')}`;
  const tail = 'signaturebody';
  return `${head}.${mid}.${tail}`;
}

describe('storeMcpVerifyAuthResult', () => {
  test('拒绝保留 ticket 明文；仅保留 sealedTicket 密文并脱敏其它字段', () => {
    const ticket = shapedJwt('ticketclaim');
    const other = shapedJwt('otherclaim');
    const keypair = createMcpTicketSealKeypair();
    const sealedTicket = sealMcpTicket(ticket, keypair.seal);
    const stored = JSON.parse(storeMcpVerifyAuthResult({
      ticket,
      sealedTicket,
      username: 'mcp_synth_verify',
      token: other,
      note: 'ok',
    })) as Record<string, unknown>;
    expect(stored.ticket).toBeUndefined();
    expect(stored.sealedTicket).toEqual(sealedTicket);
    expect(stored.username).toBe('mcp_synth_verify');
    // token 类字段由 redactJson 剥除或替换为 [redacted]，两种都算脱敏。
    expect(stored.token === undefined || stored.token === '[redacted]').toBe(true);
    // 打开密文仍可得原票据（证明落库的是可认证密文而非明文）。
    expect(keypair.open(sealedTicket)).toBe(ticket);
    keypair.dispose();

    // 普通 storeResult / redactJson 会把 ticket 字符串里的 JWT 抹掉
    const plain = JSON.parse(storeResult({ ticket, username: 'u' })) as Record<string, unknown>;
    if (plain.truncated === true) {
      expect(String(plain.preview)).not.toContain('eyJ');
    } else {
      expect(plain.ticket).toBe('[redacted]');
    }
  });

  test('误传入仅有明文 ticket 时落库结果不含 ticket', () => {
    const ticket = shapedJwt('onlyplain');
    const stored = JSON.parse(storeMcpVerifyAuthResult({
      ticket,
      username: 'u',
    })) as Record<string, unknown>;
    expect(stored.ticket).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain(ticket);
  });
});
