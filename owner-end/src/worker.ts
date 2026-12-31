import { ownerEventStream } from './realtime.ts';
import { readRuntimeDashboard } from '../../src/runtime-dashboard.ts';
import { feedbackEndpoint } from './feedback.ts';
/**
 * 老板端 Worker：/api 下的接口（登录身份、看板、命令）与定时任务入口；其余路径交给静态页面（assets）。
 * 鉴权只认 Bearer 令牌、不用 cookie，所以不存在跨站请求伪造；命令接口仍核对 Origin，挡住其它站点的页面误用。
 * 接口形状见 README：成功 {ok:true,result}，失败 {ok:false,error:{code,message,jobId?}}，只有 /api/config 是裸 JSON。
 */
import { Hono } from 'hono';
import { readBoard } from '../../src/board.ts';
import { CompanyError } from '../../src/core-errors.ts';
import { authenticate, type Caller } from './auth/caller.ts';
import { parseCommandBody, requireOwner, runCommand } from './commands.ts';
import { sessionsOf, withSession } from './db.ts';
import { readConfig, type Env } from './env.ts';
import { failureOf } from './errors.ts';
import { runScheduled } from './cron.ts';
import { handleCompanyMcp, mcpResourceOf, retiredGrantResponse, type McpDeps } from './mcp.ts';
import { handleMcpAuthorization } from './mcp-authorization.ts';
import { MCP_CANONICAL_PATH, MCP_PATH_ALIASES, mcpResourceForPath } from '../../src/mcp-scopes.ts';
import { docsRuntimeOf } from './knowledge/docs-runtime.ts';
import { mcpRunnersOf } from './mcp-runner-host.ts';
import { isWellKnownPath, isResourceMetadataPath, missingWellKnown } from './well-known.ts';

const MAX_BODY_BYTES = 256 * 1024;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy':'no-referrer' };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** Bun 入口经 installMcpRunners 注入；Worker 未注入时 verify_auth/cloud_diagnose fail-closed。 */
function mcpDepsOf(cfg: ReturnType<typeof readConfig>): McpDeps {
  const runners = mcpRunnersOf();
  return {
    cfg,
    sessions: sessionsOf(cfg),
    docs: docsRuntimeOf(cfg),
    ...(runners.verifyAuthTicket ? { verifyAuthTicket: runners.verifyAuthTicket } : {}),
    ...(runners.cloudDiagnose ? { cloudDiagnose: runners.cloudDiagnose } : {}),
    ...(runners.eventsHost ? {eventsHost:runners.eventsHost}:{}),
    ...(runners.executorWake ? {executorWake:runners.executorWake}:{}),
    ...(runners.cloudAssetExec ? {cloudAssetExec:runners.cloudAssetExec}:{}),
    ...(runners.oauthIncident ? { oauthIncident: runners.oauthIncident } : {}),
    ...(runners.deviceVerify ? { deviceVerify: runners.deviceVerify } : {}),
    ...(runners.reportStore ? { reportStore: runners.reportStore } : {}),
  };
}

function failed(error: unknown): Response {
  const { status, body } = failureOf(error);
  return json(status, body);
}

async function respond(run: () => Promise<unknown>): Promise<Response> {
  try {
    return json(200, { ok: true, result: await run() });
  } catch (error) {
    return failed(error);
  }
}

/** 命令接口只接受同源（或没有 Origin 的）请求。 */
function sameOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(request.url).origin) throw new CompanyError('forbidden', '请求来源不被允许');
}

async function jsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) throw new CompanyError('invalid', '请求体过大');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CompanyError('invalid', '请求体不是合法的 JSON');
  }
}

const app = new Hono<{ Bindings: Env }>();

/** 页面登录所需的公开配置（无需登录）。裸 JSON，不包在 ok 里。 */
app.get('/api/config', (c) => {
  try {
    const { idp, db } = readConfig(c.env);
    return json(200, {
      issuer: idp.issuer,
      clientId: idp.consoleClientId,
      authorizeUrl: idp.authorizeUrl,
      tokenUrl: idp.tokenUrl,
      audience: idp.audience,
      // 浏览器用老板自己的令牌直连公司库（权限由 DEFINE ACCESS 与表权限执行），只下发地址，不含任何凭证。
      db: { url: db.url, namespace: db.namespace, database: db.database },
    });
  } catch (error) {
    return failed(error);
  }
});

/** 当前登录的老板。非老板返回 403。 */
app.get('/api/me', (c) => respond(async () => {
  const caller = requireOwner(await authenticate(c.req.raw, readConfig(c.env)));
  return { sub: caller.sub, roles: caller.token.roles, exp: caller.token.exp };
}));

/** 老板看板：与 board.snapshot 同一份数据。 */
app.get('/api/board', (c) => respond(async () => {
  const cfg = readConfig(c.env);
  const caller = requireOwner(await authenticate(c.req.raw, cfg));
  return withSession(await sessionsOf(cfg).owner(caller.token.token), (db) => readBoard(db));
}));

app.get('/api/events', async c => {
  try {
    const cfg = readConfig(c.env);
    const caller = requireOwner(await authenticate(c.req.raw, cfg));
    const db = await sessionsOf(cfg).owner(caller.token.token);
    return ownerEventStream(db, c.req.raw.signal, caller.token.exp * 1000);
  } catch (error) { return failed(error); }
});

app.get('/api/dashboard', c => respond(async () => {
  const cfg = readConfig(c.env);
  const caller = requireOwner(await authenticate(c.req.raw, cfg));
  return withSession(await sessionsOf(cfg).owner(caller.token.token), db => readRuntimeDashboard(db));
}));

