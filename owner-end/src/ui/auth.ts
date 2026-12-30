/**
 * 老板端登录：ma_hono OIDC PKCE（company-console 公开 client）。
 *
 * 老板显式授权：会话放同源 localStorage；PKCE 临时项与配置保留在 sessionStorage。
 * 不用认证 Cookie。刷新旋转在跨标签锁内完成，临时网络失败保留会话。
 */

import { noOwnerRelay, OWNER_AUTH_CHANNEL, type OwnerTabRelay } from './owner-tab-relay.ts';
import { safeReturnHash } from './safe-return-hash.ts';
export { safeReturnHash };

/** 网关 GET /api/config 的返回。 */
export interface AuthConfig {
  issuer: string;
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  audience: string;
  /** 公司库地址；页面以老板令牌直连。缺失时页面无法读取数据。 */
  db?: DbConfig;
}

export interface DbConfig {
  url: string;
  namespace: string;
  database: string;
}

export interface Session {
  accessToken: string;
  refreshToken?: string;
  /** 毫秒时间戳。 */
  expiresAt: number;
}

export interface PkcePending {
  state: string;
  verifier: string;
  returnHash?: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const SESSION_KEY = 'sck.owner.session';
export const CONFIG_KEY = 'sck.owner.config';
export const PKCE_KEY = 'sck.owner.pkce';
export const CALLBACK_PATH = '/auth/callback';
/** 距离过期不足这么久（毫秒）就续期。 */
export const REFRESH_AHEAD_MS = 60_000;

// ---- 编码与随机数 ----

export function base64UrlOf(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomBase64Url(byteCount: number): string {
  return base64UrlOf(crypto.getRandomValues(new Uint8Array(byteCount)));
}

/** code_verifier：32 字节随机数，base64url 编码后 43 个字符。 */
export function newVerifier(): string {
  return randomBase64Url(32);
}

/** code_challenge（S256）：base64url(SHA-256(verifier))。 */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlOf(new Uint8Array(digest));
}

export function newState(): string {
  return randomBase64Url(16);
}

// ---- 授权与回调 ----

/** 拼出授权地址。scope 与 redirect_uri 手工编码，保证 scope 为 %20 而不是 +。 */
export function buildAuthorizeUrl(cfg: AuthConfig, input: { redirectUri: string; state: string; challenge: string }): string {
  const query = [
    ['response_type', 'code'],
    ['client_id', cfg.clientId],
    ['redirect_uri', input.redirectUri],
    ['scope', 'openid offline_access'],
    ['state', input.state],
    ['code_challenge', input.challenge],
    ['code_challenge_method', 'S256'],
  ].map(([k, v]) => `${encodeURIComponent(k ?? '')}=${encodeURIComponent(v ?? '')}`).join('&');
  return `${cfg.authorizeUrl}${cfg.authorizeUrl.includes('?') ? '&' : '?'}${query}`;
}

export interface CallbackParams {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

/** 解析回调地址的 query（?code=…&state=…）。 */
export function parseCallback(search: string): CallbackParams {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const pick = (key: string): string | undefined => {
    const v = params.get(key);
    return v ? v : undefined;
  };
  return {
    code: pick('code'),
    state: pick('state'),
    error: pick('error'),
    errorDescription: pick('error_description'),
  };
}

/** state 必须存在且与保存的一致。 */
export function stateMatches(expected: string | undefined, returned: string | undefined): boolean {
  return typeof expected === 'string' && expected.length > 0 && expected === returned;
}

/** 换令牌的 form 体：grant_type、code、redirect_uri、client_id、code_verifier。 */
export function codeExchangeBody(input: { code: string; redirectUri: string; clientId: string; verifier: string }): string {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.verifier,
  }).toString();
}

/** 续期的 form 体：grant_type=refresh_token、refresh_token、client_id。 */
export function refreshBody(input: { refreshToken: string; clientId: string }): string {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  }).toString();
}

