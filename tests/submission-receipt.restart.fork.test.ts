import { dirname } from 'node:path';
import { ManagedSubmissionReportSnapshots, type ManagedReportSlot } from '../src/runner/managed-submission-reports.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { SELF_TEST_REPORT_FILE } from '../src/self-test.ts';
import { privateSubmissionReportReader } from '../src/submission-report-registration-files.ts';
import type { SubmissionReportScope } from '../src/submission-report-registration.ts';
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


const receiptHead='441d462dde05ada2aeadc7085c317ceba2087eac';
const claimedReportText='工作结果：完成\n这是真实临时 MCP 客户端交卷；合成自报哈希不是可信凭据：'+'e'.repeat(64);
const receiptHash=(text:string)=>createHash('sha256').update(text).digest('hex');

async function receiptRegistryFixture(tag:string, verifiedHead=true) {
  const schema=readFileSync(join(repoRoot,'tests','fixtures','submission-report-receipt-preview.surql'),'utf8');
  await db.db.query(schema);
  const root=join(dir,'private-receipt-'+tag);
  mkdirSync(root,{recursive:true,mode:0o700});
  const reader=privateSubmissionReportReader(root);
  const observedScopes:SubmissionReportScope[]=[];
  const product=new SurrealCompanyCore(db,{
    submitCheck:async()=>verifiedHead ? {head:receiptHead} : undefined,
    submissionReportReader:async (scope:SubmissionReportScope)=>{
      observedScopes.push(scope);return reader(scope);
    },
  });
  const submissions:Array<Parameters<SurrealCompanyCore['submit']>>=[];
  const stageCalls:Array<Parameters<SurrealCompanyCore['stageSubmission']>>=[];
  const instrumented=new Proxy(product,{get(target,key){
    if(key==='submit')return async (...args:Parameters<SurrealCompanyCore['submit']>)=>{
      submissions.push([args[0],{...args[1]},{...args[2]}]);return target.submit(...args);
    };
    if(key==='stageSubmission')return async (...args:Parameters<SurrealCompanyCore['stageSubmission']>)=>{
      stageCalls.push([args[0],{...args[1]},{...args[2]}]);return target.stageSubmission(...args);
    };
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }}) as unknown as CompanyCore;
  return {root,product,instrumented,observedScopes,submissions,stageCalls};
}
type ReceiptFixture=Awaited<ReturnType<typeof receiptRegistryFixture>>;
type PrivateReceiptRow={id:RecordId;project:RecordId;task:RecordId;delivery:string;fence:number;submit_audit:RecordId;
  task_version:number;code_sha:string;report_sha256:string;verified_files:number;source:string;at:unknown};

const receiptsFor=async(taskId:string)=>(await db.db.query<[PrivateReceiptRow[]]>(
  'SELECT * FROM submission_report_receipt WHERE task=$task;', {task:new RecordId('task',taskId)}))[0]??[];
const officialFor=async(taskId:string)=>(await db.db.query<[Array<{id:RecordId;delivery:string;version:number}>]>(
  "SELECT id, delivery, version FROM audit WHERE task=$task AND action='submit';", {task:new RecordId('task',taskId)}))[0]??[];

