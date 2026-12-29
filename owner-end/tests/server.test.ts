import { expect, test } from 'bun:test';
import type { Surreal } from 'surrealdb';
import { createOwnerServer, readServerEnvironment } from '../src/server.ts';
import { createEdgeHandler } from '../src/edge.ts';
import { handleFeedbackRequest } from '../src/feedback.ts';
import { DAILY_CRON, MINUTE_CRON } from '../src/cron.ts';
import { readConfig } from '../src/env.ts';
import { runServerCron, shouldRelayDocsAudit } from '../src/server-cron.ts';

const proxyKey = 'local-fixture-proxy-key-32-characters-only';
const publicOrigin = 'https://company.maplayer.top';
const source = {
  IDP_ISSUER: 'https://idp.example.test/company', IDP_JWKS_URL: 'https://idp.example.test/jwks',
  CONSOLE_CLIENT_ID: 'fixture-console', COMPANY_DB_URL: 'wss://db.example.test/rpc',
  COMPANY_NS: 'fixture', COMPANY_DB: 'fixture',
  OWNER_RELEASE_VERSION: '0.0.0-fixture', OWNER_RELEASE_SHA: 'a'.repeat(40),
};
const env = () => readServerEnvironment(source);
const headers = { 'x-company-proxy-key': proxyKey };
const timeout = async <T>(promise: Promise<T>, milliseconds = 2000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('fixture timeout')), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
};

test('云端环境仅从显式白名单构建，必要配置和代理配置在监听前校验', async () => {
  expect(() => readServerEnvironment({ ...source, COMPANY_DB_URL: '' })).toThrow('COMPANY_DB_URL');
  for (const root of [{ DEV_DB_ROOT_USER: 'root' }, { DEV_DB_ROOT_PASS: 'fixture-only' },
    { DEV_DB_ROOT_USER: 'root', DEV_DB_ROOT_PASS: 'fixture-only' }])
    expect(() => readServerEnvironment({ ...source, COMPANY_DB_URL: 'ws://127.0.0.1/rpc', ...root })).toThrow('DEV_DB_ROOT');
  const configured = readServerEnvironment({ ...source, UNRELATED_SECRET: 'fixture-secret', OWNER_PROXY_KEY: proxyKey });
  expect('UNRELATED_SECRET' in configured).toBe(false);
  expect('OWNER_PROXY_KEY' in configured).toBe(false);
  expect((await configured.ASSETS.fetch(new Request(publicOrigin))).status).toBe(404);
  for (const invalid of ['', 'short'])
    expect(() => createOwnerServer({ env: configured, publicOrigin, proxyKey: invalid, port: 0 })).toThrow('OWNER_PROXY_KEY');
  for (const invalid of ['http://company.maplayer.top', publicOrigin + '/path', 'https://name:pass@company.maplayer.top'])
    expect(() => createOwnerServer({ env: configured, publicOrigin: invalid, proxyKey, port: 0 })).toThrow('OWNER_PUBLIC_ORIGIN');
});

test('真实 HTTP：健康检查只有发布状态，非法路径及错误代理密钥不会调用业务', async () => {
  let calls = 0;
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0,
    fetch: () => { calls++; return new Response('unexpected'); } });
  try {
    expect(backend.server.hostname).toBe('127.0.0.1');
    const health = await fetch(new URL('/healthz', backend.server.url));
    expect(await health.json()).toEqual({ ok: true, ready: true, version: source.OWNER_RELEASE_VERSION, sha: source.OWNER_RELEASE_SHA });
    for (const path of ['/', '/api-other', '/cron'])
      expect((await fetch(new URL(path, backend.server.url))).status).toBe(404);
    for (const key of [undefined, '', proxyKey.slice(1), proxyKey.slice(0, -1) + 'x']) {
      const response = await fetch(new URL('/api/check', backend.server.url), {
        method: 'POST', body: 'fixture body must not reach business',
        headers: key === undefined ? {} : { 'x-company-proxy-key': key },
      });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(proxyKey);
      expect(response.headers.get('x-company-proxy-key')).toBeNull();
    }
    expect(calls).toBe(0);
  } finally { await backend.stop(); }
});

