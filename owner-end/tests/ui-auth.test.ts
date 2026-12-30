import { beforeEach, describe, expect, test } from 'bun:test';
import {
  PKCE_KEY, SESSION_KEY, accessToken, beginLogin, buildAuthorizeUrl, challengeOf, clearConfigCache, clearSession, codeExchangeBody, completeLogin,
  currentSession, loadConfig, needsRefresh, newState, newVerifier, parseCallback, parseMeFromToken, parseTokenResponse, refreshBody, refreshSession, savePkce,
  safeReturnHash, signOutLocal, openOwnerTabRelay, setAuthStorage, stateMatches, storeSession, takePkce, type AuthConfig, type StorageLike,
} from '../src/ui/auth.ts';
import { onUnauthorized, outcomeOf, readMe } from '../src/ui/api.ts';

class MemoryStorage implements StorageLike {
  private readonly items = new Map<string, string>();
  getItem(key: string): string | null { return this.items.has(key) ? (this.items.get(key) ?? null) : null; }
  setItem(key: string, value: string): void { this.items.set(key, value); }
  removeItem(key: string): void { this.items.delete(key); }
  has(key: string): boolean { return this.items.has(key); }
}

const CONFIG: AuthConfig = {
  issuer: 'https://idp.example.test',
  clientId: 'company-console',
  authorizeUrl: 'https://idp.example.test/authorize',
  tokenUrl: 'https://idp.example.test/token',
  audience: 'sck-owner',
};

/** 按 URL 路由的假 fetch：/api/config 返回配置，令牌端点返回 tokens。 */
function fakeFetch(tokens: (body: URLSearchParams) => Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (url === '/api/config') return Response.json(CONFIG);
    if (url === CONFIG.tokenUrl) return tokens(new URLSearchParams(String(init?.body ?? '')));
    return new Response('not found', { status: 404 });
  };
  return { fetcher, calls };
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  setAuthStorage(storage);
  clearSession();
});

