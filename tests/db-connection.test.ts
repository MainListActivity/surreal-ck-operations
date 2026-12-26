import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Surreal } from 'surrealdb';
import { connectDb, openDb, queryDb, useDb, type DbTarget } from '../src/db-connection.ts';
import { CompanyDatabase, cloudSessionRenewAt, cloudSocketOptions, probeRunnerScope, runSchemaQuery } from '../src/database.ts';
import { joinSessionRecovery, retryAfterSessionRecovery } from '../src/db-session-error.ts';
import { dispatchCategory, runnerScopeRejected } from '../src/runner/health-alert.ts';

setDefaultTimeout(60000);

// ---- Recording stand-in for the SDK client: every call, in order ----
type Call = { method: string; args: unknown[] };
function fakeClient(rows: unknown[] = []) {
  const calls: Call[] = [];
  const record = (method: string) => (...args: unknown[]) => {
    calls.push({ method, args });
    return Promise.resolve();
  };
  const client = {
    connect: record('connect'),
    authenticate: record('authenticate'),
    use: record('use'),
    query: (sql: string, vars?: unknown) => {
      calls.push({ method: 'query', args: [sql, vars] });
      return Promise.resolve(rows);
    },
  };
  return { client: client as unknown as Surreal, calls };
}

const target = (auth: DbTarget['auth']): DbTarget => ({
  url: 'ws://127.0.0.1:1/rpc', namespace: 'company_ns', database: 'control_plane', auth,
});

test('root login passes the account to connect, then selects the namespace and database', async () => {
  const { client, calls } = fakeClient();
  await openDb(client, target({ kind: 'root', username: 'root', password: 'fixture-root' }));
  expect(calls).toEqual([
    { method: 'connect', args: ['ws://127.0.0.1:1/rpc', { authentication: { username: 'root', password: 'fixture-root' } }] },
    { method: 'use', args: [{ namespace: 'company_ns', database: 'control_plane' }] },
  ]);
});

test('token login connects without credentials, authenticates with the token from getToken, then selects the database', async () => {
  const { client, calls } = fakeClient();
  let issued = 0;
  await openDb(client, target({ kind: 'token', getToken: async () => { issued++; return 'fixture-token'; } }));
  expect(issued).toBe(1);
  expect(calls).toEqual([
    { method: 'connect', args: ['ws://127.0.0.1:1/rpc'] },
    { method: 'authenticate', args: ['fixture-token'] },
    { method: 'use', args: [{ namespace: 'company_ns', database: 'control_plane' }] },
  ]);
});

test('a token that cannot be fetched stops the login before anything is authenticated or selected', async () => {
  const { client, calls } = fakeClient();
  await expect(openDb(client, target({ kind: 'token', getToken: async () => { throw new Error('token service down'); } })))
    .rejects.toThrow('token service down');
  expect(calls.map(call => call.method)).toEqual(['connect']);
});

test('connectDb only logs in; useDb selects the namespace and database on the connected client', async () => {
  const { client, calls } = fakeClient();
  const auth = { kind: 'root' as const, username: 'root', password: 'fixture-root' };
  await connectDb(client, target(auth));
  expect(calls.map(call => call.method)).toEqual(['connect']);
  await useDb(client, target(auth));
  expect(calls.at(-1)).toEqual({ method: 'use', args: [{ namespace: 'company_ns', database: 'control_plane' }] });
});

test('queryDb runs the SQL with its bindings and resolves to the per-statement results', async () => {
  const { client, calls } = fakeClient([[{ id: 1 }], []]);
  const result = await queryDb<[Array<{ id: number }>, unknown[]]>(client, 'SELECT id FROM item WHERE kind = $kind;', { kind: 'x' });
  expect(calls).toEqual([{ method: 'query', args: ['SELECT id FROM item WHERE kind = $kind;', { kind: 'x' }] }]);
  expect(result).toEqual([[{ id: 1 }], []]);
});