async function receiptTask(fixture:ReceiptFixture, label:string, projectId='receipt-fixture-a'){
  const task=await newTask('合成私有登记 '+label);
  await db.db.query('UPDATE $task SET project=$p;', {task:new RecordId('task',task.id),p:new RecordId('project',projectId)});
  const slot=await instanceFor('engineering',label,fixture.instrumented);
  const claim=await slot.pool.claim(slot.inst,{id:task.id} as never);
  expect(claim?.deliveryId).toBeTruthy();
  const scope:SubmissionReportScope={projectId,taskId:task.id,deliveryId:claim!.deliveryId,fence:claim!.fence!,codeSha:receiptHead};
  const client=spawnClient(slot.pool.env(slot.inst));
  return {...slot,scope,client};
}
function prepareSnapshot(root:string, scope:SubmissionReportScope, contents='合成原件有效', tamper=false) {
  const destination=join(root,scope.projectId,scope.taskId,scope.deliveryId,String(scope.fence));
  mkdirSync(destination,{recursive:true,mode:0o700});
  const report=JSON.stringify({
    schema:'self-test-report/v1',taskId:scope.taskId,targetSha:scope.codeSha,targetVersion:'receipt-fixture-not-release',
    environment:{name:'隔离 SDK 工作台',client:'cli',entry:'公开工具证据的合成运行'},
    startedAt:'2026-12-18T15:30:00Z',finishedAt:'2026-12-18T15:30:05Z',
    steps:[{id:'S1',acId:'AC-SYNTHETIC',operation:'读取合成制品',expected:'存在',actual:'存在',result:'pass',evidence:['output.txt']}],
    unfinished:[],evidence:[{path:'output.txt',sha256:receiptHash(contents),capturedAt:'2026-12-18T15:30:04Z'}],
    summary:{total:1,passed:1,failed:0,notRun:0},rollback:'仅临时云环境，没有生产更改。',
  });
  writeFileSync(join(destination,'output.txt'),tamper?contents+' 不一致':contents,{mode:0o600});
  writeFileSync(join(destination,SELF_TEST_REPORT_FILE),report,{mode:0o600});
  return {reportSha:receiptHash(report)};
}
const stageReceipt=async({client,scope}:Awaited<ReturnType<typeof receiptTask>>) => {
  const staged=await client.call('task_submit',{taskId:scope.taskId,summary:claimedReportText,sha:receiptHead});
  expect(staged.submission).toMatchObject({state:'staged',checkpointRecorded:true,delivery:scope.deliveryId});
  expect(await officialFor(scope.taskId)).toHaveLength(0);
  expect(await receiptsFor(scope.taskId)).toHaveLength(0);
};
const settleReceipt=async (slot:Awaited<ReturnType<typeof receiptTask>>) => {
  await slot.pool.turnStarted(slot.label,'current-report-turn');
  await slot.pool.settleExecution({agent:{id:slot.label},turnId:'current-report-turn',outcome:{kind:'completed'},
    timeline:[{type:'assistant_message',text:claimedReportText}]});
  const audit=await officialFor(slot.scope.taskId);
  expect(audit).toHaveLength(1);
  expect(audit[0]?.delivery).toBe(slot.scope.deliveryId);
  return audit[0]!;
};

run('不可变报告登记：正式送审原子绑定本轮原件与审计，幂等且不开放内容', async ()=>{
  const f=await receiptRegistryFixture('positive');
  const active=await receiptTask(f,'receipt-positive');
  const expected=prepareSnapshot(f.root,active.scope).reportSha;
  try {
    await stageReceipt(active);
    expect(f.observedScopes).toHaveLength(0);
    const authority=await settleReceipt(active);
    const rows=await receiptsFor(active.scope.taskId);
    console.info('[REPORT_REGISTRY_POSITIVE]',JSON.stringify({authoritative:1,rows:rows.length,scopedReads:f.observedScopes.length}));
    expect(rows).toHaveLength(1);
    const receipt=rows[0]!;
    expect(f.observedScopes).toEqual([active.scope]);
    expect(receipt).toMatchObject({project:new RecordId('project',active.scope.projectId),
      task:new RecordId('task',active.scope.taskId),delivery:active.scope.deliveryId,fence:active.scope.fence,
      submit_audit:authority.id,task_version:authority.version,code_sha:receiptHead,report_sha256:expected,
      verified_files:1,source:'private-delivery-snapshot-v1'});
    expect(String(receipt.id.id)).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(receipt)).not.toContain(f.root);
    expect(JSON.stringify(receipt)).not.toContain('output.txt');
    expect(receipt.report_sha256).not.toBe('e'.repeat(64));

    // Both the original retry and a mutation of the old local file must leave the existing receipt unchanged.
    const changed=prepareSnapshot(f.root,active.scope,'同名文件后来被替换').reportSha;
    expect(changed).not.toBe(expected);
    const realRequest=f.submissions[0]!;
    expect((await f.product.submit(...realRequest)).state).toBe('review');
    expect(f.observedScopes).toHaveLength(1);
    await expect(f.product.submit(realRequest[0],realRequest[1],{...realRequest[2],idempotencyKey:'fixture-changed-request'})).rejects.toThrow();
    const write=await db.db.query("UPDATE $receipt SET report_sha256=$replacement;",{receipt:receipt.id,replacement:changed}).responses();
    expect(write.some(r=>!r.success) || (await receiptsFor(active.scope.taskId))[0]?.report_sha256===expected).toBe(true);
    const [same]=await receiptsFor(active.scope.taskId);
    expect(String(same?.id)).toBe(String(receipt.id));
    expect(same?.report_sha256).toBe(expected);
    expect(await receiptsFor(active.scope.taskId)).toHaveLength(1);
    expect(await officialFor(active.scope.taskId)).toHaveLength(1);
    expect(await auditCount(active.scope.taskId,'accept')).toBe(0);
    console.info('[REPORT_REGISTRY_REPLAY]',JSON.stringify({sameOpaqueId:true,submitAuditCount:1,
      hashChangedByRewritingFixtureFile:changed!==expected,persistedHashUnchanged:true,accepted:0}));
  }finally{active.client.stop();}
},30000);

