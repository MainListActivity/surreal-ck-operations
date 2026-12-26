import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId, Surreal } from 'surrealdb';
import { connectDb, openDb, type DbTarget } from '../src/db-connection.ts';
import { OpsJobRunner, type OpsJobDeps } from '../src/cloud/ops-jobs.ts';

setDefaultTimeout(60000);

// 真实 SurrealDB fork：只用 ~/.surrealdb/surreal，在临时目录起停，起停方式参照 tests/db-connection.test.ts。
const run = process.env.RUN_SCK_CLOUD_RUNNER_TESTS === '1' ? test : test.skip;
const ROOT_PASSWORD = 'fixture-only';
const NAMESPACE = 'cloud_ops_jobs_fixture';
const DATABASE = 'control_plane';
const SECRET = 'sk-test-secret-123';
let dir: string, server: ReturnType<typeof Bun.spawn>, url: string;
const serverTarget = (): DbTarget => ({
  url, namespace: NAMESPACE, database: DATABASE,
  auth: { kind: 'root', username: 'root', password: ROOT_PASSWORD },
});

beforeAll(async () => {
  if (process.env.RUN_SCK_CLOUD_RUNNER_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-cloud-ops-jobs-')));
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
  const port = listener.port!; listener.stop(true);
  url = `ws://127.0.0.1:${port}/rpc`;
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', ROOT_PASSWORD, '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {} await Bun.sleep(25); }
  // 以 root 定义命名空间、数据库与 ops_job 表。
  const admin = new Surreal();
  await connectDb(admin, serverTarget());
  await admin.query(`DEFINE NAMESPACE ${NAMESPACE};`);
  await admin.use({ namespace: NAMESPACE });
  await admin.query(`DEFINE DATABASE ${DATABASE};`);
  await admin.use({ namespace: NAMESPACE, database: DATABASE });
  await admin.query('DEFINE TABLE ops_job SCHEMALESS;');
  await admin.close();
});

/** 以 root 插入 queued 作业；每个用例只插入自己需要的作业，避免互相抢占。 */
async function seedJobs(statements: string): Promise<void> {
  const admin = new Surreal();
  try {
    await openDb(admin, serverTarget());
    await admin.query(statements);
  } finally {
    await admin.close();
  }
}

afterAll(async () => {
  if (!dir) return;
  server.kill(); await server.exited;
  rmSync(dir, { recursive: true, force: true });
});

/** 每个执行端一个独立客户端，各自 root 登录。 */
async function runnerDeps(name: string, overrides: Partial<OpsJobDeps>): Promise<{ db: Surreal; runner: OpsJobRunner }> {
  const db = new Surreal();
  await openDb(db, serverTarget());
  const base: OpsJobDeps = {
    db,
    runner: name,
    runnerOnlyCommands: new Set<string>(),
    opsCall: async () => ({ ok: true }),
    runnerOnly: async () => ({}),
    hostExec: async () => ({ exitCode: 0 }),
  };
  return { db, runner: new OpsJobRunner({ ...base, ...overrides }) };
}

/** 读回作业；按 058 result、error 均为字符串。 */
async function readJob(key: string): Promise<{ state: string; runner?: string; result?: string; error?: string }> {
  const reader = new Surreal();
  try {
    await openDb(reader, serverTarget());
    const [rows] = await reader.query<[Array<{ state: string; runner?: string; result?: string; error?: string }>]>(
      `SELECT state, runner, result, error FROM $job;`, {job:new RecordId('ops_job',key)},
    );
    return rows[0];
  } finally {
    await reader.close();
  }
}

/** 解析作业 result 的 JSON 文本。 */
function parsed(text: string | undefined): unknown {
  return JSON.parse(String(text));
}

run('两个执行端并发认领同一作业：opsCall 只调用一次，作业 done，runner 为赢家', async () => {
  await seedJobs(`CREATE ops_job:j1 CONTENT { command: 'ops_info', input: {}, actor_kind: 'agent', actor: agent:⟨agent-1⟩, task: 'task-1', state: 'queued', created_at: time::now() };`);
  const calls: string[] = [];
  const a = await runnerDeps('runner-a', { opsCall: async () => { calls.push('runner-a'); return { ok: true, by: 'a' }; } });
  const b = await runnerDeps('runner-b', { opsCall: async () => { calls.push('runner-b'); return { ok: true, by: 'b' }; } });
  try {
    await Promise.all([a.runner.drain(), b.runner.drain()]);
    expect(calls).toHaveLength(1);
    const winner = calls[0];
    const job = await readJob('j1');
    expect(job.state).toBe('done');
    expect(job.runner).toBe(winner);
    expect(typeof job.result).toBe('string');
    expect(parsed(job.result)).toEqual({ ok: true, by: winner === 'runner-a' ? 'a' : 'b' });
  } finally {
    await a.db.close();
    await b.db.close();
  }
});

