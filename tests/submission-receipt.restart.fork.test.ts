import { afterAll, beforeAll, expect, test, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { RecordId } from 'surrealdb';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompanyDatabase } from '../src/database.ts';
import { SurrealCompanyCore } from '../src/core.ts';
import { LocalEnrollmentAdmin } from '../src/enrollment.ts';
import { Workforce } from '../src/workforce.ts';
import { SidecarPool } from '../src/runner/sidecar.ts';
import { saveRoute } from '../src/routes.ts';
import type { CompanyCore, LeaseProof } from '../src/contracts.ts';

setDefaultTimeout(120000);
const run = process.env.RUN_SCK_CLOUD_RUNNER_TESTS === '1' ? test : test.skip;
const repoRoot = join(import.meta.dir, '..');

let dir: string, server: ReturnType<typeof Bun.spawn>, db: CompanyDatabase, core: SurrealCompanyCore, owner: string, wf: Workforce;
const pools: SidecarPool[] = [];

/** 真实员工客户端：`sck mcp` 的 stdio JSON-RPC，走 comm 目录到 sidecar，与线上同一路径。 */
interface Client { call(name: string, args: Record<string, unknown>): Promise<any>; stop(): void; }
const spawnClient = (env: Record<string, string>): Client => {
  const proc = Bun.spawn([process.execPath, join(repoRoot, 'src/sck-cli.ts'), 'mcp'], {
    cwd: repoRoot, env: { ...process.env, ...env }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  const pending = new Map<number, (message: any) => void>();
  let nextId = 1;
  let buffer = '';
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { continue; }
        const resolve = pending.get(message.id);
        if (resolve) { pending.delete(message.id); resolve(message); }
      }
    }
  })();
  const request = (method: string, params?: unknown) => new Promise<any>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const reply = await request('tools/call', { name, arguments: args });
      return reply.result?.structuredContent ?? reply.error ?? { ok: false, code: 'no_reply' };
    },
    stop: () => { try { proc.kill(); } catch { /* already gone */ } },
  };
};