/** 令牌端点的 JSON 返回转成会话。缺少 access_token 或 expires_in 视为失败。 */
export function parseTokenResponse(json: unknown, now: number): Session | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const body = json as Record<string, unknown>;
  const accessToken = body.access_token;
  const expiresIn = body.expires_in;
  if (typeof accessToken !== 'string' || accessToken === '') return undefined;
  const seconds = typeof expiresIn === 'string' ? Number(expiresIn) : expiresIn;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : undefined;
  return { accessToken, refreshToken, expiresAt: now + seconds * 1000 };
}

/** 是否需要续期：没有 refresh_token 时不触发续期（由调用方决定是否已过期）。 */
export function needsRefresh(session: Session, now: number): boolean {
  const parsed = parseMeFromToken(session.accessToken, 0);
  const expiresAt = parsed.ok ? Math.min(session.expiresAt, parsed.me.exp * 1000) : session.expiresAt;
  return expiresAt - now < REFRESH_AHEAD_MS;
}

// ---- 存储 ----

const EPOCH_KEY = 'sck.owner.session.epoch';
const PKCE_TTL_MS = 10 * 60_000;
let storage: StorageLike | undefined = defaultStorage('localStorage');
let tabStorage: StorageLike | undefined = defaultStorage('sessionStorage');
let memory: Session | undefined;
let memoryRaw: string | null = null;
let memoryOnly = false;
let sessionGeneration = 0;

function defaultStorage(kind: 'localStorage' | 'sessionStorage'): StorageLike | undefined {
  try {
    if (typeof window === 'undefined' || window.top !== window || !window.isSecureContext ||
        !['/', CALLBACK_PATH].includes(window.location.pathname)) return undefined;
    return window[kind];
  } catch { return undefined; }
}

export function setAuthStorage(next: StorageLike | undefined, tab = next): void {
  sessionGeneration++;
  storage = next;
  tabStorage = tab;
  memory = undefined;
  memoryRaw = null;
  memoryOnly = false;
  configCache = undefined;
}

function isSession(value: unknown): value is Session {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.accessToken === 'string' && v.accessToken.length > 0 &&
    typeof v.expiresAt === 'number' && Number.isFinite(v.expiresAt) &&
    (v.refreshToken === undefined || typeof v.refreshToken === 'string');
}

function epoch(): string | null {
  try { return storage?.getItem(EPOCH_KEY) ?? null; } catch { return null; }
}
function removeLegacy(): void {
  if (tabStorage !== storage) try { tabStorage?.removeItem(SESSION_KEY); } catch {}
}
function readStored(raw: string): Session | undefined {
  try { const v: unknown = JSON.parse(raw); return isSession(v) ? v : undefined; } catch { return undefined; }
}

export function currentSession(): Session | undefined {
  if (!storage || memoryOnly) return memory;
  try {
    const raw = storage.getItem(SESSION_KEY);
    if (raw) {
      if (raw === memoryRaw && memory) return memory;
      memory = readStored(raw);
      memoryRaw = raw;
      removeLegacy();
      if (!memory) clearSession();
      return memory;
    }
    memory = undefined;
    memoryRaw = null;
    // Never migrate a stale legacy tab after any explicit logout.
    if (tabStorage !== storage && epoch() === null) {
      const legacy = tabStorage?.getItem(SESSION_KEY);
      const candidate = legacy ? readStored(legacy) : undefined;
      // Decode only the old owner claim shape (never use an expired token
      // as authority). Expired owner access with a nonempty refresh grant
      // must survive migration so the configured IdP can renew it.
      const now = Date.now();
      const owner = candidate && parseMeFromToken(candidate.accessToken, 0);
      if (candidate && owner?.ok && (
        (candidate.expiresAt > now && owner.me.exp * 1000 > now) ||
        Boolean(candidate.refreshToken?.trim())
      )) {
        storeSession(candidate);
        removeLegacy();
        return memory;
      }
    }
    removeLegacy();
    return undefined;
  } catch { return memory; }
}