test('真实 HTTP：OAuth metadata 标准路径需代理密钥并原样交给业务；其它非 API 路径仍 404', async () => {
  const seen: string[] = [];
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0,
    fetch: async request => { seen.push(request.url); return Response.json({ ok: true }); } });
  try {
    const path = '/.well-known/oauth-protected-resource/api/mcp/self-upgrade';
    expect((await fetch(new URL(path, backend.server.url))).status).toBe(403);
    const response = await fetch(new URL(path, backend.server.url), { headers });
    expect(response.status).toBe(200);
    expect(seen.at(-1)).toBe(publicOrigin + path);
    expect((await fetch(new URL('/.well-known/other', backend.server.url), { headers })).status).toBe(404);
  } finally { await backend.stop(); }
});

test('真实 HTTP：边缘至 Bun 后端 discovery，三规范 metadata 同内容且未命中不回 SPA', async () => {
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0 });
  const edge = createEdgeHandler(req => fetch(new URL(new URL(req.url).pathname, backend.server.url), {
    method: req.method, headers: req.headers,
  }));
  const edgeEnv = { ASSETS: { fetch: async () => new Response('<html>SPA</html>') },
    OWNER_BACKEND_ORIGIN: 'https://fixture-backend.test', OWNER_PROXY_KEY: proxyKey };
  const get = (path: string) => edge(new Request(publicOrigin + path, { headers: { accept: 'text/html' } }), edgeEnv);
  try {
    const canonical = await edge(new Request(publicOrigin + '/api/mcp', { method: 'POST' }), edgeEnv);
    expect(canonical.status).toBe(401);
    expect(canonical.headers.get('www-authenticate')).toContain(`resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/api/mcp"`);
    const paths = ['/.well-known/oauth-protected-resource/api/mcp', '/api/mcp/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource'];
    const bodies = await Promise.all(paths.map(async path => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      return response.json();
    }));
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0]).toEqual(bodies[2]);
    expect(bodies[0]).toEqual({ resource: publicOrigin + '/api/mcp', authorization_servers: [source.IDP_ISSUER],
      scopes_supported: ['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops'], bearer_methods_supported: ['header'] });
    for (const [alias, scope] of [['self-upgrade', 'company.self_upgrade'], ['product-dev', 'product.iterate'], ['product-ops', 'product.ops']]) {
      const path = '/api/mcp/' + alias;
      const challenge = await edge(new Request(publicOrigin + path, { method: 'POST' }), edgeEnv);
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get('www-authenticate')).toContain(`resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource${path}"`);
      const standard = await get('/.well-known/oauth-protected-resource' + path);
      const nested = await get(path + '/.well-known/oauth-protected-resource');
      expect(standard.status).toBe(200);
      expect(nested.status).toBe(200);
      const expected = { resource: publicOrigin + path, issuer: source.IDP_ISSUER, authorization_servers: [source.IDP_ISSUER], scopes_supported: [scope], bearer_methods_supported: ['header'] };
      expect(await standard.json()).toEqual(expected);
      expect(await nested.json()).toEqual(expected);
    }
    for (const path of ['/.well-known', '/.well-known/', '/.well-known/oauth-authorization-server', '/.well-known/unknown', '/.well-known/oauth-protected-resource/api/mcp/unknown']) {
      for (const response of [await get(path), await fetch(new URL(path, backend.server.url), { headers: { ...headers, accept: 'text/html' } })]) {
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toContain('application/json');
        expect(await response.json()).toEqual({ error: 'Not Found' });
      }
    }
    expect(await (await get('/projects/detail')).text()).toBe('<html>SPA</html>');
  } finally { await backend.stop(); }
});