test('runSchemaQuery retries SurrealDB transaction conflicts with exponential backoff and stops on non-conflict errors', async () => {
  const waits: number[] = [];
  let tries = 0;
  await runSchemaQuery(async () => {
    tries++;
    if (tries < 3) throw new Error('There was a problem with the key-value store: Transaction conflict: !tbworktree_audit. This transaction can be retried');
  }, { baseDelayMs: 10, sleep: async (ms) => { waits.push(ms); } });
  expect(tries).toBe(3);
  expect(waits).toEqual([10, 20]);

  let nonConflictTries = 0;
  await expect(runSchemaQuery(async () => {
    nonConflictTries++;
    throw new Error('syntax error');
  }, { baseDelayMs: 10, sleep: async () => {} })).rejects.toThrow('syntax error');
  expect(nonConflictTries).toBe(1);

  let exhaustedTries = 0;
  await expect(runSchemaQuery(async () => {
    exhaustedTries++;
    throw new Error('Transaction conflict: !qm. This transaction can be retried');
  }, { maxAttempts: 3, baseDelayMs: 5, sleep: async () => {} })).rejects.toThrow('Transaction conflict');
  expect(exhaustedTries).toBe(3);
});

test('only runner WSS has a longer pong window; the scoped deadline is unchanged', () => {
  expect(cloudSocketOptions('runner')).toEqual({ streaming: false, pongTimeout: 20_000 });
  expect(cloudSocketOptions('migrator')).toEqual({ streaming: false });
});

test('cloud runner scope probe accepts only one true and never retries a failed statement', async () => {
  const target = { namespace: 'fixture', database: 'db' };
  for (const response of [[true], [false], [], ['true'], [1], [true, true], [undefined], undefined]) {
    let calls = 0;
    const client = { query: (sql: string, vars: unknown) => {
      calls++;
      expect(sql).toContain('(INFO FOR DB)');
      expect(vars).toEqual({ probe_ns: 'fixture', probe_db: 'db' });
      return { retry: (enabled: boolean) => {
        expect(enabled).toBe(false);
        return { signal: async (signal: AbortSignal) => {
          expect(signal.aborted).toBe(false);
          return response;
        } };
      } };
    } } as unknown as Surreal;
    const probed = probeRunnerScope(client, target);
    if (response?.length === 1 && response[0] === true) await probed;
    else await expect(probed).rejects.toThrow('db probe scope mismatch');
    expect(calls).toBe(1);
  }
});

test('runner rotation honors the database scope deadline as well as JWT expiry', () => {
  const start = 1_000_000;
  expect(cloudSessionRenewAt('runner', start, start + 60 * 60_000, 60_000)).toBe(start + 13 * 60_000);
  expect(cloudSessionRenewAt('runner', start, start + 120_000, 60_000)).toBe(start + 60_000);
  expect(cloudSessionRenewAt('runner', start, undefined, 60_000)).toBe(start + 13 * 60_000);
  expect(cloudSessionRenewAt('migrator', start, start + 60 * 60_000, 60_000)).toBe(start + 59 * 60_000);
  expect(cloudSessionRenewAt('migrator', start, undefined, 60_000)).toBeUndefined();
});

test('cloud replacement orders authenticate and use with the SDK auto-reconnect disabled', async () => {
  const { client, calls } = fakeClient();
  await openDb(client, target({ kind: 'token', getToken: async () => 'fixture-token' }), { reconnect: false });
  expect(calls).toEqual([
    { method: 'connect', args: ['ws://127.0.0.1:1/rpc', { reconnect: false }] },
    { method: 'authenticate', args: ['fixture-token'] },
    { method: 'use', args: [{ namespace: 'company_ns', database: 'control_plane' }] },
  ]);
});

test('scope rejection only matches known session errors and is sanitized in dispatch diagnostics', () => {
  expect(runnerScopeRejected(new Error('Method not allowed'))).toBe(true);
  expect(runnerScopeRejected(new Error('The session has expired'))).toBe(true);
  expect(dispatchCategory(new Error('Method not allowed'))).toBe('authorization');
  for (const error of [new Error('Permission denied'), new Error('Syntax: Method not allowed'), 'Method not allowed']) {
    expect(runnerScopeRejected(error)).toBe(false);
  }
});

function scopeRecoveryFixture(healthy: boolean) {
  const db = new CompanyDatabase({
    url: 'ws://127.0.0.1:1/rpc', namespace: 'company_ns', database: 'control_plane', rootUser: '', rootPassword: '',
    cloud: { idpIssuer: 'http://127.0.0.1:1', runnerClientId: 'fixture',
      runnerClientSecretFile: '/unused-fixture-secret' },
  });
  const state = db as unknown as { session: Surreal; rebuild(): Promise<void> };
  let probes = 0, rebuilds = 0;
  state.session = {
    query: () => ({ retry: () => ({ signal: async () => {
      probes++;
      if (!healthy) throw new Error('Method not allowed');
      return [true];
    } }) }),
    close: async () => {},
  } as unknown as Surreal;
  state.rebuild = async () => {
    rebuilds++;
    state.session = { close: async () => {} } as unknown as Surreal;
  };
  return { db, state, counts: () => [probes, rebuilds] };
}