run('不可变报告登记：未验证、旧轮、不同项目、无文件、无可信代码头均不登记', async ()=>{
  const f=await receiptRegistryFixture('negative');
  const readyFor=['missing','old-delivery','other-project','hash-mismatch','wrong-head','size-limit'];
  const seen:string[]=[];
  for(const cause of readyFor){
    const current=await receiptTask(f,'receipt-neg-'+cause);
    try{
      if(cause==='old-delivery')prepareSnapshot(f.root,{...current.scope,deliveryId:'expired-fixture-delivery'});
      if(cause==='other-project')prepareSnapshot(f.root,{...current.scope,projectId:'receipt-fixture-b'});
      if(cause==='hash-mismatch')prepareSnapshot(f.root,current.scope,'预期附件',true);
      if(cause==='wrong-head')prepareSnapshot(f.root,{...current.scope,codeSha:'a'.repeat(40)});
      if(cause==='size-limit'){
        prepareSnapshot(f.root,current.scope);
        const s=current.scope;
        writeFileSync(join(f.root,s.projectId,s.taskId,s.deliveryId,String(s.fence),SELF_TEST_REPORT_FILE),'X'.repeat(65537));
      }
      await stageReceipt(current);
      await settleReceipt(current);
      expect(await receiptsFor(current.scope.taskId)).toEqual([]);
      expect(await auditCount(current.scope.taskId,'accept')).toBe(0);
      seen.push(cause);
    }finally{current.client.stop();}
  }
  const declaredOnly=await receiptRegistryFixture('unverified-code',false);
  const legacy=await receiptTask(declaredOnly,'receipt-no-verified-head');
  try{
    prepareSnapshot(declaredOnly.root,legacy.scope);
    await stageReceipt(legacy);
    await settleReceipt(legacy);
    expect(declaredOnly.observedScopes).toEqual([]);
    expect(await receiptsFor(legacy.scope.taskId)).toEqual([]);
    seen.push('client-declared-code-only');
  }finally{legacy.client.stop();}
  console.info('[REPORT_REGISTRY_DENIED]',JSON.stringify({noReceiptFor:seen,clientTextDigestIgnored:true,submissionsStillRequireIndependentQA:true}));
},45000);


run('不可变报告登记：注册失败时权威送审也回滚，原请求重试后只落一次', async ()=>{
  const f=await receiptRegistryFixture('rollback');
  const work=await receiptTask(f,'receipt-atomic-failure');
  const expected=prepareSnapshot(f.root,work.scope).reportSha;
  const taskRecord=new RecordId('task',work.scope.taskId);
  try {
    await stageReceipt(work);
    const [cred,proof]=f.stageCalls[0]!;
    const submit={text:claimedReportText,sha:receiptHead,idempotencyKey:'fixture-report-submit-retry'};
    // The trusted read side never starts for a stale round or a different task.
    await expect(f.product.submit(cred,{...proof,deliveryId:'stale-fixture-delivery'},submit)).rejects.toThrow();
    await expect(f.product.submit(cred,{...proof,taskId:(await newTask('另一个合成项目作用域')).id},submit)).rejects.toThrow();
    expect(f.observedScopes).toHaveLength(0);
    await db.db.query("DEFINE EVENT receipt_fixture_fault ON TABLE submission_report_receipt WHEN $event = 'CREATE' THEN { THROW 'synthetic receipt write failure'; };");
    try {
      await expect(f.product.submit(cred,proof,submit)).rejects.toThrow();
      expect(f.observedScopes).toEqual([work.scope]);
      expect(await officialFor(work.scope.taskId)).toHaveLength(0);
      expect(await receiptsFor(work.scope.taskId)).toHaveLength(0);
      expect(await db.db.select(taskRecord)).toMatchObject({state:'doing',delivery_id:work.scope.deliveryId});
    }finally{await db.db.query('REMOVE EVENT receipt_fixture_fault ON TABLE submission_report_receipt;');}
    expect((await f.product.submit(cred,proof,submit)).state).toBe('review');
    const [ledger]=await officialFor(work.scope.taskId);
    const [row]=await receiptsFor(work.scope.taskId);
    expect(String(row?.submit_audit)).toBe(String(ledger?.id));
    expect(row?.report_sha256).toBe(expected);
    expect(await receiptsFor(work.scope.taskId)).toHaveLength(1);
    expect(await officialFor(work.scope.taskId)).toHaveLength(1);
    console.info('[REPORT_REGISTRY_ATOMIC]',JSON.stringify({invalidReadCalls:0,writeFailureReceiptRows:0,
      writeFailureSubmitAudits:0,stateAfterFailure:'doing',retryReceiptRows:1,retrySubmitAudits:1}));
  }finally{work.client.stop();}
},30000);