test('真实 HTTP：固定公网 URL，保留登录与 Origin，内部密钥和伪造转发头不进入业务', async () => {
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0,
    fetch: async request => {
      const received: Record<string, string> = {};
      request.headers.forEach((value, name) => { received[name] = value; });
      return Response.json({ url: request.url, headers: received, body: await request.text() });
    } });
  try {
    const response = await fetch(new URL('/api/check?next=%2Fproject&x=1', backend.server.url), {
      method: 'POST', body: 'request stays intact', headers: {
        ...headers, authorization: 'Bearer local-fixture', origin: publicOrigin, host: 'spoofed.example.test',
        forwarded: 'for=203.0.113.9;host=spoofed.example.test;proto=http',
        'x-forwarded-host': 'spoofed.example.test', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'http',
        'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '203.0.113.9', 'true-client-ip': '203.0.113.9',
        'x-company-client-ip': '198.51.100.7',
      },
    });
    const value = await response.json();
    expect(value.url).toBe(publicOrigin + '/api/check?next=%2Fproject&x=1');
    expect(value.body).toBe('request stays intact');
    expect(value.headers.authorization).toBe('Bearer local-fixture');
    expect(value.headers.origin).toBe(publicOrigin);
    expect(value.headers['cf-connecting-ip']).toBe('198.51.100.7');
    for (const name of ['host', 'forwarded', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto',
      'x-real-ip', 'true-client-ip', 'x-company-proxy-key', 'x-company-client-ip']) expect(value.headers[name]).toBeUndefined();
    expect(JSON.stringify(value)).not.toContain(proxyKey);
    const unknown = await fetch(new URL('/api/check', backend.server.url), { headers: {
      ...headers, 'x-company-client-ip': 'unknown', 'cf-connecting-ip': '203.0.113.9',
    } });
    expect((await unknown.json()).headers['cf-connecting-ip']).toBeUndefined();
  } finally { await backend.stop(); }
});

test('真实 HTTP 反馈转发：异步查策略后仍可完整读取转发请求体并校验空/超长正文', async () => {
  const feedbackOrigin = 'https://www.maplayer.top';
  const stored = new Map<string, string>();
  const fakeDb = {
    query(sql: string, vars: Record<string, unknown> = {}) {
      const result = (async () => {
        if (sql.includes('SELECT policy FROM')) {
          await Bun.sleep(10);
          return [[{ policy: JSON.stringify({ enabled: true, feedbackOrigins: [feedbackOrigin], autoRelease: true, releaseInstructions: '', verifyInstructions: '', rollbackInstructions: '' }) }]];
        }
        if (sql.includes('SELECT body FROM')) {
          const body = stored.get(String(vars.id));
          return [body ? [{ body }] : []];
        }
        if (sql.includes('BEGIN TRANSACTION')) {
          stored.set(String(vars.id), String(vars.body));
          return [[]];
        }
        return [[]];
      })();
      return Object.assign(result, { retry: () => result });
    },
  } as unknown as Surreal;
  const backend = createOwnerServer({
    env: env(), publicOrigin, proxyKey, port: 0,
    fetch: request => handleFeedbackRequest(request, fakeDb, 'surreal_ck'),
  });
  try {
    const ok = await fetch(new URL('/api/feedback/surreal_ck', backend.server.url), {
      method: 'POST',
      headers: { ...headers, origin: feedbackOrigin, 'content-type': 'application/json', 'x-company-client-ip': '198.51.100.7' },
      body: JSON.stringify({ requestKey: 'server-test-key-001', text: '延迟读取转发请求体回归测试', page: `${feedbackOrigin}/`, version: '1.0.0', contact: '' }),
    });
    expect(ok.status).toBe(202);
    const payload = await ok.json() as { ok: boolean; result: { id: string } };
    expect(payload.ok).toBe(true);
    expect(payload.result.id).toMatch(/^[0-9a-f]{64}$/);

    const empty = await fetch(new URL('/api/feedback/surreal_ck', backend.server.url), {
      method: 'POST',
      headers: { ...headers, origin: feedbackOrigin, 'content-type': 'application/json' },
    });
    expect(empty.status).toBe(400);

    const oversized = await fetch(new URL('/api/feedback/surreal_ck', backend.server.url), {
      method: 'POST',
      headers: { ...headers, origin: feedbackOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ requestKey: 'server-test-key-002', text: 'x'.repeat(33_000) }),
    });
    expect(oversized.status).toBe(400);
  } finally { await backend.stop(); }
});