export function storeSession(session: Session): void {
  memory = session;
  memoryRaw = JSON.stringify(session);
  try {
    if (storage) storage.setItem(SESSION_KEY, memoryRaw);
    memoryOnly = false;
    removeLegacy();
  } catch { memoryOnly = true; }
}

export function clearSession(): void {
  sessionGeneration++;
  memory = undefined;
  memoryRaw = null;
  memoryOnly = false;
  try {
    // Invalidate in-flight exchanges and rotations before removing the shared value.
    storage?.setItem(EPOCH_KEY, newState());
    storage?.removeItem(SESSION_KEY);
  } catch {}
  removeLegacy();
}

export function savePkce(pending: PkcePending): void {
  try {
    const returnHash = safeReturnHash(pending.returnHash);
    tabStorage?.setItem(PKCE_KEY, JSON.stringify({ state: pending.state, verifier: pending.verifier, createdAt: Date.now(), epoch: epoch(), ...(returnHash && { returnHash }) }));
  } catch {
    // 忽略：回调时会因为缺少 PKCE 项而提示重新登录
  }
}

/** 读出并删除 PKCE 临时项。 */
export function takePkce(): PkcePending | undefined {
  try {
    const raw = tabStorage?.getItem(PKCE_KEY);
    tabStorage?.removeItem(PKCE_KEY);
    if (!raw) return undefined;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object') {
      const v = value as Record<string, unknown>;
      if (typeof v.state === 'string' && typeof v.verifier === 'string' && typeof v.createdAt === 'number' &&
          v.createdAt <= Date.now() && Date.now() - v.createdAt <= PKCE_TTL_MS && v.epoch === epoch()) {
        const returnHash = safeReturnHash(v.returnHash);
        return { state: v.state, verifier: v.verifier, ...(returnHash && { returnHash }) };
      }
    }
  } catch {
    // 损坏的临时项视为不存在
  }
  return undefined;
}

// ---- 网络流程 ----

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

let configCache: AuthConfig | undefined;

function isConfig(value: unknown): value is AuthConfig {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return ['issuer', 'clientId', 'authorizeUrl', 'tokenUrl', 'audience'].every(k => typeof v[k] === 'string' && v[k] !== '');
}

export function clearConfigCache(): void {
  configCache = undefined;
  try {
    tabStorage?.removeItem(CONFIG_KEY);
  } catch {
    // 忽略
  }
}

/** GET /api/config（无需登录），成功后缓存在内存与 sessionStorage（仅浏览器默认 fetch）。 */
export async function loadConfig(fetcher: Fetcher = fetch): Promise<AuthConfig> {
  if (configCache) return configCache;
  if (fetcher === fetch) {
    try {
      const raw = tabStorage?.getItem(CONFIG_KEY);
      if (raw) {
        const cached: unknown = JSON.parse(raw);
        if (isConfig(cached)) {
          configCache = cached;
          return cached;
        }
      }
    } catch {
      // 损坏的缓存回退为重新拉取
    }
  }
  const res = await fetcher('/api/config', { headers: { Accept: 'application/json' } });
  const json: unknown = await res.json().catch(() => undefined);
  if (!res.ok || !isConfig(json)) throw new Error('登录配置读取失败，请稍后重试');
  configCache = json;
  if (fetcher === fetch) {
    try {
      tabStorage?.setItem(CONFIG_KEY, JSON.stringify(json));
    } catch {
      // 忽略存储写入失败
    }
  }
  return json;
}

/** Credentials are sent only to the tenant endpoints from a fresh server-owned
 * configuration response, never a caller-edited sessionStorage URL. */