async function managedSnapshotFixture(label:string, breakFreeze=false) {
  await db.db.query(readFileSync(join(repoRoot,'tests','fixtures','submission-report-receipt-preview.surql'),'utf8'));
  const commRoot=join(dir,label,'comm'), privateRoot=join(dir,label,'private-state');
  const notices: string[]=[];
  const config={commRoot,privateRoot,notice:(n:string)=>{notices.push(n);}};
  const manager=new ManagedSubmissionReportSnapshots({...config,...(breakFreeze ? {
    publish:async()=>{throw Object.assign(new Error('local fixture publish error'),{code:'EIO'});},
    discardUnpublished:async()=>{throw Object.assign(new Error('local fixture cleanup error'),{code:'EACCES'});},
  } : {})});
  const program=new SurrealCompanyCore(db,{submitCheck:async()=>({head:receiptHead}),submissionReportReader:manager.readForSubmit});
  const pool=new SidecarPool({core:program,workforce:wf,runDir:commRoot,managedLifecycle:true,managedSubmissionReports:manager});
  pools.push(pool);
  const task=await newTask('合成受管报告 '+label);
  const projectId='managed-report-project';
  await db.db.query('UPDATE $task SET project=$project;', {task:new RecordId('task',task.id),project:new RecordId('project',projectId)});
  const claim=async(name:string)=>{
    await wf.upsertDef('fixture-'+name,{role:'engineering',provider:'claude',model:'fixture'});
    const def=(await wf.defs()).find(d=>d.id==='fixture-'+name)!;
    const employee=await wf.spawnInst(def);
    const employeeEnv=pool.env(employee);
    employee.paseoAgentId=name;pool.bindAgent(employee.id,name);
    const lease=await pool.claim(employee,{id:task.id} as never);
    expect(lease?.deliveryId).toBeTruthy();
    return { employee, label:name, client:spawnClient(employeeEnv), comm:employeeEnv.SCK_COMM_DIR,
      scope:{projectId,taskId:task.id,deliveryId:lease!.deliveryId,fence:lease!.fence,codeSha:receiptHead} };
  };
  return {manager,program,pool,task,claim,notices,config,privateRoot,commRoot};
}
type ManagedFixture = Awaited<ReturnType<typeof managedSnapshotFixture>>;
type ManagedFixtureLease = Awaited<ReturnType<ManagedFixture['claim']>>;