test('真实 Hono 业务仍校验登录及同源；代理密钥不能替代老板身份', async () => {
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0 });
  try {
    for (const path of ['/api/me', '/api/dashboard', '/api/events']) {
      const response = await fetch(new URL(path, backend.server.url), { headers });
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe('unauthorized');
    }
    const forged = await fetch(new URL('/api/cmd', backend.server.url), {
      method: 'POST', body: '{}', headers: { ...headers, origin: 'https://spoofed.example.test', 'x-forwarded-host': 'spoofed.example.test' },
    });
    expect(forged.status).toBe(403);
    const sameOrigin = await fetch(new URL('/api/cmd', backend.server.url), { method: 'POST', body: '{}', headers: { ...headers, origin: publicOrigin } });
    expect(sameOrigin.status).toBe(401);
    expect((await fetch(new URL('/api/cron', backend.server.url), { headers })).status).toBe(404);
  } finally { await backend.stop(); }
});

test('异常响应不泄露业务异常或代理密钥', async () => {
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0,
    fetch: () => { throw Error(proxyKey); } });
  try {
    const response = await fetch(new URL('/api/check', backend.server.url), { headers });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal Server Error' });
  } finally { await backend.stop(); }
});

test('真实 HTTP SSE：先收到首块，静默超过 Bun 默认 10 秒仍存活；客户端断开取消源并传递 abort', async () => {
  let resolveCanceled!: () => void, resolveAborted!: () => void;
  const canceled = new Promise<void>(resolve => { resolveCanceled = resolve; });
  const aborted = new Promise<void>(resolve => { resolveAborted = resolve; });
  const encoder = new TextEncoder();
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0, idleTimeout: 1,
    fetch(request) {
      request.signal.addEventListener('abort', resolveAborted, { once: true });
      let later: ReturnType<typeof setTimeout>;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: ready\ndata: first\n\n'));
          later = setTimeout(() => controller.enqueue(encoder.encode('event: heartbeat\ndata: later\n\n')), 11_200);
        },
        cancel() { clearTimeout(later); resolveCanceled(); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const abort = new AbortController();
  try {
    const response = await fetch(new URL('/api/events', backend.server.url), { headers, signal: abort.signal });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await timeout(reader.read())).value)).toContain('first');
    expect(new TextDecoder().decode((await timeout(reader.read(), 13_000)).value)).toContain('later');
    abort.abort();
    await timeout(Promise.all([canceled, aborted]));
  } finally { abort.abort(); await backend.stop(); }
}, 20_000);

test('真实 HTTP SSE：有界停机结束仍打开的流，并释放源', async () => {
  let resolveCanceled!: () => void;
  const canceled = new Promise<void>(resolve => { resolveCanceled = resolve; });
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0, shutdownGraceMs: 40,
    fetch: () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: open\n\n')); },
      cancel() { resolveCanceled(); },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const abort = new AbortController();
  try {
    const response = await fetch(new URL('/api/events', backend.server.url), { headers, signal: abort.signal });
    await response.body!.getReader().read();
    await timeout(backend.stop(), 1500);
    await timeout(canceled);
    await backend.stop();
  } finally { abort.abort(); await backend.stop(); }
});