beforeAll(async () => {
  if (process.env.RUN_SCK_CLOUD_RUNNER_TESTS !== '1') return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-submission-restart-')));
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
  const port = probe.port!; probe.stop(true);
  server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', 'fixture', '--log', 'error', `rocksdb:${dir}/db`], { stdout: 'ignore', stderr: 'ignore' });
  for (let i = 0; i < 160; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* not up yet */ } await Bun.sleep(25); }
  db = new CompanyDatabase({ url: `ws://127.0.0.1:${port}/rpc`, namespace: 'submission', database: 'fixture', rootUser: 'root', rootPassword: 'fixture' });
  await db.connect(); await db.bootstrap(); core = new SurrealCompanyCore(db); wf = new Workforce(db);
  owner = await new LocalEnrollmentAdmin(db).enroll('owner', 'owner', ['manage', 'execute', 'review']);
  await saveRoute(db.db, { type: 'submission-fixture', label: 'submission', executor_role: 'engineering', reviewer_role: 'qa', code: false, hold: false, enabled: true }, 'fixture');
});
afterAll(async () => {
  for (const pool of pools) pool.close();
  if (db) await db.close();
  if (server) { server.kill(); await server.exited; }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const newTask = async (title: string) => core.createTask(owner, {
  type: 'submission-fixture', title, context: '验证交卷暂存、重启幂等与回执丢失重试的界线', idempotencyKey: crypto.randomUUID(),
} as never);

/** 一个员工实例与它的受管 runner；runDir 固定，重启后的新 runner 复用同一目录。 */
const instanceFor = async (role: 'engineering' | 'qa', label: string, poolCore: CompanyCore = core) => {
  await wf.upsertDef(`fixture-${label}`, { role, provider: 'claude', model: 'fixture' });
  const def = (await wf.defs()).find(entry => entry.id === `fixture-${label}`)!;
  const inst = await wf.spawnInst(def);
  const runDir = join(dir, label, 'comm');
  const pool = new SidecarPool({ runDir, core: poolCore, workforce: wf, managedLifecycle: true });
  pools.push(pool);
  pool.env(inst); inst.paseoAgentId = label; pool.bindAgent(inst.id, label);
  return { inst, pool, runDir, label };
};

/** 执行端重启：同一个 runDir 上换一个 runner 实例，租约仍在服务端，adopt 重建本地租约。 */
const restartRunner = async (inst: any, label: string, runDir: string, poolCore: CompanyCore = core) => {
  const pool = new SidecarPool({ runDir, core: poolCore, workforce: wf, managedLifecycle: true });
  pools.push(pool);
  // 新进程里没有旧绑定：先按全新实例启动通道，再把 agent 绑定回去。
  const bound = inst.paseoAgentId; inst.paseoAgentId = undefined;
  pool.env(inst); inst.paseoAgentId = bound;
  pool.bindAgent(inst.id, label);
  await pool.adopt([inst]);
  return pool;
};

const auditCount = async (taskId: string, action: string) => {
  const [rows] = await db.db.query<[Array<{ n?: number }>]>(
    'SELECT count() AS n FROM audit WHERE task = $task AND action = $action GROUP ALL;',
    { task: new RecordId('task', taskId), action });
  return rows?.[0]?.n ?? 0;
};

const SUBMIT_SUMMARY = '工作结果：完成\n实现已落地：交卷暂存与入审的界线在隔离 fork 上跑通，正常结束恰好一次入审。';

run('未操作即未提交：什么都没交时只读入口说没有交卷记录，权威审计里没有 submit', async () => {
  const task = await newTask('交卷回执：未操作');
  const { inst, pool } = await instanceFor('engineering', 'eng-none');
  await pool.claim(inst, { id: task.id } as never);
  const client = spawnClient(pool.env(inst));

  const context = await client.call('task_context', { taskId: task.id });
  expect(context.tasks[0].submission.state).toBe('none');
  expect(context.tasks[0].submission.label).toBe('本轮暂无交卷记录');
  expect(context.tasks[0].submission.current).toBeUndefined();
  expect(await auditCount(task.id, 'submit')).toBe(0);
  expect(await auditCount(task.id, 'submit_staged')).toBe(0);
  client.stop();
});

run('同租约重启只正式交卷一次：重启前后是同一投递，入审恰好一次，重放不再送审', async () => {
  const task = await newTask('交卷回执：同租约重启');
  const { inst, pool, runDir, label } = await instanceFor('engineering', 'eng-restart');
  const claim = await pool.claim(inst, { id: task.id } as never);
  expect(claim).toBeTruthy();
  const client = spawnClient(pool.env(inst));

  // 交卷只是暂存：权威审计此刻没有 submit。
  const submitted = await client.call('task_submit', { taskId: task.id, summary: SUBMIT_SUMMARY, sha: 'e'.repeat(40) });
  expect(submitted.submission.state).toBe('staged');
  expect(submitted.submission.label).toBe('仅暂存，结束本轮后送审');
  expect(await auditCount(task.id, 'submit')).toBe(0);
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);
  const delivery = claim!.deliveryId;

  // 执行端重启：本地状态没了，服务端租约还在——同租约，不是新投递。
  pool.close();
  const restarted = await restartRunner(inst, label, runDir);
  expect(restarted.holdsLease(inst.id, task.id, delivery)).toBe(true);
  const taskRow = await db.db.select<any>(new RecordId('task', task.id));
  expect(taskRow?.delivery_id).toBe(delivery);

  // 重启后收尾：正式交卷恰好一次。
  await restarted.turnStarted(label, 'turn-restart');
  await restarted.settleExecution({
    agent: { id: label }, turnId: 'turn-restart', outcome: { kind: 'completed' },
    timeline: [{ type: 'assistant_message', text: SUBMIT_SUMMARY }],
  });
  expect(await auditCount(task.id, 'submit')).toBe(1);

  // 再重启一次：旧轮已经入审，不能重放、不能自动点通过。
  restarted.close();
  const again = await restartRunner(inst, label, runDir);
  await again.turnStarted(label, 'turn-restart');
  const replay = await again.settleExecution({
    agent: { id: label }, turnId: 'turn-restart', outcome: { kind: 'completed' },
    timeline: [{ type: 'assistant_message', text: SUBMIT_SUMMARY }],
  });
  // 已收尾的轮次只回报「已收下」，不会再写一次权威动作。
  expect(['ingested', 'no_claim']).toContain(replay?.status ?? 'none');
  expect(await auditCount(task.id, 'submit')).toBe(1);
  expect(await auditCount(task.id, 'accept')).toBe(0);
  client.stop();
});

run('正式写入后回执丢失：重试回原回执，权威审计里 submit 仍然只有一条', async () => {
  const task = await newTask('交卷回执：回执丢失');
  // 传输层在写入提交之后丢掉了回执：第一次 submit 真的提交了，随后抛一个没有 code 的错误。
  let lost = false;
  const lossy = new Proxy(core, {
    get(target, prop) {
      if (prop === 'submit') return async (...args: unknown[]) => {
        const out = await (target.submit as (...a: unknown[]) => unknown)(...args);
        if (!lost) { lost = true; throw new Error('transport lost after the write committed'); }
        return out;
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as CompanyCore;

  const { inst, pool } = await instanceFor('engineering', 'eng-lost', lossy);
  await pool.claim(inst, { id: task.id } as never);
  const client = spawnClient(pool.env(inst));
  const submitted = await client.call('task_submit', { taskId: task.id, summary: SUBMIT_SUMMARY, sha: 'f'.repeat(40) });
  expect(submitted.submission.state).toBe('staged');

  await pool.turnStarted('eng-lost', 'turn-lost');
  await pool.settleExecution({
    agent: { id: 'eng-lost' }, turnId: 'turn-lost', outcome: { kind: 'completed' },
    timeline: [{ type: 'assistant_message', text: SUBMIT_SUMMARY }],
  });
  expect(lost).toBe(true);
  // 写入只发生一次：重试拿回的是原回执，没有第二条权威动作。
  expect(await auditCount(task.id, 'submit')).toBe(1);
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);

  const view = await core.contextView(owner, { taskId: task.id });
  const receipt = (view.tasks?.[0] as { submission: { state: string; label: string } }).submission;
  expect(receipt.state).toBe('submitted');
  expect(receipt.label).toBe('已入审');
  client.stop();
});

run('替换租约前保存只读交接产物：旧租约不可提交，交接产物留在任务里可核实', async () => {
  const task = await newTask('交卷回执：旧租约不可提交');
  const { inst, pool } = await instanceFor('engineering', 'eng-old');
  const claim = await pool.claim(inst, { id: task.id } as never);
  const proof: LeaseProof = {
    taskId: task.id, deliveryId: claim!.deliveryId, fence: claim!.fence, expectedVersion: claim!.task.version,
  };
  const client = spawnClient(pool.env(inst));
  const submitted = await client.call('task_submit', { taskId: task.id, summary: SUBMIT_SUMMARY, sha: '1'.repeat(40) });
  expect(submitted.submission.state).toBe('staged');
  const oldDelivery = submitted.submission.delivery;
  // 客户端这一路用完再换凭证：换发后旧凭证失效，直接调 core 用新凭证。
  const credential = await wf.rotate(inst.id);

  // 替换租约：调度回收旧轮。
  await wf.revokeLease(task.id, inst.id, '超过 90 分钟没有工作进度', '运行端已确认停止，继续原任务。');

  // 旧租约不可提交，也不可再落暂存检查点。
  await expect(core.submit(credential, proof, { text: SUBMIT_SUMMARY, idempotencyKey: 'old-lease-submit' })).rejects.toThrow();
  await expect(core.stageSubmission!(credential, proof, { text: SUBMIT_SUMMARY })).rejects.toThrow();
  expect(await auditCount(task.id, 'submit')).toBe(0);
  expect(await auditCount(task.id, 'accept')).toBe(0);

  // 交接产物留在任务里：新持有人只读核实旧轮交到哪一步。
  const successor = await instanceFor('engineering', 'eng-new');
  await successor.pool.claim(successor.inst, { id: task.id } as never);
  const successorClient = spawnClient(successor.pool.env(successor.inst));
  const context = await successorClient.call('task_context', { taskId: task.id });
  const submission = context.tasks[0].submission;
  expect(submission.state).toBe('interrupted');
  expect(submission.label).toBe('中断待核实/未入审');
  expect(submission.history[0].delivery).toBe(oldDelivery);
  expect(submission.history[0].summaryDigest).toBeTruthy();
  expect(submission.note).toContain('不得据此自动接纳');
  client.stop(); successorClient.stop();
});