async function loadTokenConfig(fetcher: Fetcher): Promise<AuthConfig> {
  const res = await fetcher('/api/config', { headers: { Accept: 'application/json' },
    cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000) });
  const value: unknown = await res.json().catch(() => undefined);
  if (!res.ok || !isConfig(value)) throw new Error('登录配置读取失败，请稍后重试');
  const issuer = new URL(value.issuer);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname);
  if ((issuer.protocol !== 'https:' && !(loopback && issuer.protocol === 'http:')) ||
      issuer.username || issuer.password || issuer.search || issuer.hash ||
      value.tokenUrl !== value.issuer.replace(/\/$/, '') + '/token' ||
      value.authorizeUrl !== value.issuer.replace(/\/$/, '') + '/authorize') {
    throw new Error('登录配置地址不合法，请稍后重试');
  }
  configCache = value;
  return value;
}

export type ParsedMe =
  | { ok: true; me: { sub: string; roles: string[]; exp: number } }
  | { ok: false; code: 'unauthorized' | 'forbidden' };

/**
 * 本地解码 JWT payload 提取老板身份与过期时间，消除首屏阻塞的 GET /api/me 请求；
 * 令牌的 RS256 签名与签发者校验由公司库 `DEFINE ACCESS owner TYPE JWT` 权威执行。
 */
export function parseMeFromToken(token: string, now: number = Date.now()): ParsedMe {
  const part = token.split('.')[1];
  if (!part) return { ok: false, code: 'unauthorized' };
  let payload: Record<string, unknown>;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const bytes = Uint8Array.from(atob(b64 + pad), (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, code: 'unauthorized' };
    payload = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'unauthorized' };
  }
  const { sub, ac, exp, rl } = payload;
  if (typeof sub !== 'string' || !sub || typeof ac !== 'string' || typeof exp !== 'number' || !Number.isFinite(exp)) {
    return { ok: false, code: 'unauthorized' };
  }
  if (exp * 1000 <= now) return { ok: false, code: 'unauthorized' };
  const roles = Array.isArray(rl)
    ? rl.filter((item): item is string => typeof item === 'string')
    : typeof rl === 'string'
      ? [rl]
      : [];
  if (ac !== 'owner' || !roles.includes('Owner')) return { ok: false, code: 'forbidden' };
  return { ok: true, me: { sub, roles, exp } };
}

/** 生成 PKCE 临时项并返回授权地址；调用方负责跳转。 */
export async function beginLogin(origin: string, fetcher: Fetcher = fetch, returnHash?: string): Promise<string> {
  const generation = sessionGeneration;
  const before = epoch();
  const cfg = await loadTokenConfig(fetcher);
  const verifier = newVerifier();
  const state = newState();
  const challenge = await challengeOf(verifier);
  if (generation !== sessionGeneration || epoch() !== before) throw new Error('登录操作已取消，请重新登录');
  savePkce({ state, verifier, returnHash });
  return buildAuthorizeUrl(cfg, { redirectUri: `${origin}${CALLBACK_PATH}`, state, challenge });
}

export type CallbackResult = ({ ok: true } | { ok: false; message: string }) & { returnHash?: string };

/** 回调页：核对 state，换取令牌并保存。失败时返回可显示的中文原因。 */
export async function completeLogin(search: string, origin: string, fetcher: Fetcher = fetch, now: number = Date.now()): Promise<CallbackResult> {
  const params = parseCallback(search);
  const pending = takePkce();
  const generation = sessionGeneration;
  const before = epoch();
  const target = pending?.returnHash ? { returnHash: pending.returnHash } : {};
  const failure = (message: string): CallbackResult => ({ ...target, ok: false, message });
  if (params.error) return failure(`登录被拒绝：${params.errorDescription ?? params.error}`);
  if (!pending) return failure('登录状态已失效，请重新登录');
  if (!params.code) return failure('回调缺少授权码，请重新登录');
  if (!stateMatches(pending.state, params.state)) return failure('登录校验失败（state 不一致），请重新登录');
  let cfg: AuthConfig;
  try {
    cfg = await loadTokenConfig(fetcher);
  } catch (error) {
    return failure(error instanceof Error ? error.message : '登录配置读取失败');
  }
  const redirectUri = `${origin}${CALLBACK_PATH}`;
  let res: Response;
  try {
    res = await fetcher(cfg.tokenUrl, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(25_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: codeExchangeBody({ code: params.code, redirectUri, clientId: cfg.clientId, verifier: pending.verifier }),
    });
  } catch {
    return failure('网络错误，无法完成登录');
  }
  const json: unknown = await res.json().catch(() => undefined);
  const session = res.ok ? parseTokenResponse(json, now) : undefined;
  if (!session) return failure('令牌换取失败，请重新登录');
  if (generation !== sessionGeneration || epoch() !== before) return failure('登录操作已取消，请重新登录');
  storeSession(session);
  return { ok: true, ...target };
}