test('停机窗口允许在途普通请求完成，同时拒绝新的业务工作', async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const allowedToFinish = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const backend = createOwnerServer({ env: env(), publicOrigin, proxyKey, port: 0, shutdownGraceMs: 500,
    fetch: async () => { calls++; entered(); await allowedToFinish; return new Response('finished'); } });
  try {
    const current = fetch(new URL('/api/current', backend.server.url), { headers });
    await started;
    const stopping = backend.stop();
    const rejected = await fetch(new URL('/api/next', backend.server.url), { headers });
    expect(rejected.status).toBe(503);
    expect(calls).toBe(1);
    finish();
    expect(await (await current).text()).toBe('finished');
    await timeout(stopping, 1500);
  } finally { finish(); await backend.stop(); }
});

test('仅允许两个单次 cron，失败保持拒绝；不启动 HTTP 或定时器', async () => {
  const calls: string[] = [];
  const result = { consolidated: 'not-due', trialRetention: { eligible: 0, deleted: 0, needsReview: 0, failed: 0 } };
  for (const cron of [MINUTE_CRON, DAILY_CRON]) {
    expect(await runServerCron(cron, env(), async (config, sessions, selected) => {
      expect(config.db.namespace).toBe('fixture');
      expect(typeof sessions.automation).toBe('function');
      calls.push(selected); return result;
    })).toEqual(result);
  }
  await expect(runServerCron('unsupported', env(), async () => { throw Error('must not be called'); })).rejects.toThrow('仅支持');
  await expect(runServerCron(MINUTE_CRON, env(), async () => { throw Error('fixture failure'); })).rejects.toThrow('fixture failure');
  expect(calls).toEqual([MINUTE_CRON, DAILY_CRON]);
  const cli = Bun.spawn([process.execPath, '--no-env-file', 'owner-end/src/server-cron.ts', 'unsupported'], {
    cwd: new URL('../..', import.meta.url).pathname, env: { ...source, PATH: process.env.PATH }, stdout: 'pipe', stderr: 'pipe',
  });
  expect(await cli.exited).not.toBe(0);
  expect(await new Response(cli.stdout).text()).toBe('');
  expect(await new Response(cli.stderr).text()).toBe('owner API cron 执行失败\n');
});

test('文档审计巡检只在 5 分钟边界运行', () => {
  expect(shouldRelayDocsAudit(new Date('2026-12-15T01:00:00Z'))).toBe(true);
  expect(shouldRelayDocsAudit(new Date('2026-12-15T01:05:59Z'))).toBe(true);
  for (const minute of [1, 2, 3, 4, 6, 59]) {
    expect(shouldRelayDocsAudit(new Date(`2026-12-15T01:${String(minute).padStart(2, '0')}:30Z`))).toBe(false);
  }
});

test('申请清理仅在显式设置 TRIAL_RETENTION_DELETE=1 时可删除', () => {
  for (const value of [undefined, '', '0', 'true', ' 1 ']) {
    expect(readConfig(readServerEnvironment({ ...source, TRIAL_RETENTION_DELETE: value })).deleteExpiredTrials).toBe(false);
  }
  expect(readConfig(readServerEnvironment({ ...source, TRIAL_RETENTION_DELETE: '1' })).deleteExpiredTrials).toBe(true);
});

test('实际分钟入口传递分析模型和备用，补译等任务不启用额外调用', async () => {
  const { readCronEnvironment } = await import('../src/server-cron.ts');
  const input = { ...source, MAGPIE_BASE_URL: 'https://fixture.invalid/v1', MAGPIE_MODEL: 'normal',
    MAGPIE_API_KEY: 'fixture', MAGPIE_ANALYSIS_MODEL: 'analysis', MAGPIE_FALLBACK_MODEL: 'backup' };
  await runServerCron(MINUTE_CRON, readCronEnvironment(input), async (cfg, _sessions, _cron, options) => {
    expect(cfg.analysisModel).toBe('analysis');
    expect(options?.analysisFallback).toBe('backup');
    expect(cfg.magpie?.model).toBe('normal');
    expect(cfg.magpie?.fallbackModel).toBeUndefined();
    return { consolidated: 'not-due', trialRetention: { eligible: 0, deleted: 0, needsReview: 0, failed: 0 } };
  }, new Date('2026-12-28T20:01:00Z'));
});