run('注入失败：作业 error，错误码沿用，message 脱敏', async () => {
  // 作业 j2 的 opsCall 抛出带 code 与密钥样式字符串的错误。
  await seedJobs(`CREATE ops_job:j2 CONTENT { command: 'ops_fail', input: {}, actor_kind: 'agent', actor: 'agent-1', task: 'task-1', state: 'queued', created_at: time::now() };`);
  const runner = await runnerDeps('runner-c', {
    opsCall: async () => {
      throw Object.assign(new Error(`租约不可用 ${SECRET}`), { code: 'no_lease' });
    },
  });
  try {
    await runner.runner.drain();
    const job = await readJob('j2');
    expect(job.state).toBe('error');
    expect(job.runner).toBe('runner-c');
    expect(typeof job.error).toBe('string');
    expect(job.error?.startsWith('no_lease: ')).toBe(true);
    expect(job.error).not.toContain(SECRET);
    expect(job.error!.length).toBeLessThanOrEqual(500);
  } finally {
    await runner.db.close();
  }
});

run('host.exec 路由的返回值写入 result；非法 timeoutSec 得到 invalid', async () => {
  await seedJobs(`
    CREATE ops_job:j3 CONTENT { command: 'host.exec', input: { host: 'arm-free-1', command: 'echo hi' }, actor_kind: 'agent', actor: 'agent-1', state: 'queued', created_at: time::now() };
    CREATE ops_job:j5 CONTENT { command: 'host.exec', input: { host: 'arm-free-1', command: 'echo hi', timeoutSec: 0 }, actor_kind: 'agent', actor: 'agent-1', state: 'queued', created_at: time::now() };
  `);
  const runner = await runnerDeps('runner-d', {
    hostExec: async (input) => ({ host: input.host, exitCode: 0, stdout: 'hi\n' }),
  });
  try {
    await runner.runner.drain();
    expect(parsed((await readJob('j3')).result)).toEqual({ host: 'arm-free-1', exitCode: 0, stdout: 'hi\n' });
    const invalid = await readJob('j5');
    expect(invalid.state).toBe('error');
    expect(invalid.error?.startsWith('invalid: ')).toBe(true);
  } finally {
    await runner.db.close();
  }
});

run('D64 真实库：同轮只接一次、只生成本轮取证作业；重派同一员工后的旧作业不执行',async()=>{
  const {acceptOffer,queueDotJob} = await import('../owner-end/src/dot-round.ts');
  const now=Math.floor(Date.now()/1000), offer=crypto.randomUUID(), changed=crypto.randomUUID();
  let reads=0;
  const {db,runner}=await runnerDeps('d64-fixture',{
    opsCall:async({tool,args})=>{expect(tool).toBe('ops_origin_backup_summary');expect(args).toEqual({limit:3});reads++;return {fixture:true};}
  });
  try{
    const taskId='d64fixture', actor='dotfixture', sub='dot-fixture-sub';
    const task=new RecordId('task',taskId), emp=new RecordId('employee',actor), def=new RecordId('employee_def','chatgpt-dot-backup-summary');
    await db.query("DEFINE TABLE IF NOT EXISTS task SCHEMALESS; DEFINE TABLE IF NOT EXISTS employee SCHEMALESS; DEFINE TABLE IF NOT EXISTS employee_def SCHEMALESS;");
    await db.query("DEFINE TABLE IF NOT EXISTS route SCHEMALESS; CREATE route:⟨ops-origin-backup-summary⟩ SET enabled=true,executor_role='engineering',reviewer_role='owner',code=false,hold=false;");
    await db.query("CREATE $def SET provider='chatgpt-dot',enabled=true,max_instances=1,dot_seat=$task; CREATE $emp SET def=$def,provider='chatgpt-dot';",{def,emp,task});
    await db.query("CREATE $task SET state='doing',type='ops-origin-backup-summary',project=$project,current_employee=$actor,lease_expires_at=$end,delivery_id='d1',fence=1,dot_offer=$o;",
      {task,actor,project:new RecordId('project','surreal_ck'),end:now+600,o:{employee:actor,delivery:'d1',fence:1,nonce:offer,expires_at:now+600}});
    const read=async()=> (await db.select<Record<string,unknown>>(task))!;
    const handle=await acceptOffer(db,await read(),taskId,sub,offer,now);
    expect(await acceptOffer(db,await read(),taskId,sub,offer,now)).toBe(handle);
    const first=await queueDotJob(db,await read(),taskId,sub,handle,now,{},3,0,{});
    await runner.drain();expect((await readJob(first)).state).toBe('done');expect(reads).toBe(1);
    const blocked=await queueDotJob(db,await read(),taskId,sub,handle,now,{},3,1,{ops_origin_backup_summary:1});
    await db.query("UPDATE route:⟨ops-origin-backup-summary⟩ SET enabled=false;");
    await expect(acceptOffer(db,await read(),taskId,sub,offer,now)).rejects.toThrow();
    await expect(queueDotJob(db,await read(),taskId,sub,handle,now,{},3,2,{ops_origin_backup_summary:2})).rejects.toThrow();
    await runner.drain();expect((await readJob(blocked)).state).toBe('error');expect(reads).toBe(1);
    await db.query("UPDATE route:⟨ops-origin-backup-summary⟩ SET enabled=true;");
    const stale=await queueDotJob(db,await read(),taskId,sub,handle,now,{},3,2,{ops_origin_backup_summary:2});
    await db.query("UPDATE $task SET delivery_id='d2',fence=2,dot_offer.nonce=$changed,dot_offer.delivery='d2',dot_offer.fence=2,dot_accept=NONE;",{task,changed});
    await expect(acceptOffer(db,await read(),taskId,sub,offer,now)).rejects.toThrow();
    await runner.drain();expect((await readJob(stale)).state).toBe('error');expect(reads).toBe(1);
  }finally{await db.close();}
});