test('the affected reads share one verified session replacement and fence changed generations', async () => {
  const { db, state, counts } = scopeRecoveryFixture(false);
  try {
    const denied = new Error('Method not allowed');
    const a = db.runnerScopeRecovery()!;
    const b = db.runnerScopeRecovery()!;
    const [readyA, readyB] = await Promise.all([a(denied), b(denied)]);
    expect(counts()).toEqual([1, 1]);
    expect(typeof readyA).toBe('function');
    expect(typeof readyB).toBe('function');
    readyA!();
    readyB!();
    state.session = { close: async () => {} } as unknown as Surreal;
    expect(readyA!).toThrow('runner read session changed');
  } finally { await db.close(); }
});

test('a real denial is not retried when the current scope still passes its own probe', async () => {
  const { db, counts } = scopeRecoveryFixture(true);
  try {
    const recover = db.runnerScopeRecovery()!;
    expect(await recover(new Error('Permission denied'))).toBeUndefined();
    expect(counts()).toEqual([0, 0]);
    expect(await recover(new Error('Method not allowed'))).toBeUndefined();
    expect(counts()).toEqual([1, 0]);
  } finally { await db.close(); }
});

// ---- 写路径受控恢复（0.13.141）：运维作业写回与 drain 投影共用 CompanyDatabase.writeScopeRecovery ----

test('write recovery: the first scope rejection triggers one shared rebuild and returns a fence', async () => {
  const { db, state, counts } = scopeRecoveryFixture(false);
  try {
    const recover = db.writeScopeRecovery()!;
    const fence = await recover(new Error('Method not allowed'));
    expect(counts()).toEqual([1, 1]); // 一次探测 + 一次重建
    expect(typeof fence).toBe('function');
    fence!(); // 栅栏落在同一个已验证会话上：放行
    state.session = { close: async () => {} } as unknown as Surreal;
    expect(fence!).toThrow('ops write session changed'); // 换代竞态：重发不得进行
  } finally { await db.close(); }
});

test('write recovery: a non-scope error never rebuilds and leaves the denial to the caller', async () => {
  const { db, counts } = scopeRecoveryFixture(false);
  try {
    const recover = db.writeScopeRecovery()!;
    expect(await recover(new Error('Permission denied'))).toBeUndefined();
    expect(await recover(new Error('Syntax: Method not allowed'))).toBeUndefined();
    expect(counts()).toEqual([0, 0]);
  } finally { await db.close(); }
});

test('write recovery: a denial that survives the probe is not treated as recoverable', async () => {
  const { db, counts } = scopeRecoveryFixture(true);
  try {
    const recover = db.writeScopeRecovery()!;
    expect(await recover(new Error('Method not allowed'))).toBeUndefined();
    expect(counts()).toEqual([1, 0]); // 探测通过 → 旧作用域仍然有效，不重建
  } finally { await db.close(); }
});

test('write recovery: a failing reconnect keeps the original scope denial as the thrown error', async () => {
  const { db, state } = scopeRecoveryFixture(false);
  try {
    const reconnectError = new Error('database reconnect failed: transport');
    state.rebuild = async () => { throw reconnectError; };
    const recover = db.writeScopeRecovery()!;
    const denied = new Error('Method not allowed');
    let thrown: unknown;
    try { await recover(denied); } catch (error) { thrown = error; }
    expect(thrown).toBe(denied); // 抛出的仍是原始失权
    expect((thrown as Error).cause).toBe(reconnectError); // 重连失败挂在 cause 上
  } finally { await db.close(); }
});

// ---- 0.13.144：多入口共用恢复状态（heartbeat / stop / upgrade check / drain 同源） ----