// IndexedDB readwrite transactions serialize acquisition across same-origin
// tabs. The record is only a random lock owner plus deadline, never a credential.
// Network requests are bounded well inside the lease, and abandoned tabs release
// automatically after the deadline. No unsafe unlocked browser fallback.
const REFRESH_LEASE_MS = 60_000;
interface RefreshLease { holder: string; until: number }

function openRefreshDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('sck.owner.auth-lock', 1);
    const timer = setTimeout(() => reject(new Error('续期协调暂不可用，请重试')), 5_000);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('lease')) request.result.createObjectStore('lease');
    };
    request.onerror = request.onblocked = () => { clearTimeout(timer); reject(new Error('续期协调暂不可用，请重试')); };
    request.onsuccess = () => { clearTimeout(timer); resolve(request.result); };
  });
}

function leaseTransaction(db: IDBDatabase, holder: string, release: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('lease', 'readwrite');
    const store = tx.objectStore('lease');
    const request = store.get('refresh');
    let until = 0;
    request.onsuccess = () => {
      const old = request.result as RefreshLease | undefined;
      if (release) {
        if (old?.holder === holder) store.delete('refresh');
      } else if (!old || old.until <= Date.now()) {
        until = Date.now() + REFRESH_LEASE_MS;
        store.put({ holder, until } satisfies RefreshLease, 'refresh');
      }
    };
    tx.oncomplete = () => resolve(until);
    tx.onabort = tx.onerror = () => reject(new Error('续期协调暂不可用，请重试'));
  });
}

async function withIndexedRefreshLease<T>(run: (leaseValid: () => boolean) => Promise<T>): Promise<T> {
  if (typeof indexedDB === 'undefined') throw new Error('当前浏览器无法安全协调续期，请重试');
  const db = await openRefreshDb();
  const holder = newState();
  let until = 0;
  try {
    const deadline = Date.now() + REFRESH_LEASE_MS + 5_000;
    while (!until && Date.now() < deadline) {
      until = await leaseTransaction(db, holder, false);
      if (!until) await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!until) throw new Error('等待其他标签页续期超时，请重试');
    return await run(() => Date.now() < until);
  } finally {
    try { if (until) await leaseTransaction(db, holder, true); } finally { db.close(); }
  }
}

let refreshing: Promise<Session | undefined> | undefined;

