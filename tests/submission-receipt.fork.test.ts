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
import { coordinatorApi } from '../src/coordinator-api.ts';
import { issueCoordPrincipal, parseCoordIssue } from '../src/coordinator.ts';
import type { LeaseProof } from '../src/contracts.ts';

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
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sck-submission-fork-')));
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
  type: 'submission-fixture', title, context: '验证交卷暂存、入审与中断交接的界线', idempotencyKey: crypto.randomUUID(),
} as never);

const instanceFor = async (role: 'engineering' | 'qa', label: string) => {
  await wf.upsertDef(`fixture-${label}`, { role, provider: 'claude', model: 'fixture' });
  const def = (await wf.defs()).find(entry => entry.id === `fixture-${label}`)!;
  const inst = await wf.spawnInst(def);
  const pool = new SidecarPool({ runDir: join(dir, label, 'comm'), core, workforce: wf, managedLifecycle: true });
  pools.push(pool);
  pool.env(inst); inst.paseoAgentId = label; pool.bindAgent(inst.id, label);
  return { inst, pool };
};

const auditCount = async (taskId: string, action: string) => {
  const [rows] = await db.db.query<[Array<{ n?: number }>]>(
    'SELECT count() AS n FROM audit WHERE task = $task AND action = $action GROUP ALL;',
    { task: new RecordId('task', taskId), action });
  return rows?.[0]?.n ?? 0;
};

const SUBMIT_SUMMARY = '工作结果：完成\n实现已落地：交卷暂存与入审的界线在隔离 fork 上跑通，正常结束恰好一次入审。';

run('受管轮次：交卷只是暂存，结束本轮后恰好一次入审（真实客户端）', async () => {
  const task = await newTask('交卷回执：正常结束');
  const { inst, pool } = await instanceFor('engineering', 'eng-normal');
  await pool.claim(inst, { id: task.id } as never);
  const client = spawnClient(pool.env(inst));

  const submitted = await client.call('task_submit', { taskId: task.id, summary: SUBMIT_SUMMARY, sha: 'a'.repeat(40) });
  expect(submitted.submission.state).toBe('staged');
  expect(submitted.submission.label).toBe('仅暂存，结束本轮后送审');
  expect(submitted.submission.checkpointRecorded).toBe(true);
  // 工具返回 ok 不是入审：权威审计里此时还没有 submit。
  expect(await auditCount(task.id, 'submit')).toBe(0);
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);

  // 交卷后继续工作：同一个只读入口看见的是「仅暂存」。
  const context = await client.call('task_context', { taskId: task.id });
  expect(context.tasks[0].submission.state).toBe('staged');
  expect(context.tasks[0].submission.label).toBe('仅暂存，结束本轮后送审');
  expect(context.tasks[0].submission.current.delivery).toBe(submitted.submission.delivery);

  // 正常结束：执行端在轮次收尾时送审。
  await pool.turnStarted('eng-normal', 'turn-normal');
  await pool.settleExecution({
    agent: { id: 'eng-normal' }, turnId: 'turn-normal', outcome: { kind: 'completed' },
    timeline: [{ type: 'assistant_message', text: SUBMIT_SUMMARY }],
  });
  expect(await auditCount(task.id, 'submit')).toBe(1);
  const view = await core.contextView(owner, { taskId: task.id });
  const receipt = (view.tasks?.[0] as { submission: { state: string; label: string } }).submission;
  expect(receipt.state).toBe('submitted');
  expect(receipt.label).toBe('已入审');
  client.stop();
});

