/** A channel is scoped to the browser's own storage partition + origin, not to a
 * particular window. Never put bearer/refresh material in a broadcast. Seal only a
 * short-lived access session to this request's ephemeral, non-exportable private key.
 * The nonce correlates replies; it is NOT user authentication. /api/me remains the
 * authority on the resulting owner session before adoption. */
import { CompactEncrypt, compactDecrypt, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';
import type { ParsedMe, Session } from './auth.ts';

const ALG = 'ECDH-ES', ENC = 'A256GCM';
const TYPE = 'sck.owner.tab-session';
export const OWNER_AUTH_CHANNEL = 'sck.owner.auth';
export interface OwnerTabRelay {
  recover(): Promise<boolean>;
  cancel(): void;
  signout(): void;
  close(): void;
}
export const noOwnerRelay: OwnerTabRelay = { recover: async () => false, cancel() {}, signout() {}, close() {} };

interface Hooks {
  origin: string;
  read(): Session | undefined;
  store(session: Session): void;
  parse(token: string): ParsedMe;
  verify(session: Session, me: Extract<ParsedMe, { ok: true }>['me'], signal: AbortSignal): Promise<boolean>;
  loggedOut(): void;
}
type RecordLike = Record<string, unknown>;
const record = (x: unknown): x is RecordLike => x !== null && typeof x === 'object' && !Array.isArray(x);
const isNonce = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const coordinate = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(v);
function pub(v: unknown): JWK | undefined {
  if (!record(v) || v.kty !== 'EC' || v.crv !== 'P-256' || !coordinate(v.x) || !coordinate(v.y) || 'd' in v) return;
  return { kty: 'EC', crv: 'P-256', x: v.x, y: v.y };
}
function accessOnly(o: unknown, parse: Hooks['parse']): Session | undefined {
  if (!record(o) || typeof o.accessToken !== 'string' || o.accessToken.length > 16_384
      || typeof o.expiresAt !== 'number' || !Number.isFinite(o.expiresAt)) return;
  const identity = parse(o.accessToken);
  if (!identity.ok) return;
  const expiresAt = Math.min(o.expiresAt, identity.me.exp * 1000);
  return expiresAt > Date.now() ? { accessToken: o.accessToken, expiresAt } : undefined;
}

export function makeOwnerRelay(channel: BroadcastChannel, hooks: Hooks): OwnerTabRelay {
  let closed = false, epoch = 0, serving = 0;
  type Pending = {
    nonce: string; key?: CryptoKey; controller: AbortController; timer?: ReturnType<typeof setTimeout>;
    verifying: boolean; finish(ok: boolean): void;
  };
  let pending: Pending | undefined;
  const cancel = () => { epoch++; pending?.finish(false); };
  async function respond(nonce: string, jwk: JWK) {
    if (serving >= 4) return;
    const current = hooks.read(), minimal = accessOnly(current, hooks.parse), generation = epoch;
    if (!minimal) return;
    serving++;
    try {
      const key = await importJWK(jwk, ALG);
      const bytes = new TextEncoder().encode(JSON.stringify({ nonce, ...minimal }));
      const envelope = await new CompactEncrypt(bytes).setProtectedHeader({ alg: ALG, enc: ENC, typ: TYPE }).encrypt(key);
      if (!closed && epoch === generation && hooks.read() === current && minimal.expiresAt > Date.now()) {
        channel.postMessage({ type: 'session_response', nonce, sealed: envelope });
      }
    } finally { serving--; }
  }
  async function receive(p: Pending, sealed: string) {
    if (!p.key || p.verifying) return;
    const { plaintext, protectedHeader } = await compactDecrypt(sealed, p.key, {
      keyManagementAlgorithms: [ALG], contentEncryptionAlgorithms: [ENC],
    });
    if (p !== pending || p.verifying || protectedHeader.typ !== TYPE) return;
    const decoded: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    if (!record(decoded) || decoded.nonce !== p.nonce) return;
    const session = accessOnly(decoded, hooks.parse);
    if (!session) return;
    const identity = hooks.parse(session.accessToken);
    if (!identity.ok) return;
    p.verifying = true;
    clearTimeout(p.timer);
    p.timer = setTimeout(() => p.finish(false), 8_000);
    const valid = await hooks.verify(session, identity.me, p.controller.signal);
    if (p !== pending) return;
    if (!valid || hooks.read() || session.expiresAt <= Date.now()) return p.finish(false);
    hooks.store(session);
    p.finish(true);
  }
  async function handle(event: MessageEvent<unknown>) {
    if (closed || event.origin !== hooks.origin || !record(event.data)) return;
    const data = event.data;
    if (data.type === 'signout') { cancel(); hooks.loggedOut(); return; }
    if (!isNonce(data.nonce)) return;
    if (data.type === 'session_request') {
      const jwk = pub(data.recipient);
      if (jwk) await respond(data.nonce, jwk);
    } else if (data.type === 'session_response' && pending?.nonce === data.nonce
        && typeof data.sealed === 'string' && data.sealed.length <= 32_768) {
      await receive(pending, data.sealed);
    }
  }
  const listener = (e: MessageEvent<unknown>) => { void handle(e).catch(() => { /* Invalid/unavailable peers never authenticate this tab. */ }); };
  channel.addEventListener('message', listener);
  return {
    recover() {
      if (closed || pending || hooks.read()) return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        const p: Pending = {
          nonce: crypto.randomUUID(), controller: new AbortController(), verifying: false,
          finish(ok) {
            if (p !== pending) return;
            pending = undefined;
            clearTimeout(p.timer);
            p.controller.abort();
            resolve(ok);
          },
        };
        pending = p;
        p.timer = setTimeout(() => p.finish(false), 240);
        void (async () => {
          const keys = await generateKeyPair(ALG, { crv: 'P-256', extractable: false });
          const recipient = await exportJWK(keys.publicKey);
          if (p !== pending) return;
          p.key = keys.privateKey;
          channel.postMessage({ type: 'session_request', nonce: p.nonce, recipient });
        })().catch(() => p.finish(false));
      });
    },
    cancel,
    signout() {
      cancel();
      if (!closed) try { channel.postMessage({ type: 'signout' }); } catch { /* Local signout must not depend on transport. */ }
    },
    close() {
      closed = true;
      cancel();
      channel.removeEventListener('message', listener);
      channel.close();
    },
  };
}