/** One refresh per tab and one rotating grant per origin (Web Locks/IDB). */
export async function refreshSession(fetcher: Fetcher = fetch, now: number = Date.now()): Promise<Session | undefined> {
  if (refreshing) return refreshing;
  const generation = sessionGeneration;
  const before = epoch();
  const original = currentSession();
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  const alive = () => generation === sessionGeneration && before === epoch();
  const run = async (leaseValid: () => boolean = () => true) => {
    if (!alive() || !leaseValid()) return undefined;
    const current = currentSession();
    if (!current) return undefined;
    if (current !== original && !needsRefresh(current, now)) return current;
    if (!current.refreshToken) {
      if (now >= current.expiresAt) clearSession();
      return now >= current.expiresAt ? undefined : current;
    }
    const stillCurrent = () => alive() && leaseValid() && currentSession() === current;
    const replacement = () => {
      if (!alive()) return undefined;
      const latest = currentSession();
      if (!leaseValid() && latest === current) throw new Error('续期协调已超时，请重试');
      return latest;
    };
    const cfg = await loadTokenConfig(fetcher);
    if (!stillCurrent()) return replacement();
    let res: Response;
    try {
      res = await fetcher(cfg.tokenUrl, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(25_000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: refreshBody({ refreshToken: current.refreshToken, clientId: cfg.clientId }),
      });
    } catch {
      if (!stillCurrent()) return replacement();
      if (current.expiresAt > now) return current;
      throw new Error('网络错误，暂时无法续期，请重试');
    }
    const json: unknown = await res.json().catch(() => undefined);
    if (!stillCurrent()) return replacement();
    const parsed = res.ok ? parseTokenResponse(json, now) : undefined;
    if (!parsed) {
      const code = json && typeof json === 'object' ? (json as Record<string, unknown>).error : undefined;
      if (code === 'invalid_grant' || code === 'invalid_token') {
        clearSession();
        return undefined;
      }
      if (current.expiresAt > now) return current;
      throw new Error('暂时无法续期，请重试');
    }
    const next: Session = { ...parsed, refreshToken: parsed.refreshToken ?? current.refreshToken };
    storeSession(next);
    return next;
  };
  refreshing = (async () => {
    if (locks) return locks.request('sck.owner.refresh', () => run());
    if (typeof window === 'undefined' || !storage) return run();
    return withIndexedRefreshLease(run);
  })();
  try { return await refreshing; } finally { refreshing = undefined; }
}

export async function accessToken(fetcher: Fetcher = fetch, now: number = Date.now()): Promise<string | undefined> {
  const session = currentSession();
  if (!session) return undefined;
  if (!needsRefresh(session, now)) return session.accessToken;
  const next = await refreshSession(fetcher, now);
  return next && next.expiresAt > now ? next.accessToken : undefined;
}

export function signOutLocal(): void {
  clearSession();
  clearConfigCache();
  try { tabStorage?.removeItem(PKCE_KEY); } catch {}
}

/** Shared storage is read synchronously; the channel carries only signout hints,
 * never access/refresh credentials. Storage events also cover suspended tabs. */
export function openOwnerTabRelay(loggedOut: () => void): OwnerTabRelay {
  try {
    if (typeof window === 'undefined' || window.top !== window || !window.isSecureContext ||
        !['/', CALLBACK_PATH].includes(window.location.pathname)) return noOwnerRelay;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(OWNER_AUTH_CHANNEL) : undefined;
    const notice = () => {
      sessionGeneration++;
      memory = undefined;
      memoryRaw = null;
      memoryOnly = false;
      removeLegacy();
      try { tabStorage?.removeItem(PKCE_KEY); } catch {}
      loggedOut();
    };
    let seenEpoch = epoch();
    const sync = () => {
      const changed = seenEpoch !== epoch();
      seenEpoch = epoch();
      if (changed || !currentSession()) notice();
      else currentSession(); // caches always reread shared storage
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SESSION_KEY || event.key === EPOCH_KEY || event.key === null) sync();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'signout' && (!storage || memoryOnly)) notice();
      else if (event.data?.type === 'signout' && (seenEpoch !== epoch() || !currentSession())) sync();
    };
    window.addEventListener('storage', onStorage);
    channel?.addEventListener('message', onMessage);
    return {
      recover: async () => Boolean(currentSession()),
      signout: () => { signOutLocal(); seenEpoch = epoch(); channel?.postMessage({ type: 'signout' }); },
      cancel: () => {},
      close: () => { window.removeEventListener('storage', onStorage); channel?.removeEventListener('message', onMessage); channel?.close(); },
    };
  } catch { return noOwnerRelay; }
}

export const LOGIN_LABEL = "用 ma_hono 账号登录";
export const LOGIN_HINT = "看板、需求与运维操作都需要老板身份。请用 ma_hono 账号登录。";