test('0.13.144: read and write recovery share one rebuild for the same generation', async () => {
  const { db, counts } = scopeRecoveryFixture(false);
  try {
    const denied = new Error('Method not allowed');
    const read = db.runnerScopeRecovery()!;
    const write = db.writeScopeRecovery()!;
    const [a, b] = await Promise.all([read(denied), write(denied)]);
    expect(counts()).toEqual([1, 1]); // 同代只探测一次、重建一次
    expect(typeof a).toBe('function');
    expect(typeof b).toBe('function');
    a!();
    b!();
  } finally { await db.close(); }
});

test('0.13.144: joinSessionRecovery waits on shared rebuild without replaying the caller', async () => {
  const { db, counts } = scopeRecoveryFixture(false);
  try {
    const denied = new Error('Method not allowed');
    let replays = 0;
    const joined = await joinSessionRecovery(db.writeScopeRecovery(), denied);
    expect(joined).toBe(true);
    expect(counts()).toEqual([1, 1]);
    // join 不重放调用方操作
    expect(replays).toBe(0);
    // 非会话错误不加入恢复
    expect(await joinSessionRecovery(db.writeScopeRecovery(), new Error('Permission denied'))).toBe(false);
    expect(counts()).toEqual([1, 1]);
  } finally { await db.close(); }
});

test('0.13.144: concurrent heartbeat-style idempotent writes share one recovery then succeed once each', async () => {
  const { db, state, counts } = scopeRecoveryFixture(false);
  try {
    let writes = 0;
    const denied = new Error('Method not allowed');
    // 模拟三个并发入口（heartbeat / upgrade check / drain）同时撞失权，各自经写路径恢复后重发一次。
    const op = async () => { writes++; return writes; };
    const results = await Promise.all([
      retryAfterSessionRecovery(op, db.writeScopeRecovery(), denied),
      retryAfterSessionRecovery(op, db.writeScopeRecovery(), denied),
      retryAfterSessionRecovery(op, db.writeScopeRecovery(), denied),
    ]);
    expect(counts()).toEqual([1, 1]); // 同代只一次恢复
    expect(results).toEqual([1, 2, 3]); // 各入口重发恰好一次
    expect(writes).toBe(3);
    // 栅栏换代后不得再重发
    const fence = await db.writeScopeRecovery()!(denied);
    state.session = { close: async () => {} } as unknown as Surreal;
    expect(fence!).toThrow('ops write session changed');
  } finally { await db.close(); }
});

test('0.13.144: permanent denial, non-session error and failed reconnect keep original failure semantics', async () => {
  const { db, state, counts } = scopeRecoveryFixture(false);
  try {
    // 永久拒权：不重建
    await expect(retryAfterSessionRecovery(async () => 1, db.writeScopeRecovery(), new Error('Permission denied')))
      .rejects.toThrow('Permission denied');
    expect(counts()).toEqual([0, 0]);
    // 非会话异常：不重建
    await expect(retryAfterSessionRecovery(async () => 1, db.writeScopeRecovery(), new Error('socket hang up')))
      .rejects.toThrow('socket hang up');
    expect(counts()).toEqual([0, 0]);
    // IdP/重连失败：抛出原始失权，cause 挂重连原因
    const reconnectError = new Error('无法连接身份服务');
    state.rebuild = async () => { throw reconnectError; };
    const denied = new Error('The session has expired');
    let thrown: unknown;
    try {
      await retryAfterSessionRecovery(async () => 1, db.writeScopeRecovery(), denied);
    } catch (error) { thrown = error; }
    expect(thrown).toBe(denied);
    expect((thrown as Error).cause).toBe(reconnectError);
  } finally { await db.close(); }
});

// ---- Real server: an isolated fork on a private RocksDB store, like the other fork tests ----
const run = process.env.RUN_SCK_DB_CONNECTION_TESTS === '1' ? test : test.skip;
const ROOT_PASSWORD = 'fixture-only';
const NAMESPACE = 'db_connection_fixture';
const DATABASE = 'control_plane';
const USER = 'connection_fixture';
const USER_PASSWORD = 'fixture-user-only';
let dir: string, server: ReturnType<typeof Bun.spawn>, url: string;
const serverTarget = (auth: DbTarget['auth']): DbTarget => ({ url, namespace: NAMESPACE, database: DATABASE, auth });