/** 执行命令：先认身份，再分流（见 commands.ts）。 */
app.post('/api/cmd', (c) => respond(async () => {
  sameOrigin(c.req.raw);
  const cfg = readConfig(c.env);
  const caller: Caller = await authenticate(c.req.raw, cfg);
  const { command, input } = parseCommandBody(await jsonBody(c.req.raw));
  return runCommand({ cfg, sessions: sessionsOf(cfg), docs: docsRuntimeOf(cfg) }, caller, command, input);
}));

app.on(['POST', 'OPTIONS'], '/api/feedback/:project', c => feedbackEndpoint(c.req.raw, c.env, c.req.param('project')));

/** 受保护资源元数据（无需登录）：规范端点保持既有 JSON 原样；别名各自宣告独立资源与单一场景 scope。 */
function protectedResourceMetadata(resource: string, issuer: string): Record<string, unknown> {
  const aliasScope = MCP_PATH_ALIASES[new URL(resource).pathname];
  if (aliasScope === undefined) {
    return {
      resource,
      authorization_servers: [issuer],
      scopes_supported: ['openid', 'company.work', 'company.self_upgrade', 'product.iterate', 'product.ops'],
      bearer_methods_supported: ['header'],
    };
  }
  return {
    resource,
    issuer,
    authorization_servers: [issuer],
    scopes_supported: [aliasScope],
    bearer_methods_supported: ['header'],
  };
}


/** 规范端点既有元数据地址（保持原样）。 */
app.get('/api/mcp/.well-known/oauth-protected-resource', (c) => {
  try {
    const cfg = readConfig(c.env);
    const origin = new URL(c.req.url).origin;
    return json(200, protectedResourceMetadata(mcpResourceForPath(origin, MCP_CANONICAL_PATH), cfg.idp.issuer));
  } catch (error) {
    return failed(error);
  }
});

/** RFC 9728 标准路径插入及根兼容地址：规范端点相同元数据。 */
for (const path of ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${MCP_CANONICAL_PATH}`]) app.get(path, (c) => {
  try {
    const cfg = readConfig(c.env);
    const origin = new URL(c.req.url).origin;
    return json(200, protectedResourceMetadata(mcpResourceForPath(origin, MCP_CANONICAL_PATH), cfg.idp.issuer));
  } catch (error) {
    return failed(error);
  }
});
for (const alias of Object.keys(MCP_PATH_ALIASES)) {
  const originOf = (url: string) => new URL(url).origin;
  app.get(`/.well-known/oauth-protected-resource${alias}`, (c) => {
    try {
      const cfg = readConfig(c.env);
      return json(200, protectedResourceMetadata(`${originOf(c.req.url)}${alias}`, cfg.idp.issuer));
    } catch (error) { return failed(error); }
  });
  // 兼容嵌套写法（非标准，仅作可达性补充；不对外宣告）。
  app.get(`${alias}/.well-known/oauth-protected-resource`, (c) => {
    try {
      const cfg = readConfig(c.env);
      return json(200, protectedResourceMetadata(`${originOf(c.req.url)}${alias}`, cfg.idp.issuer));
    } catch (error) { return failed(error); }
  });
}

/** 公司 MCP 端点：MCP 令牌验签 + 无状态 SDK 传输；工具内做主体登记与任务绑定。 */
app.all('/api/mcp', async (c) => {
  try {
    const cfg = readConfig(c.env);
    return await handleCompanyMcp(c.req.raw, mcpDepsOf(cfg));
  } catch (error) {
    return failed(error);
  }
});

// 静态授权 URL 全部退役，不读取配置/库/随机码，始终 fail-closed。
app.all('/api/mcp/g', () => retiredGrantResponse());
app.all('/api/mcp/g/*', () => retiredGrantResponse());

/** 一次授权回执后端合同：可信签名回执登记主体与范围；无回执 pending；不新增权限工具。 */
app.post('/api/mcp/authorization', async (c) => {
  try {
    const cfg = readConfig(c.env);
    return await handleMcpAuthorization(c.req.raw, { cfg, sessions: sessionsOf(cfg) });
  } catch (error) {
    return failed(error);
  }
});

/** 三个薄路径别名：与 /api/mcp 共享同一实现；路径只选默认场景，scope 仍由令牌本身携带（见 src/mcp-scopes.ts）。 */
for (const alias of Object.keys(MCP_PATH_ALIASES)) {
  app.all(alias, async (c) => {
    try {
      const cfg = readConfig(c.env);
      return await handleCompanyMcp(c.req.raw, mcpDepsOf(cfg));
    } catch (error) {
      return failed(error);
    }
  });
}

app.all('/api/*', () => json(404, { ok: false, error: { code: 'not_found', message: '接口不存在' } }));

/** 定时任务的 cron 表达式与 ExecutionContext 只用到这两个成员，声明在这里免得依赖额外的类型包。 */
interface ScheduledEvent { readonly cron: string }
interface WaitContext { waitUntil(promise: Promise<unknown>): void }

async function runCron(env: Env, cron: string): Promise<void> {
  try {
    const cfg = readConfig(env);
    const result = await runScheduled(cfg, sessionsOf(cfg), cron);
    console.log(JSON.stringify({ cron, result }));
  } catch (error) {
    console.error('owner-end cron failed', error instanceof Error ? error.message : 'unknown');
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const { pathname } = new URL(request.url);
    const api = pathname === '/api' || pathname.startsWith('/api/');
    const oauthMetadata = isResourceMetadataPath(pathname);
    if (isWellKnownPath(pathname) && (!oauthMetadata || !['GET', 'HEAD'].includes(request.method)))
      return missingWellKnown();
    return api || oauthMetadata ? app.fetch(request, env) : env.ASSETS.fetch(request);
  },
  scheduled(event: ScheduledEvent, env: Env, context: WaitContext): void {
    context.waitUntil(runCron(env, event.cron));
  },
};