async function slotFromOfficialContext(holder:ManagedFixtureLease){
  const result=await holder.client.call('task_context',{taskId:holder.scope.taskId});
  const slot=result?.selfTestReportSlot as ManagedReportSlot | undefined;
  expect(slot).toMatchObject({base:'SCK_COMM_DIR',state:'awaiting-report'});
  expect(slot?.relativeFile).toMatch(/^\.self-test-drafts\/[a-f0-9-]{36}\/self-test-report\.json$/);
  return slot!;
}
function writeSyntheticSlotReport(dest:string,taskId:string,output:string){
  writeFileSync(join(dest,'runtime.txt'),output,{mode:0o600});
  const bytes=JSON.stringify({
    schema:'self-test-report/v1',taskId,targetSha:receiptHead,targetVersion:'managed-freeze-fixture',
    environment:{name:'isolated slot fixture',client:'cli',entry:'real SCK context and submit'},
    startedAt:'2026-12-18T16:00:00Z',finishedAt:'2026-12-18T16:00:05Z',
    steps:[{id:'S1',acId:'AC-FIXTURE',operation:'读取合成客户端输出',expected:'可读',actual:'可读',result:'pass',evidence:['runtime.txt']}],
    unfinished:[],evidence:[{path:'runtime.txt',sha256:receiptHash(output),capturedAt:'2026-12-18T16:00:04Z'}],
    summary:{total:1,passed:1,failed:0,notRun:0},rollback:'删除隔离测试副本即可，无线上操作。',
  });
  writeFileSync(join(dest,SELF_TEST_REPORT_FILE),bytes,{mode:0o600});
  return { bytes, sha:receiptHash(bytes) };
}
const stagedOnly=async(holder:ManagedFixtureLease)=>{
  const result=await holder.client.call('task_submit',{taskId:holder.scope.taskId,summary:claimedReportText,sha:receiptHead});
  expect(result.submission).toMatchObject({state:'staged',checkpointRecorded:true,delivery:holder.scope.deliveryId});
  expect(await officialFor(holder.scope.taskId)).toHaveLength(0);
  expect(await receiptsFor(holder.scope.taskId)).toHaveLength(0);
};
const actualCloseout=async(f:ManagedFixture, holder:ManagedFixtureLease)=>{
  await f.pool.turnStarted(holder.label,'managed-report-finish');
  await f.pool.settleExecution({agent:{id:holder.label},turnId:'managed-report-finish',outcome:{kind:'completed'},
    timeline:[{type:'assistant_message',text:claimedReportText}]});
  const [rows]=await db.db.query<[Array<{id:RecordId;delivery:string;report_binding?:string}>]>(
    "SELECT id, delivery, report_binding FROM audit WHERE task=$task AND action='submit';",
    {task:new RecordId('task',holder.scope.taskId)});
  expect(rows).toHaveLength(1);
  expect(rows[0]?.delivery).toBe(holder.scope.deliveryId);
  return rows[0]!;
};
const frozenFolder=(f:ManagedFixture,s:SubmissionReportScope)=>
  join(f.privateRoot,'frozen',s.projectId,s.taskId,s.deliveryId,String(s.fence));

run('受管报告冻结：真实客户端公开相对槽，正式送审才冻结且改源不改凭证', async()=>{
  const f=await managedSnapshotFixture('frozen-positive');
  const h=await f.claim('managed-report-positive');
  try {
    const slot=await slotFromOfficialContext(h);
    const writer=dirname(join(h.comm,slot.relativeFile));
    const proof=writeSyntheticSlotReport(writer,h.scope.taskId,'当轮真实合成输出');
    await stagedOnly(h);
    const frozen=frozenFolder(f,h.scope);
    expect(await Bun.file(join(frozen,SELF_TEST_REPORT_FILE)).exists()).toBe(false);
    const official=await actualCloseout(f,h);
    expect(official.report_binding).toBe('bound');
    const [receipt]=await receiptsFor(h.scope.taskId);
    expect(receipt).toMatchObject({delivery:h.scope.deliveryId,report_sha256:proof.sha,submit_audit:official.id,verified_files:1});
    expect(await Bun.file(join(frozen,'runtime.txt')).text()).toBe('当轮真实合成输出');
    const changed=writeSyntheticSlotReport(writer,h.scope.taskId,'源文件后来被编辑').sha;
    expect(changed).not.toBe(proof.sha);
    const cold=new ManagedSubmissionReportSnapshots(f.config);
    expect(await cold.readForSubmit(h.scope,h.employee.id)).toMatchObject({reportSha256:proof.sha,verifiedFiles:1});
    expect(await cold.readForSubmit(h.scope,'unrelated-fixture-holder')).toBeUndefined();
    expect(await Bun.file(join(frozen,SELF_TEST_REPORT_FILE)).text()).toBe(proof.bytes);
    expect(receipt?.report_sha256).toBe(proof.sha);
    expect(await auditCount(h.scope.taskId,'accept')).toBe(0);
    console.info('[MANAGED_REPORT_BOUND]',JSON.stringify({relativeSlot:true,stagingFrozen:false,binding:official.report_binding,
      sameDelivery:receipt?.delivery===h.scope.deliveryId,coldReaderOriginal:true,wrongHolderIgnored:true,acceptanceCount:0}));
  } finally{h.client.stop();}
},16000);

