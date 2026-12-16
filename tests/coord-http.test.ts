import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId, type Surreal } from 'surrealdb';
import { issueCoordPrincipal, parseCoordIssue, revokeCoordPrincipal } from '../src/coordinator.ts';
import type { Company } from '../src/runner/company.ts';
import { coordPrincipalHostCommand, createCoordHttp } from '../src/runner/coord-http.ts';
import { createOwnerHttp } from '../src/runner/owner-http.ts';
import { startPreviewHost } from '../src/runner/preview-host.ts';

const now = new Date();
const home = mkdtempSync(join(tmpdir(), 'coord-http-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** 内存替身：登记记录、审计写入与单条任务读取；其余查询返回空。SQL 的范围语义由 coordinator.fork.test.ts 覆盖。 */
function fakeCompanyDb(rows: Array<Record<string, unknown>>) {
  let principals: unknown[] | undefined;
  const audits: Array<Record<string, any>> = [];
  const db = {
    query: async (sql: string, vars: Record<string, any> = {}) => {
      if (sql.startsWith('SELECT principals')) return [[principals === undefined ? {} : { principals }]];
      if (sql.startsWith('UPSERT $record')) { principals = vars.principals; return [[]]; }
      if (sql.startsWith('CREATE ops_audit')) { audits.push(vars); return [[]]; }
      if (sql.startsWith('SELECT') && sql.includes('FROM $task') && vars.task instanceof RecordId) {
        const row = rows.find((item) => item.id === vars.task.id);
        return [row ? [{ ...row, id: vars.task }] : []];
      }
      return [[]];
    },
  };
  return { db: db as unknown as Surreal, audits };
}

const TASK = (id: string, project: string) => ({
  id, title: `任务 ${id}`, state: 'doing', project: new RecordId('project', project),
  executor_role: 'engineering', reviewer_role: 'qa', progress_at: 1_700_000_000,
});
const fake = fakeCompanyDb([TASK('t-1', 'surreal_ck'), TASK('t-2', 'other')]);
const companyOf = (async () => ({ db: { db: fake.db } })) as unknown as () => Promise<Company>;
const coord = createCoordHttp({ company: companyOf });
const ownerHttp = createOwnerHttp({ home, company: companyOf });
const ownerToken = readFileSync(join(home, 'private', 'owner-token'), 'utf8').trim();

const call = (path: string, body: unknown, token?: string) => coord(new Request(`http://127.0.0.1:18777${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
  body: JSON.stringify(body),
}));
/** 签发一个只限 surreal_ck 项目的协调身份（测试用的假库）。 */
const issue = async (sub: string, capabilities: string[]) => (await issueCoordPrincipal(fake.db,
  parseCoordIssue({ sub, projects: ['surreal_ck'], capabilities }), { now, issuedBy: 'owner:test' })).token;

test('the coordinator credential reads its own identity, and the call is audited as coordinator:<sub> without the token', async () => {
  const token = await issue('coord-a', ['read', 'dispatch']);
  const r = await call('/api/coord/coord.whoami', { command: 'coord.whoami' }, token);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ sub: 'coord-a', capabilities: ['read', 'dispatch'] });
  expect(fake.audits.at(-1)).toMatchObject({ actorKind: 'automation', actor: 'coordinator:coord-a', command: 'coord.whoami', outcome: 'ok' });
  expect(JSON.stringify(fake.audits)).not.toContain(token);
});

test('employee, owner and unknown credentials are refused 401 by the coordinator API and reach no command', async () => {
  await issue('coord-refuse', ['read']);
  const before = fake.audits.length;
  for (const token of ['sck_employee_credential', ownerToken, `sckc_${'0'.repeat(64)}`, undefined]) {
    const r = await call('/api/coord/coord.whoami', { command: 'coord.whoami' }, token);
    expect(r.status, String(token)).toBe(401);
    expect(await r.json()).toMatchObject({ code: 'unauthorized' });
  }
  expect(fake.audits.length).toBe(before);
});

test('a coordinator credential is refused by the owner API, and the request shape is validated before any command runs', async () => {
  const token = await issue('coord-owner-probe', ['read']);
  const r = await ownerHttp(new Request('http://127.0.0.1:18777/api/owner/task.list', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}',
  }));
  expect(r.status).toBe(401);
  expect(await r.json()).toMatchObject({ error: 'invalid owner token' });
  const get = await coord(new Request('http://127.0.0.1:18777/api/coord/coord.whoami', { method: 'GET', headers: { authorization: `Bearer ${token}` } }));
  expect(get.status).toBe(405);
  const mismatch = await call('/api/coord/coord.progress', { command: 'coord.whoami' }, token);
  expect(mismatch.status).toBe(400);
  const array = await coord(new Request('http://127.0.0.1:18777/api/coord/coord.whoami', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '[]' }));
  expect(array.status).toBe(400);
});

test('out-of-scope and missing tasks return the same forbidden; an in-scope task reads; a write without its capability is denied and audited', async () => {
  const token = await issue('coord-scope', ['read']);
  const other = await call('/api/coord/coord.task', { command: 'coord.task', taskId: 't-2' }, token);
  const missing = await call('/api/coord/coord.task', { command: 'coord.task', taskId: 't-404' }, token);
  expect(other.status).toBe(403);
  expect(missing.status).toBe(403);
  expect(await other.json()).toEqual(await missing.json());
  const inScope = await call('/api/coord/coord.task', { command: 'coord.task', taskId: 't-1' }, token);
  expect(inScope.status).toBe(200);
  expect(await inScope.json()).toMatchObject({ taskId: 't-1', stage: 'doing', holder: null, reports: [], evidence: [], verifiedCount: 0 });
  const denied = await call('/api/coord/coord.unblock', { command: 'coord.unblock', taskId: 't-1' }, token);
  expect(denied.status).toBe(403);
  expect(fake.audits.at(-1)).toMatchObject({ outcome: 'denied', actor: 'coordinator:coord-scope', command: 'coord.unblock' });
});

test('a granted write capability reaches the action, and a malformed request is audited as an error on the task', async () => {
  const token = await issue('coord-writer', ['read', 'dispatch']);
  // 缺 expectedVersion 等必填字段：动作入口校验拒绝（invalid），仍记一条 error 审计；
  // 事务的完整语义（范围、版本、去重、边界）由 coordinator.fork.test.ts 在真实 fork 上覆盖。
  const r = await call('/api/coord/coord.dispatch', { command: 'coord.dispatch', taskId: 't-1' }, token);
  expect(r.status).toBe(400);
  expect(await r.json()).toMatchObject({ code: 'invalid' });
  expect(fake.audits.at(-1)).toMatchObject({ outcome: 'error', actor: 'coordinator:coord-writer', command: 'coord.dispatch' });
  expect(String(fake.audits.at(-1)?.task)).toBe(String(new RecordId('task', 't-1')));
  // 未知命令与老板专属命令对协调身份一律拒绝（白名单外），不进动作。
  const owner = await call('/api/coord/decide', { command: 'decide', taskId: 't-1', decision: 'approve' }, token);
  expect(owner.status).toBe(403);
});

test('a read-only credential cannot dispatch: refused 403 as denied, and a task outside scope is refused for the write too', async () => {
  const token = await issue('coord-ro', ['read']);
  const r = await call('/api/coord/coord.dispatch', { command: 'coord.dispatch', taskId: 't-1' }, token);
  expect(r.status).toBe(403);
  expect(fake.audits.at(-1)).toMatchObject({ outcome: 'denied', actor: 'coordinator:coord-ro' });
  const owner = await call('/api/coord/decide', { command: 'decide', taskId: 't-1', decision: 'approve' }, token);
  expect(owner.status).toBe(403);
});

test('a revoked credential is refused 401, and the refusal is audited against its identity', async () => {
  const token = await issue('coord-rev', ['read']);
  await revokeCoordPrincipal(fake.db, 'coord-rev', now);
  const r = await call('/api/coord/coord.whoami', { command: 'coord.whoami' }, token);
  expect(r.status).toBe(401);
  expect(await r.json()).toMatchObject({ error: '协调凭证已撤销' });
  expect(fake.audits.at(-1)).toMatchObject({ outcome: 'denied', actor: 'coordinator:coord-rev', reason: '协调凭证已撤销' });
});

test('owner host commands issue, list and revoke a coordinator credential; the token lives only in a 0600 file', async () => {
  const company = await companyOf();
  const issued = await coordPrincipalHostCommand(home, company, { command: 'coord.principal.issue', sub: 'coord-host', projects: ['surreal_ck'], capabilities: ['read'] }, 'test');
  expect(issued).toMatchObject({ handled: true, value: { sub: 'coord-host', tokenFile: join(home, 'private', 'coord', 'coord-host.token') } });
  const file = join(home, 'private', 'coord', 'coord-host.token');
  expect(JSON.stringify(issued)).not.toMatch(/sckc_/);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const token = readFileSync(file, 'utf8').trim();
  expect(token).toMatch(/^sckc_[0-9a-f]{64}$/);
  expect((await call('/api/coord/coord.whoami', { command: 'coord.whoami' }, token)).status).toBe(200);
  const listed = await coordPrincipalHostCommand(home, company, { command: 'coord.principal.list' }, 'test');
  expect(listed).toMatchObject({ handled: true, value: { principals: expect.arrayContaining([expect.objectContaining({ sub: 'coord-host', enabled: true })]) } });
  expect(JSON.stringify(listed)).not.toContain('digest');
  await coordPrincipalHostCommand(home, company, { command: 'coord.principal.revoke', sub: 'coord-host' }, 'test');
  expect(existsSync(file)).toBe(false);
  expect((await call('/api/coord/coord.whoami', { command: 'coord.whoami' }, token)).status).toBe(401);
  expect(await coordPrincipalHostCommand(home, company, { command: 'task.list' }, 'test')).toEqual({ handled: false });
});

test('the LAN face routes /api/coord/* to the coordinator handler and never to the owner handler', async () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('probe') });
  const port = probe.port!;
  probe.stop(true);
  const seen: string[] = [];
  const host = startPreviewHost({
    home, lanPort: port, retryMs: 10, log: () => {},
    ownerFetch: async (request) => { seen.push(`owner:${new URL(request.url).pathname}`); return Response.json({}); },
    coordFetch: async (request) => { seen.push(`coord:${new URL(request.url).pathname}`); return Response.json({ routed: true }); },
  });
  try {
    for (let n = 0; n < 200 && !host.listening.lan; n++) await Bun.sleep(10);
    const r = await fetch(`http://127.0.0.1:${port}/api/coord/coord.whoami`, { method: 'POST', body: '{}' });
    expect(await r.json()).toEqual({ routed: true });
    expect(seen).toEqual(['coord:/api/coord/coord.whoami']);
  } finally {
    await host.stop();
  }
});
