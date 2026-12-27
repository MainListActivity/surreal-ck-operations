import { describe, expect, test } from 'bun:test';
import {
  createMcpTicketSealKeypair,
  isMcpSealedTicket,
  mcpTicketDeliverySealOf,
  sealMcpTicket,
} from '../src/mcp-ticket-seal.ts';

describe('mcp-ticket-seal', () => {
  test('往返密封：私钥打开后得原文；dispose 后拒绝再开', () => {
    const keypair = createMcpTicketSealKeypair();
    const sealed = sealMcpTicket('synth-access-token-value', keypair.seal);
    expect(isMcpSealedTicket(sealed)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('synth-access-token-value');
    expect(keypair.open(sealed)).toBe('synth-access-token-value');
    keypair.dispose();
    expect(() => keypair.open(sealed)).toThrow(/已丢弃/);
  });

  test('跨密钥对无法打开；脏 deliverySeal 被拒绝', () => {
    const a = createMcpTicketSealKeypair();
    const b = createMcpTicketSealKeypair();
    const sealed = sealMcpTicket('secret-ticket', a.seal);
    expect(() => b.open(sealed)).toThrow();
    a.dispose();
    b.dispose();

    expect(mcpTicketDeliverySealOf(undefined)).toBeUndefined();
    expect(mcpTicketDeliverySealOf({ alg: 'other', publicKey: 'x' })).toBeUndefined();
    expect(mcpTicketDeliverySealOf({ alg: 'ecdh-p256-aes-256-gcm', publicKey: 'not-base64-key!!!' })).toBeUndefined();
    expect(mcpTicketDeliverySealOf(createMcpTicketSealKeypair().seal)?.alg).toBe('ecdh-p256-aes-256-gcm');
  });
});