describe('PKCE 编码', () => {
  test('code_challenge 与 RFC 7636 附录 B 的示例一致', async () => {
    expect(await challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'))
      .toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  test('verifier 为 32 字节随机数的 base64url：43 个字符，不含 = + /', () => {
    const v = newVerifier();
    expect(v).toHaveLength(43);
    expect(v).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(newVerifier()).not.toBe(v);
  });

  test('state 每次不同，同样是 base64url', () => {
    const s = newState();
    expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(newState()).not.toBe(s);
  });
});

describe('授权地址与回调', () => {
  test('授权地址包含全部 PKCE 参数，scope 用 %20 编码', () => {
    const url = buildAuthorizeUrl(CONFIG, { redirectUri: 'https://owner.example.test/auth/callback', state: 'st', challenge: 'ch' });
    expect(url.startsWith('https://idp.example.test/authorize?')).toBe(true);
    expect(url).toContain('response_type=code');
    expect(url).toContain('client_id=company-console');
    expect(url).toContain('redirect_uri=https%3A%2F%2Fowner.example.test%2Fauth%2Fcallback');
    expect(url).toContain('scope=openid%20offline_access');
    expect(url).toContain('state=st');
    expect(url).toContain('code_challenge=ch');
    expect(url).toContain('code_challenge_method=S256');
    expect(url).not.toContain('scope=openid+');
  });

  test('已有查询串的授权地址用 & 追加', () => {
    const url = buildAuthorizeUrl({ ...CONFIG, authorizeUrl: 'https://idp.example.test/authorize?x=1' }, { redirectUri: 'r', state: 's', challenge: 'c' });
    expect(url).toContain('authorize?x=1&response_type=code');
  });

  test('解析回调的 code 与 state；error 参数单独返回', () => {
    expect(parseCallback('?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz', error: undefined, errorDescription: undefined });
    expect(parseCallback('?error=access_denied&error_description=no')).toMatchObject({ error: 'access_denied', errorDescription: 'no' });
    expect(parseCallback('')).toMatchObject({ code: undefined, state: undefined });
  });

  test('state 必须存在且严格相等', () => {
    expect(stateMatches('abc', 'abc')).toBe(true);
    expect(stateMatches('abc', 'abd')).toBe(false);
    expect(stateMatches('abc', undefined)).toBe(false);
    expect(stateMatches(undefined, undefined)).toBe(false);
    expect(stateMatches('', '')).toBe(false);
  });

  test('换令牌的 form 体只包含规定的五个字段', () => {
    const body = new URLSearchParams(codeExchangeBody({ code: 'c1', redirectUri: 'https://o/auth/callback', clientId: 'cc', verifier: 'v1' }));
    expect([...body.keys()].sort()).toEqual(['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('v1');
  });

  test('续期的 form 体包含 grant_type、refresh_token、client_id', () => {
    const body = new URLSearchParams(refreshBody({ refreshToken: 'r1', clientId: 'cc' }));
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('r1');
    expect(body.get('client_id')).toBe('cc');
  });
});

describe('令牌与续期', () => {
  test('解析令牌响应：expires_in 换算成毫秒时间戳，refresh_token 可选', () => {
    expect(parseTokenResponse({ access_token: 'a', refresh_token: 'r', expires_in: 300 }, 1000))
      .toEqual({ accessToken: 'a', refreshToken: 'r', expiresAt: 301_000 });
    expect(parseTokenResponse({ access_token: 'a', expires_in: 60 }, 0)).toEqual({ accessToken: 'a', refreshToken: undefined, expiresAt: 60_000 });
  });

  test('缺 access_token 或 expires_in 视为失败', () => {
    expect(parseTokenResponse({ expires_in: 60 }, 0)).toBeUndefined();
    expect(parseTokenResponse({ access_token: 'a' }, 0)).toBeUndefined();
    expect(parseTokenResponse({ access_token: 'a', expires_in: 0 }, 0)).toBeUndefined();
    expect(parseTokenResponse(undefined, 0)).toBeUndefined();
  });

  test('距离过期不足 60 秒才续期', () => {
    const now = 1_000_000;
    expect(needsRefresh({ accessToken: 'a', expiresAt: now + 61_000 }, now)).toBe(false);
    expect(needsRefresh({ accessToken: 'a', expiresAt: now + 59_000 }, now)).toBe(true);
  });

  test('会话同步到 localStorage 键 sck.owner.session，清空时移除', () => {
    storeSession({ accessToken: 'a', refreshToken: 'r', expiresAt: 5 });
    expect(JSON.parse(storage.getItem(SESSION_KEY) ?? 'null')).toEqual({ accessToken: 'a', refreshToken: 'r', expiresAt: 5 });
    clearSession();
    expect(storage.has(SESSION_KEY)).toBe(false);
    expect(currentSession()).toBeUndefined();
  });

  test('损坏的会话存储会被清掉', () => {
    storage.setItem(SESSION_KEY, '{不是 json');
    expect(currentSession()).toBeUndefined();
    expect(storage.has(SESSION_KEY)).toBe(false);
  });

  test('续期成功：替换令牌，没有返回新 refresh_token 时沿用旧的', async () => {
    storeSession({ accessToken: 'old', refreshToken: 'r-old', expiresAt: 10_000 });
    const { fetcher, calls } = fakeFetch(body => {
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('r-old');
      return Response.json({ access_token: 'new', expires_in: 300 });
    });
    const next = await refreshSession(fetcher, 0);
    expect(next).toEqual({ accessToken: 'new', refreshToken: 'r-old', expiresAt: 300_000 });
    expect(currentSession()?.accessToken).toBe('new');
    expect(calls.some(c => c.url === CONFIG.tokenUrl)).toBe(true);
  });

  test('续期失败：清空会话并返回 undefined', async () => {
    storeSession({ accessToken: 'old', refreshToken: 'r-old', expiresAt: 10_000 });
    const { fetcher } = fakeFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    expect(await refreshSession(fetcher, 0)).toBeUndefined();
    expect(currentSession()).toBeUndefined();
    expect(storage.has(SESSION_KEY)).toBe(false);
  });

  test('临近过期且有 refresh_token 时，accessToken 先续期再返回', async () => {
    storeSession({ accessToken: 'old', refreshToken: 'r', expiresAt: 30_000 });
    const { fetcher } = fakeFetch(() => Response.json({ access_token: 'fresh', expires_in: 600 }));
    expect(await accessToken(fetcher, 0)).toBe('fresh');
  });

  test('没有 refresh_token 且已过期：accessToken 返回 undefined 并清空', async () => {
    storeSession({ accessToken: 'old', expiresAt: 1_000 });
    const { fetcher } = fakeFetch(() => new Response('x', { status: 500 }));
    expect(await accessToken(fetcher, 2_000)).toBeUndefined();
    expect(currentSession()).toBeUndefined();
  });
});

describe('登录与回调', () => {
  test('beginLogin 保存 {state, verifier} 到 sck.owner.pkce，并返回带 S256 挑战的授权地址', async () => {
    const { fetcher } = fakeFetch(() => new Response('x', { status: 500 }));
    const url = await beginLogin('https://owner.example.test', fetcher);
    const pending = JSON.parse(storage.getItem(PKCE_KEY) ?? 'null') as { state: string; verifier: string };
    expect(pending.state.length).toBeGreaterThan(10);
    expect(pending.verifier).toHaveLength(43);
    expect(url).toContain(`state=${pending.state}`);
    expect(url).toContain(`code_challenge=${await challengeOf(pending.verifier)}`);
    expect(url).toContain('redirect_uri=https%3A%2F%2Fowner.example.test%2Fauth%2Fcallback');
  });

  test('state 不一致：报错，不请求令牌端点，并删除 PKCE 项', async () => {
    savePkce({ state: 'expected', verifier: 'v' });
    const { fetcher, calls } = fakeFetch(() => Response.json({ access_token: 'x', expires_in: 60 }));
    const result = await completeLogin('?code=c&state=other', 'https://owner.example.test', fetcher, 0);
    expect(result.ok).toBe(false);
    expect(calls.some(c => c.url === CONFIG.tokenUrl)).toBe(false);
    expect(storage.has(PKCE_KEY)).toBe(false);
    expect(currentSession()).toBeUndefined();
  });

  test('没有 PKCE 项（例如刷新了回调页）：报错并要求重新登录', async () => {
    const { fetcher } = fakeFetch(() => Response.json({ access_token: 'x', expires_in: 60 }));
    const result = await completeLogin('?code=c&state=s', 'https://owner.example.test', fetcher, 0);
    expect(result).toEqual({ ok: false, message: '登录状态已失效，请重新登录' });
  });

  test('state 一致：换令牌，保存会话，清掉 PKCE 项，表单带 code_verifier', async () => {
    savePkce({ state: 'st1', verifier: 'ver1' });
    const { fetcher } = fakeFetch(body => {
      expect(body.get('code')).toBe('code-1');
      expect(body.get('code_verifier')).toBe('ver1');
      expect(body.get('redirect_uri')).toBe('https://owner.example.test/auth/callback');
      return Response.json({ access_token: 'tok', refresh_token: 'ref', expires_in: 300 });
    });
    const result = await completeLogin('?code=code-1&state=st1', 'https://owner.example.test', fetcher, 0);
    expect(result).toEqual({ ok: true });
    expect(currentSession()).toEqual({ accessToken: 'tok', refreshToken: 'ref', expiresAt: 300_000 });
    expect(storage.has(PKCE_KEY)).toBe(false);
  });

  test('takePkce 读出后即删除', () => {
    savePkce({ state: 's', verifier: 'v' });
    expect(takePkce()).toEqual({ state: 's', verifier: 'v' });
    expect(takePkce()).toBeUndefined();
  });
});

describe('401 处理', () => {
  test('接口返回 401：清空令牌并通知壳层回到登录页', async () => {
    storeSession({ accessToken: 'a', expiresAt: Date.now() + 600_000 });
    let notified = 0;
    onUnauthorized(() => { notified += 1; });
    const out = await outcomeOf(new Response(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: '未登录' } }), { status: 401 }));
    expect(out.kind).toBe('error');
    expect(notified).toBe(1);
    expect(currentSession()).toBeUndefined();
    expect(storage.has(SESSION_KEY)).toBe(false);
  });

  test('403 非老板不清空令牌（只显示原因）', async () => {
    storeSession({ accessToken: 'a', expiresAt: Date.now() + 600_000 });
    const out = await outcomeOf(new Response(JSON.stringify({ ok: false, error: { code: 'forbidden', message: '不是老板' } }), { status: 403 }));
    expect(out).toMatchObject({ kind: 'error', code: 'forbidden' });
    expect(currentSession()?.accessToken).toBe('a');
  });

  test('202 pending：网关把任务号放在 error.message 里', async () => {
    const out = await outcomeOf(new Response(JSON.stringify({ ok: false, error: { code: 'pending', message: 'job-42' } }), { status: 202 }));
    expect(out).toEqual({ kind: 'pending', jobId: 'job-42', message: '已排队，执行端处理中' });
  });
});

function jwtWith(payload: Record<string, unknown>): string {
  const encode = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

describe('本地 JWT 解码与 0 HTTP readMe', () => {
  test('parseMeFromToken 识别老板、拒绝非老板与过期令牌', () => {
    const now = 1_700_000_000_000;
    const exp = Math.floor(now / 1000) + 600;
    expect(parseMeFromToken(jwtWith({ sub: 'owner-1', ac: 'owner', rl: ['Owner'], exp }), now))
      .toEqual({ ok: true, me: { sub: 'owner-1', roles: ['Owner'], exp } });
    expect(parseMeFromToken(jwtWith({ sub: 'agent-1', ac: 'agent', rl: [], exp }), now))
      .toEqual({ ok: false, code: 'forbidden' });
    expect(parseMeFromToken(jwtWith({ sub: 'owner-1', ac: 'owner', rl: ['Owner'], exp: Math.floor(now / 1000) - 1 }), now))
      .toEqual({ ok: false, code: 'unauthorized' });
    expect(parseMeFromToken('not-a-jwt', now)).toEqual({ ok: false, code: 'unauthorized' });
  });

  test('readMe 不发 HTTP 请求直接返回本地身份；无会话返回 undefined；非老板抛错', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => { fetchCalls++; throw new Error('should not fetch'); }) as unknown as typeof fetch;
    try {
      expect(await readMe()).toBeUndefined();
      const exp = Math.floor(Date.now() / 1000) + 3600;
      storeSession({ accessToken: jwtWith({ sub: 'boss', ac: 'owner', rl: ['Owner'], exp }), expiresAt: exp * 1000 });
      expect(await readMe()).toEqual({ me: { sub: 'boss', roles: ['Owner'], exp } });
      storeSession({ accessToken: jwtWith({ sub: 'worker', ac: 'agent', rl: [], exp }), expiresAt: exp * 1000 });
      await expect(readMe()).rejects.toThrow('当前账号不是老板');
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      clearConfigCache();
      clearSession();
    }
  });
});


describe('登录后仅回到本标签的白名单深链', () => {
  const target = '#daily-reports/' + 'a'.repeat(64);
  test('兼容所有已知首页、详情、快照版本和合规筛选；不接受任意 URL 或 query', () => {
    for (const raw of ['#today','#projects','#projects/sck_company','#overview','#coordination','#coordination-tasks',
      '#coordination-tasks/t-1','#daily-reports',target,'#requirements','#requirements/r-1','#tasks','#tasks/t-2',
      '#messages','#notes','#staff','#ops',target+'?version=6&project=sck_company','#coordination-tasks/t-1?state=done',
      '#daily-reports?keyword=%E6%97%A5%E6%8A%A5','#overview?project=pr_1','#requirements?p=pr_1&view=feedback', '#tasks?s=waiting'])
      expect(safeReturnHash(raw)).toBe(raw);
    for (const raw of [null,{},'#today/z','#unknown','#projects//id','//elsewhere.example','#/today',
      '#daily-reports/../notes','#daily-reports/http:thing','https://example.test/#ops','javascript:test',
      '#tasks/t%2Fid','#tasks/id#ops','#daily-reports/id\n','#daily-reports/id\u0000',target+'?version=1%0A',
      target+'?next=x',target+'?version=0',target+'?version=1&version=2','#daily-reports?keyword=%252F',
      '#overview?project=abc%2Fdef','#tasks/'+'a'.repeat(250)])
      expect(safeReturnHash(raw)).toBeUndefined();
  });
  test('完整点击→授权回调后成功；合法目标只在 PKCE 记录，OAuth URL 不携带目标', async () => {
    const { fetcher } = fakeFetch(() => Response.json({ access_token: 'fixture', expires_in: 300 }));
    const auth = new URL(await beginLogin('https://owner.example.test', fetcher, target));
    expect(auth.href.includes('daily-reports')).toBe(false);
    expect(JSON.parse(storage.getItem(PKCE_KEY)!).returnHash).toBe(target);
    const result = await completeLogin('?code=code&state='+auth.searchParams.get('state'),auth.origin,fetcher);
    expect(result).toEqual({ok:true,returnHash:target});
    expect(storage.has(PKCE_KEY)).toBe(false);
  });
  test('换票拒绝、配置失败、无授权码、state 不匹配、远端取消均保留原目标且只消费一次', async () => {
    const { fetcher } = fakeFetch(() => new Response('', {status:400}));
    for (const query of ['?code=c&state=s','?state=s','?code=c&state=no','?error=access_denied']) {
      savePkce({state:'s', verifier:'v', returnHash:target});
      expect(await completeLogin(query,'https://owner.example.test',fetcher)).toMatchObject({ok:false,returnHash:target});
      expect(storage.has(PKCE_KEY)).toBe(false);
    }
    clearConfigCache();
    savePkce({state:'s',verifier:'v',returnHash:target});
    expect(await completeLogin('?code=c&state=s','https://owner.example.test',async()=>{throw Error('offline');}))
      .toMatchObject({ok:false,returnHash:target});
  });
  test('存取双重校验：非法目标不持久化，损坏存储或回调 query 也不得引入外部目标', async()=>{
    const {fetcher}=fakeFetch(()=>Response.json({access_token:'fixture',expires_in:300}));
    await beginLogin('https://owner.example.test',fetcher,'#//outside');
    expect(JSON.parse(storage.getItem(PKCE_KEY)!)).not.toHaveProperty('returnHash');
    savePkce({state:'s',verifier:'v'});
    storage.setItem(PKCE_KEY, JSON.stringify({...JSON.parse(storage.getItem(PKCE_KEY)!),returnHash:'//outside.example'}));
    expect(await completeLogin('?code=c&state=s&returnHash=%23staff','https://owner.example.test',fetcher)).toEqual({ok:true});
  });
  test('401 重新登录后准确回到此前协调任务',async()=>{
    const hash='#coordination-tasks/task-17';
    storeSession({accessToken:'fixture-old',expiresAt:Date.now()+100000});
    await outcomeOf(Response.json({error:{code:'unauthorized'}},{status:401}));
    expect(currentSession()).toBeUndefined();
    const {fetcher}=fakeFetch(()=>Response.json({access_token:'fixture-new',expires_in:300}));
    const url=new URL(await beginLogin('https://owner.example.test',fetcher,hash));
    expect(await completeLogin('?code=c&state='+url.searchParams.get('state'),'https://owner.example.test',fetcher))
      .toEqual({ok:true,returnHash:hash});
  });
  test('本地或跨标签登出后，延迟换票与刷新不能复活旧会话',async()=>{
    for(const mode of ['exchange','refresh'] as const){
      let proceed!:()=>void, started!:()=>void;
      const pending=new Promise<void>(r=>proceed=r), fetching=new Promise<void>(r=>started=r);
      const fetcher=async(url:string)=>{
        if(url==='/api/config')return Response.json(CONFIG);
        started();await pending;return Response.json({access_token:'late',expires_in:300});
      };
      savePkce({verifier:'v',state:'s',returnHash:target});
      storeSession({accessToken:'old',refreshToken:'r-old',expiresAt:Date.now()+1000});
      const result=mode==='exchange'?completeLogin('?state=s&code=c','https://owner.example.test',fetcher):refreshSession(fetcher);
      await fetching;signOutLocal();proceed();await result;
      expect(currentSession()).toBeUndefined();expect(storage.has(SESSION_KEY)).toBe(false);
    }
  });
  test('无浏览器环境透明降级，不横向寻找会话',async()=>{
    const relay=openOwnerTabRelay(()=>{throw Error('must not fire');});
    expect(await relay.recover()).toBe(false);relay.signout();relay.close();
  });
});

describe('共享持久会话', () => {
  test('旧版合法会话只迁移一次，PKCE 仍为本标签独有；全局登出不能复活旧会话', () => {
    const shared = new MemoryStorage(), tab = new MemoryStorage();
    const exp = Math.floor(Date.now()/1000) + 3600;
    const old = { accessToken: jwtWith({sub:'boss', ac:'owner', rl:['Owner'], exp}), refreshToken:'fixture', expiresAt:exp*1000 };
    tab.setItem(SESSION_KEY, JSON.stringify(old));
    setAuthStorage(shared, tab);
    expect(currentSession()).toEqual(old);
    expect(tab.getItem(SESSION_KEY)).toBeNull();
    expect(JSON.parse(shared.getItem(SESSION_KEY)!)).toEqual(old);
    savePkce({state:'s',verifier:'v'});
    expect(shared.getItem(PKCE_KEY)).toBeNull();
    expect(tab.getItem(PKCE_KEY)).not.toBeNull();
    signOutLocal();
    tab.setItem(SESSION_KEY, JSON.stringify(old));
    expect(currentSession()).toBeUndefined();
    expect(tab.getItem(SESSION_KEY)).toBeNull();
  });
  test('过期但刷新暂时失败不清掉共享会话，随后成功可恢复', async () => {
    const stale = {accessToken:'old', refreshToken:'rotate', expiresAt:1000};
    storeSession(stale);
    const {fetcher} = fakeFetch(() => Response.json({error:'temporarily_unavailable'}, {status:503}));
    await expect(refreshSession(fetcher,2000)).rejects.toThrow('暂时无法续期');
    expect(currentSession()).toEqual(stale);
    const ready = fakeFetch(() => Response.json({access_token:'new',refresh_token:'rotated',expires_in:3600}));
    expect(await refreshSession(ready.fetcher,2000)).toMatchObject({accessToken:'new',refreshToken:'rotated'});
  });
  test('远端持久化刷新与登出立即可见；迟到 401 不删除新会话', async () => {
    storeSession({accessToken:'old',refreshToken:'r',expiresAt:100});
    storage.setItem(SESSION_KEY,JSON.stringify({accessToken:'new',refreshToken:'r2',expiresAt:10000}));
    expect(currentSession()?.accessToken).toBe('new');
    await outcomeOf(Response.json({error:{code:'unauthorized'}},{status:401}), 'old');
    expect(currentSession()?.accessToken).toBe('new');
    storage.removeItem(SESSION_KEY);
    expect(currentSession()).toBeUndefined();
  });
  test('过期 PKCE 只消费一次，不发换票请求', async () => {
    savePkce({state:'s',verifier:'v'});
    storage.setItem(PKCE_KEY, JSON.stringify({...JSON.parse(storage.getItem(PKCE_KEY)!),createdAt:Date.now()-600001}));
    const {fetcher,calls}=fakeFetch(()=>Response.json({access_token:'fixture',expires_in:300}));
    expect((await completeLogin('?code=c&state=s','https://owner.example.test',fetcher)).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

test('Web Locks 获取后重读共享旋转结果；锁前过期 token 不重复兑换', async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
  let received = '';
  Object.defineProperty(navigator, 'locks', { configurable:true, value:{
    request:async(name:string, run:()=>Promise<unknown>) => {
      received=name;
      storage.setItem(SESSION_KEY, JSON.stringify({accessToken:'fresh-other-tab',refreshToken:'r2',expiresAt:10_000_000}));
      return run();
    }
  }});
  try {
    storeSession({accessToken:'expired',refreshToken:'r1',expiresAt:1});
    const {fetcher,calls}=fakeFetch(()=>Response.json({error:'invalid_grant'},{status:400}));
    expect((await refreshSession(fetcher,1000))?.accessToken).toBe('fresh-other-tab');
    expect(received).toBe('sck.owner.refresh');
    expect(calls).toHaveLength(0);
  } finally {
    if(previous) Object.defineProperty(navigator,'locks',previous);
    else Reflect.deleteProperty(navigator,'locks');
  }
});

test('token endpoint 裸 401 与不一致 endpoints 不误登出/外传凭据', async () => {
  const stale = {accessToken:'stale',refreshToken:'fixture-r',expiresAt:1};
  storeSession(stale);
  const {fetcher}=fakeFetch(()=>new Response('not configured',{status:401}));
  await expect(refreshSession(fetcher,2000)).rejects.toThrow('暂时无法续期');
  expect(currentSession()).toEqual(stale);
  const calls:string[] = [];
  const wrong=async(url:string) => { calls.push(url);return Response.json({...CONFIG,tokenUrl:'https://unapproved.example.test/token'}); };
  await expect(refreshSession(wrong,2000)).rejects.toThrow('登录配置地址不合法');
  expect(calls).toEqual(['/api/config']);
  expect(currentSession()).toEqual(stale);
});

test('正式静态 CSP header/meta 同一策略：同源 JS，合法公司身份/数据库连接、受控 R2 报告图片', async () => {
  const header = (await Bun.file(new URL('../public/_headers',import.meta.url)).text()).match(/^  Content-Security-Policy: (.*)$/m)?.[1];
  const meta = (await Bun.file(new URL('../public/index.html',import.meta.url)).text()).match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  expect(header).toBe(meta + "; frame-ancestors 'none'");
  const directives = new Map(meta?.split('; ').map(d => {const [k,...v]=d.split(' ');return [k,v];}));
  expect(directives.get('script-src')).toEqual(["'self'"]);
  expect(directives.get('connect-src')).toEqual(["'self'",'https://o.maplayer.top','https://data.maplayer.top','wss://data.maplayer.top']);
  expect(directives.get('img-src')).toEqual(["'self'",'https://*.r2.cloudflarestorage.com/sck/reports/v1/']);
  expect(directives.get('object-src')).toEqual(["'none'"]);
  expect(directives.get('base-uri')).toEqual(["'none'"]);
});

describe('旧版本已过期会话迁移', () => {
  function expiredOwner(refreshToken?:string) {
    const exp = Math.floor(Date.now()/1000)-120;
    return {accessToken:jwtWith({sub:'boss',ac:'owner',rl:['Owner'],exp}),refreshToken,expiresAt:exp*1000};
  }
  test('过期 owner access + refresh 迁移后只能经 IdP 续期，不返回过期 access', async () => {
    const shared = new MemoryStorage(), tab = new MemoryStorage();
    const old = expiredOwner('old-grant');
    tab.setItem(SESSION_KEY,JSON.stringify(old));setAuthStorage(shared, tab);
    expect(currentSession()).toEqual(old);
    expect(tab.has(SESSION_KEY)).toBe(false);
    expect(parseMeFromToken(old.accessToken).ok).toBe(false);
    const {fetcher,calls}=fakeFetch(form=>{
      expect(form.get('refresh_token')).toBe('old-grant');
      return Response.json({access_token:'fresh',refresh_token:'new-grant',expires_in:600});
    });
    expect(await accessToken(fetcher)).toBe('fresh');
    expect(calls.filter(c=>c.url===CONFIG.tokenUrl)).toHaveLength(1);
    expect(JSON.parse(shared.getItem(SESSION_KEY)!)).toMatchObject({accessToken:'fresh',refreshToken:'new-grant'});
  });
  test('过期无 refresh 或非 owner 记录不迁移并删除旧值', () => {
    for (const old of [expiredOwner(),expiredOwner(' '),{
      ...expiredOwner('grant'),accessToken:jwtWith({sub:'worker',ac:'agent',rl:[],exp:100})
    }]){
      const shared = new MemoryStorage(), tab = new MemoryStorage();
      tab.setItem(SESSION_KEY,JSON.stringify(old));setAuthStorage(shared,tab);
      expect(currentSession()).toBeUndefined();
      expect(tab.has(SESSION_KEY)).toBe(false);
      expect(shared.has(SESSION_KEY)).toBe(false);
    }
  });
  test('logout epoch 禁止过期带 refresh 的遗留会话复活', () => {
    const shared=new MemoryStorage(), tab=new MemoryStorage();setAuthStorage(shared,tab);
    signOutLocal();
    tab.setItem(SESSION_KEY,JSON.stringify(expiredOwner('old-grant')));
    expect(currentSession()).toBeUndefined();
    expect(tab.has(SESSION_KEY)).toBe(false);
    expect(shared.has(SESSION_KEY)).toBe(false);
  });
});