run('受管报告冻结：旧投递和公用任务目录报告不冒充新轮，无报告明确未绑定', async()=>{
  const f=await managedSnapshotFixture('frozen-old');
  const old=await f.claim('managed-report-old');
  let next:ManagedFixtureLease|undefined;
  try {
    const slot=await slotFromOfficialContext(old);
    const legacy=join(dirname(f.commRoot),'evidence',old.scope.taskId);
    writeSyntheticSlotReport(legacy,old.scope.taskId,'公用目录中上一轮报告');
    writeSyntheticSlotReport(dirname(join(old.comm,slot.relativeFile)),old.scope.taskId,'上一轮专属槽报告');
    await stagedOnly(old);
    await wf.revokeLease(f.task.id,old.employee.id,'合成轮次中断','继续本任务，不沿用旧报告。');
    next=await f.claim('managed-report-next');
    const newSlot=await slotFromOfficialContext(next);
    expect(next.scope.deliveryId).not.toBe(old.scope.deliveryId);
    expect(newSlot.relativeFile).not.toBe(slot.relativeFile);
    await stagedOnly(next);
    const official=await actualCloseout(f,next);
    expect(official.report_binding).toBe('unbound');
    expect(await receiptsFor(next.scope.taskId)).toHaveLength(0);
    expect(await Bun.file(join(legacy,SELF_TEST_REPORT_FILE)).exists()).toBe(true);
    expect(await Bun.file(join(frozenFolder(f,next.scope),SELF_TEST_REPORT_FILE)).exists()).toBe(false);
    console.info('[MANAGED_REPORT_OLD]',JSON.stringify({differentDelivery:true,differentSlot:true,legacyStillPresent:true,
      binding:official.report_binding,receiptRows:0}));
  }finally{old.client.stop();next?.client.stop();}
},16000);

run('受管报告冻结：冻结和清理都失败，临时副本从来不是正式凭证', async()=>{
  const f=await managedSnapshotFixture('frozen-cleanup-fault',true);
  const h=await f.claim('managed-report-fault');
  try{
    const slot=await slotFromOfficialContext(h);
    writeSyntheticSlotReport(dirname(join(h.comm,slot.relativeFile)),h.scope.taskId,'验证完但无法发布的合成原件');
    await stagedOnly(h);
    const official=await actualCloseout(f,h);
    expect(f.notices).toEqual(['snapshot_publish_failed','snapshot_cleanup_failed']);
    expect(official.report_binding).toBe('unbound');
    expect(await receiptsFor(h.scope.taskId)).toHaveLength(0);
    const parent=dirname(frozenFolder(f,h.scope));
    expect(readdirSync(parent).some(name => name.startsWith('.unpublished-'))).toBe(true);
    expect(await Bun.file(join(frozenFolder(f,h.scope),SELF_TEST_REPORT_FILE)).exists()).toBe(false);
    expect(await auditCount(h.scope.taskId,'accept')).toBe(0);
    console.info('[MANAGED_REPORT_CLEANUP]',JSON.stringify({notices:f.notices,unpublishedRemnant:true,binding:official.report_binding,
      authorityRows:1,receiptRows:0,acceptanceCount:0}));
  }finally{h.client.stop();}
},16000);


run('受管报告冻结：执行端恢复同一活租约只复用发过的槽', async()=>{
  const f=await managedSnapshotFixture('frozen-resume-current');
  const first=await f.claim('managed-report-resume');
  let recovered:ManagedFixtureLease|undefined;
  try{
    const before=await slotFromOfficialContext(first);
    const original=writeSyntheticSlotReport(dirname(join(first.comm,before.relativeFile)),first.scope.taskId,'同一轮恢复前的合法原件');
    // Reconstruct both internal services from disk, not their in-memory slot state.
    first.client.stop(); f.pool.close();
    const secondManager=new ManagedSubmissionReportSnapshots(f.config);
    const secondCore=new SurrealCompanyCore(db,{submitCheck:async()=>({head:receiptHead}),submissionReportReader:secondManager.readForSubmit});
    const pool=new SidecarPool({core:secondCore,workforce:wf,runDir:f.commRoot,managedLifecycle:true,managedSubmissionReports:secondManager});
    pools.push(pool);
    const label=first.employee.paseoAgentId;
    first.employee.paseoAgentId=undefined;
    const env=pool.env(first.employee);
    first.employee.paseoAgentId=label;pool.bindAgent(first.employee.id,first.label);
    await pool.adopt([first.employee]);
    recovered={...first,client:spawnClient(env)};
    const after=await slotFromOfficialContext(recovered);
    expect(after).toEqual(before);
    await stagedOnly(recovered);
    const official=await actualCloseout({...f,pool},recovered);
    expect(official.report_binding).toBe('bound');
    const [receipt]=await receiptsFor(first.scope.taskId);
    expect(receipt).toMatchObject({delivery:first.scope.deliveryId,report_sha256:original.sha,submit_audit:official.id});
    console.info('[MANAGED_REPORT_RECOVERY]',JSON.stringify({sameSlot:true,sameDelivery:true,binding:official.report_binding,receiptRows:1}));
  }finally{first.client.stop();recovered?.client.stop();}
},17000);