// ---- 0.13.141 会话失权恢复：真实服务器上的受控恢复与幂等条件写 ----

run('写回期间会话被 tear down（Method not allowed）时：恢复重发幂等写，作业落到 done，opsCall 只跑一次', async () => {
  await seedJobs("CREATE ops_job:recovery_lost CONTENT { command: 'ops_info', input: '{}', actor: 'agent-rec', task: 'task-rec', state: 'queued', created_at: time::now() };");
  // 执行端客户端 + 一个独立会话充当「服务器端把原会话作废」的驱动：
  // SurrealDB 无按会话 kill 的公开 SQL，这里用 VALID 的方式制造失权——直接关掉 SDK 自动重连的客户端底层 socket
  // 不可行；改为模拟生产的真实路径：会话仍连着，但已过期被服务器拒（fork 对过期会话返回 Method not allowed）。
  // 可控且真实的复现：把执行端客户端的 token 会话换成必然被拒的状态不可行（root 无过期），
  // 因此走 wrapScopeRecovery 的真实恢复链路：注入 scopeRecovery 指向真实 CompanyDatabase.writeScopeRecovery，
  // 并在第一次 done 写之前手动让底层客户端断开+重连，使旧客户端引用失效。
  const db = new Surreal();
  await openDb(db, serverTarget());
  let opsRuns = 0;
  // 恢复钩子：用「重新 openDb 到同一目标」模拟单飞重连；栅栏校验通过后才允许重发。
  let generation = 0;
  const runner = new OpsJobRunner({
    db,
    runner: 'native:recovery-fixture',
    runnerOnlyCommands: new Set<string>(),
    opsCall: async () => { opsRuns++; return { ran: opsRuns }; },
    runnerOnly: async () => ({}),
    hostExec: async () => ({ exitCode: 0 }),
    scopeRecovery: () => async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!/Method not allowed|The session has expired/i.test(message.trim())) return;
      // 真实恢复：新建客户端完成 authenticate → use → probe（openDb 完成认证与选库），换上后再放行重发。
      const replacement = new Surreal();
      await openDb(replacement, serverTarget());
      await replacement.query('RETURN true;');
      generation++;
      const client = db as unknown as { _fixtureSwap?: Surreal };
      client._fixtureSwap = replacement;
      return () => {
        if (!client._fixtureSwap || client._fixtureSwap !== replacement) throw new Error('ops write session changed');
      };
    },
  });
  // 第一次 done 写抛失权错误：用一个会话断开的客户端。先把底层连接断掉——
  // SurrealDB SDK 对断开后调用 query 会抛 transport 错误而不是 Method not allowed；
  // 精确复现生产路径用「假客户端转发」：首个 done 写转给一个未连接客户端（抛 Method not allowed 形状错误）。
  // 这里改为直接对 db 包装一层：首个 done 写抛错，触发恢复。
  const rawQuery = (db as unknown as { query: Surreal['query'] }).query.bind(db);
  let doneWrites = 0;
  (db as unknown as { query: Surreal['query'] }).query = ((sql: string, vars?: Record<string, unknown>) => {
    if (typeof sql === 'string' && sql.includes("SET state = 'done'") && ++doneWrites === 1) {
      return Promise.reject(new Error('Method not allowed'));
    }
    return rawQuery(sql, vars);
  }) as unknown as Surreal['query'];
  try {
    expect(await runner.drain()).toBe(1);
    expect(opsRuns).toBe(1); // 副作用只执行一次
    expect(doneWrites).toBe(2); // 失败一次 + 恢复后重发一次
    const job = await readJob('recovery_lost');
    expect(job.state).toBe('done');
    expect(JSON.parse(String(job.result))).toEqual({ ran: 1 });
  } finally {
    await db.close();
  }
});