run('取消接班：新持有人只读核实旧轮，旧轮未见权威动作时明确未知（真实客户端与协调席）', async () => {
  const task = await newTask('交卷回执：取消后接班');
  const first = await instanceFor('engineering', 'eng-first');
  await first.pool.claim(first.inst, { id: task.id } as never);
  const firstClient = spawnClient(first.pool.env(first.inst));
  const submitted = await firstClient.call('task_submit', { taskId: task.id, summary: SUBMIT_SUMMARY, sha: 'b'.repeat(40) });
  expect(submitted.submission.state).toBe('staged');
  const oldDelivery = submitted.submission.delivery;
  const oldFence = submitted.submission.fence;
  expect(oldDelivery).toBeTruthy();

  // 调度回收：旧轮被撤销，任务回到可领状态（本案的现场：旧轮被取消，未见审计 submit）。
  await wf.revokeLease(task.id, first.inst.id, '超过 90 分钟没有工作进度', '运行端已确认停止，继续原任务。');
  expect(await auditCount(task.id, 'submit')).toBe(0);

  const second = await instanceFor('engineering', 'eng-second');
  await second.pool.claim(second.inst, { id: task.id } as never);
  const secondClient = spawnClient(second.pool.env(second.inst));

  // 新持有人通过同一个只读入口看见旧轮：可辨、明确未知，且边界分明。
  const context = await secondClient.call('task_context', { taskId: task.id });
  const submission = context.tasks[0].submission;
  expect(submission.state).toBe('interrupted');
  expect(submission.label).toBe('中断待核实/未入审');
  expect(submission.deliveryId).not.toBe(oldDelivery);
  expect(submission.fence).toBeGreaterThan(oldFence);
  expect(submission.history[0].delivery).toBe(oldDelivery);
  expect(submission.history[0].boundary).toBe('previous');
  expect(submission.history[0].state).toBe('interrupted');
  expect(submission.history[0].summaryDigest).toBeTruthy();
  expect(submission.history[0].summaryExcerpt).toContain('交卷暂存');
  expect(submission.note).toContain('不得据此自动接纳');
  expect(await auditCount(task.id, 'submit')).toBe(0);

  // 协调席的既有只读入口同样看见三态与边界。
  const { principal } = await issueCoordPrincipal(db.db, parseCoordIssue({
    sub: 'fixture-coord', label: '夹具协调席', tasks: [task.id], capabilities: ['read'], ttlDays: 1,
  }), { now: new Date(), issuedBy: 'owner' });
  const coordView = await coordinatorApi(db.db, { command: 'coord.task', taskId: task.id }, principal, new Date()) as any;
  expect(coordView.submission.state).toBe('interrupted');
  expect(coordView.submission.label).toBe('中断待核实/未入审');
  expect(coordView.submission.history[0].delivery).toBe(oldDelivery);

  // 未送达的催办草稿不算送达：它不改变交卷状态，也不替旧轮入审。
  await db.db.query(
    `CREATE $msg CONTENT { task: $task, step: 'execute', role: $role, body: '请尽快提交结论', state: 'draft', hold: false, created_at: time::now() };`,
    { task: new RecordId('task', task.id), role: 'engineering', msg: new RecordId('outbound_message', crypto.randomUUID()) });
  const afterNudge = await secondClient.call('task_context', { taskId: task.id });
  expect(afterNudge.tasks[0].submission.state).toBe('interrupted');
  expect(await auditCount(task.id, 'submit')).toBe(0);

  // 新持有人自己的交卷不被旧轮覆盖：新成果落新投递，旧轮仍留在历史里。
  const resubmitted = await secondClient.call('task_submit', { taskId: task.id, summary: '工作结果：完成\n已核实旧轮未入审，重新交卷。', sha: 'c'.repeat(40) });
  expect(resubmitted.submission.state).toBe('staged');
  expect(resubmitted.submission.delivery).not.toBe(oldDelivery);
  const afterResubmit = await secondClient.call('task_context', { taskId: task.id });
  expect(afterResubmit.tasks[0].submission.state).toBe('staged');
  expect(afterResubmit.tasks[0].submission.history[0].delivery).toBe(oldDelivery);
  expect(await auditCount(task.id, 'submit_staged')).toBe(2);

  firstClient.stop(); secondClient.stop();
});

run('围栏与权限：旧轮、跨任务与无权限的暂存一律被拒，不覆盖新成果', async () => {
  const task = await newTask('交卷回执：围栏与权限');
  const other = await newTask('交卷回执：另一件事');
  const holder = await instanceFor('engineering', 'eng-fence');
  const credential = await wf.rotate(holder.inst.id);
  const claim = await core.claim(credential, task.id);
  const proof: LeaseProof = {
    taskId: task.id, deliveryId: claim.deliveryId, fence: claim.fence, expectedVersion: claim.task.version,
  };

  // 本人围栏内：暂存成立。
  const staged = await core.stageSubmission!(credential, proof, { text: SUBMIT_SUMMARY, sha: 'd'.repeat(40) });
  expect(staged.state).toBe('staged');
  expect(staged.delivery).toBe(claim.deliveryId);
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);

  // 同一投递重复暂存同一份结论：不另起一行，旧成果不被覆盖。
  await core.stageSubmission!(credential, proof, { text: SUBMIT_SUMMARY, sha: 'd'.repeat(40) });
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);

  // 旧轮被回收，新 fence 上手：旧轮的暂存被拒。
  await wf.revokeLease(task.id, holder.inst.id, '超过 90 分钟没有工作进度', '运行端已确认停止，继续原任务。');
  const successor = await instanceFor('engineering', 'eng-successor');
  const successorCredential = await wf.rotate(successor.inst.id);
  const successorClaim = await core.claim(successorCredential, task.id);
  expect(successorClaim.fence).toBeGreaterThan(claim.fence);
  await expect(core.stageSubmission!(credential, proof, { text: SUBMIT_SUMMARY })).rejects.toThrow();
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);

  // 跨任务：拿着别处的租约证明不能给另一件事落检查点。
  await expect(core.stageSubmission!(credential, { ...proof, taskId: other.id }, { text: SUBMIT_SUMMARY })).rejects.toThrow();
  expect(await auditCount(other.id, 'submit_staged')).toBe(0);

  // 无权限：复核岗不能替执行岗暂存交卷。
  const reviewer = await instanceFor('qa', 'qa-fence');
  const reviewerCredential = await wf.rotate(reviewer.inst.id);
  await expect(core.stageSubmission!(reviewerCredential, {
    taskId: task.id, deliveryId: successorClaim.deliveryId, fence: successorClaim.fence, expectedVersion: successorClaim.task.version,
  }, { text: SUBMIT_SUMMARY })).rejects.toThrow();
  expect(await auditCount(task.id, 'submit_staged')).toBe(1);
});