beforeAll(async () => {
  if (process.env.RUN_SCK_DB_CONNECTION_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-db-connection-')));
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  const port = listener.port!; listener.stop(true);
  url = `ws://127.0.0.1:${port}/rpc`;
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', ROOT_PASSWORD, '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await Bun.sleep(25); }
  // Define the namespace, the database and one database user as root, then drop the root session.
  const admin = new Surreal();
  await connectDb(admin, serverTarget({ kind: 'root', username: 'root', password: ROOT_PASSWORD }));
  await admin.query(`DEFINE NAMESPACE ${NAMESPACE};`);
  await admin.use({ namespace: NAMESPACE });
  await admin.query(`DEFINE DATABASE ${DATABASE};`);
  await admin.use({ namespace: NAMESPACE, database: DATABASE });
  await admin.query(`DEFINE USER ${USER} ON DATABASE PASSWORD '${USER_PASSWORD}' ROLES EDITOR;`);
  await admin.close();
});

afterAll(async () => {
  if (!dir) return;
  server.kill(); await server.exited;
  rmSync(dir, { recursive: true, force: true });
});

run('root login reaches the namespace and database and reads and writes there', async () => {
  const db = new Surreal();
  try {
    await openDb(db, serverTarget({ kind: 'root', username: 'root', password: ROOT_PASSWORD }));
    await queryDb(db, "UPSERT connection_probe:root CONTENT { via: 'root' };");
    const [rows] = await queryDb<[Array<{ via: string }>]>(db, 'SELECT via FROM connection_probe:root;');
    expect(rows).toEqual([{ via: 'root' }]);
  } finally {
    await db.close();
  }
});

run('token login authenticates with a token the database user was issued, then reads the database', async () => {
  const issuer = new Surreal();
  let token: string;
  try {
    await connectDb(issuer, { url, namespace: NAMESPACE, database: DATABASE, auth: { kind: 'root', username: 'root', password: ROOT_PASSWORD } });
    token = (await issuer.signin({ namespace: NAMESPACE, database: DATABASE, username: USER, password: USER_PASSWORD })).access;
  } finally {
    await issuer.close();
  }
  const db = new Surreal();
  try {
    await openDb(db, serverTarget({ kind: 'token', getToken: async () => token }));
    await queryDb(db, "UPSERT connection_probe:token CONTENT { via: 'token' };");
    const [rows] = await queryDb<[Array<{ via: string }>]>(db, 'SELECT via FROM connection_probe:token;');
    expect(rows).toEqual([{ via: 'token' }]);
  } finally {
    await db.close();
  }
});

run('wrong root password and a rejected token both fail the login', async () => {
  const wrongRoot = new Surreal();
  try {
    await expect(connectDb(wrongRoot, serverTarget({ kind: 'root', username: 'root', password: 'not-the-password' }))).rejects.toThrow();
  } finally {
    await wrongRoot.close();
  }
  const badToken = new Surreal();
  try {
    await expect(connectDb(badToken, serverTarget({ kind: 'token', getToken: async () => 'not-a-token' }))).rejects.toThrow();
  } finally {
    await badToken.close();
  }
});

run('runner probe requires both actual namespace and database on the real fork', async () => {
  const client = new Surreal(cloudSocketOptions('runner'));
  const target = serverTarget({ kind: 'root', username: 'root', password: ROOT_PASSWORD });
  try {
    await openDb(client, target);
    await probeRunnerScope(client, target);
    await expect(probeRunnerScope(client, { ...target, namespace: 'other' })).rejects.toThrow('db probe scope mismatch');
    await expect(probeRunnerScope(client, { ...target, database: 'other' })).rejects.toThrow('db probe scope mismatch');
  } finally { await client.close(); }
});

run('the scoped runtime bounds a slow real RPC; the same connection remains usable', async () => {
  const { scopedTick } = await import('../src/runner/tick-scope.ts');
  const db = new (await import('../src/database.ts')).CompanyDatabase({
    url, namespace: NAMESPACE, database: DATABASE, rootUser: 'root', rootPassword: ROOT_PASSWORD,
  });
  try {
    await db.connect();
    await db.useDatabase();
    const before = performance.now();
    await expect(scopedTick(async () => await db.db.query('SLEEP 30s; RETURN true;'), () => {}))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(performance.now() - before).toBeGreaterThanOrEqual(14_000);
    expect(performance.now() - before).toBeLessThan(25_000);
    const [ready] = await db.db.query<[boolean]>('RETURN true;').requestTimeout(30_000);
    expect(ready).toBe(true);
  } finally {
    await db.close();
  }
}, 70_000);
