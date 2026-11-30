import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SidecarPool } from '../src/runner/sidecar.ts';
import { settleCompanyTurn as settle, TurnInterruptions } from '../src/runner/turn-closeout.ts';

/** The runtime only needs send(); these cases drive it through a Paseo-shaped stand-in. */
const settleCompanyTurn = (ctx: Parameters<typeof settle>[0], paseo: { agents?: { ref(id: string): { send(prompt: unknown): Promise<unknown> } } },
  event: Parameters<typeof settle>[2], interruptions?: TurnInterruptions) =>
  settle(ctx, { send: (id, prompt) => paseo.agents!.ref(id).send(prompt).then(() => {}) }, event, interruptions);
import { reportPath } from '../src/comm.ts';

for (const phase of ['doing', 'review'] as const) test(`completed 429: ${phase} releases once, cools provider, refunds wake, never nudges`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'quota-turn-'));
  const calls: string[] = [];
  const inst = { id: 'fixture-employee', role: 'engineering' as const, provider: 'claude', paseoAgentId: undefined as string | undefined, credential: 'synthetic' };
  const workforce = {
    insts: async () => [inst],
    markExhausted: async () => { calls.push('exhausted'); },
    refundQuotaWake: async () => { calls.push('refund'); },
  };
  const pool = new SidecarPool({ runDir: join(root, 'comm'), heartbeatMs: 100000,
    core: {
      claim: async () => ({ task: { id: 'fixture-task', state: phase, version: 2 }, deliveryId: 'fixture-delivery', fence: 1, history: [] }),
      release: async (_c: string, _p: unknown, ev: {text: string}) => { calls.push(ev.text.includes('【基础设施：订阅额度耗尽】') ? 'infra-release' : 'release'); },
    } as never, workforce: workforce as never });
  try {
    pool.env(inst); inst.paseoAgentId = 'fixture-agent'; pool.bindAgent(inst.id, inst.paseoAgentId);
    await pool.claim(inst, { id: 'fixture-task', state: phase } as never);
    const event = { agent: { id: inst.paseoAgentId }, turnId: 'fixture-turn', outcome: { kind: 'completed' },
      timeline: [{ type: 'assistant_message', text: 'API Error: 429 usage cap reached until 08:00' }] };
    const paseo = { agents: { ref: () => ({ send: async () => { calls.push('nudge'); } }) } };
    await settleCompanyTurn({ sidecar: pool, workforce } as never, paseo as never, event as never);
    await settleCompanyTurn({ sidecar: pool, workforce } as never, paseo as never, event as never);
    expect(calls).toEqual(['exhausted', 'infra-release', 'refund']);
    expect((await pool.settle(inst.paseoAgentId)).status).toBe('no_claim');
  } finally { pool.close(); rmSync(root, { recursive: true, force: true }); }
});

test('failed circuit-breaker persistence retains the lease and sends no nudge', async () => {
  const calls: string[] = [];
  let unavailable = true;
  const ctx = { workforce: {
    insts: async () => [{ id: 'i', provider: 'claude', paseoAgentId: 'a' }],
    markExhausted: async () => { if (unavailable) throw new Error('synthetic db unavailable'); },
  }, sidecar: { settle: async () => { calls.push('settle'); return {status: 'no_claim'}; }, releaseClaim: async () => { calls.push('release'); } } };
  await expect(settleCompanyTurn(ctx as never, {} as never, { agent: { id: 'a' }, turnId: 't',
    outcome: { kind: 'failed', error: { message: '429' } }, timeline: [] } as never)).rejects.toThrow('synthetic db unavailable');
  expect(calls).toEqual([]);
  unavailable = false;
  await settleCompanyTurn(ctx as never, {} as never, { agent: { id: 'a' }, turnId: 't',
    outcome: { kind: 'failed', error: { message: '429' } }, timeline: [] } as never);
  expect(calls).toEqual(['settle']);
});

function silentWorld() {
  const root = mkdtempSync(join(tmpdir(), 'interrupt-turn-'));
  const calls: string[] = [];
  const inst = { id: 'fixture-employee', role: 'engineering' as const, provider: 'claude', paseoAgentId: undefined as string | undefined, credential: 'synthetic' };
  const workforce = { insts: async () => [inst], markExhausted: async () => {}, refundQuotaWake: async () => {} };
  const pool = new SidecarPool({ runDir: join(root, 'comm'), heartbeatMs: 100000,
    core: {
      claim: async () => ({ task: { id: 'fixture-task', state: 'doing', version: 2 }, deliveryId: 'fixture-delivery', fence: 1, history: [] }),
      release: async () => { calls.push('release'); },
    } as never, workforce: workforce as never });
  pool.env(inst); inst.paseoAgentId = 'fixture-agent'; pool.bindAgent(inst.id, inst.paseoAgentId);
  const paseo = { agents: { ref: () => ({ send: async () => { calls.push('nudge'); } }) } };
  let turn = 0;
  const cancel = (interruptions: TurnInterruptions) => settleCompanyTurn({ sidecar: pool, workforce } as never, paseo as never,
    { agent: { id: 'fixture-agent' }, turnId: `turn-${++turn}`, outcome: { kind: 'canceled' }, timeline: [] } as never, interruptions);
  return { root, calls, inst, pool, cancel, close: () => { pool.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('a canceled silent turn releases only after the grace, and never once the plugin stops', async () => {
  const w = silentWorld();
  try {
    await w.pool.claim(w.inst, { id: 'fixture-task', state: 'doing' } as never);
    const released = new TurnInterruptions(20);
    await w.cancel(released);
    expect(w.calls).toEqual([]);
    await Bun.sleep(60);
    expect(w.calls).toEqual(['release']);

    await w.pool.claim(w.inst, { id: 'fixture-task', state: 'doing' } as never);
    const shutdown = new TurnInterruptions(20);
    await w.cancel(shutdown);
    shutdown.stop();
    await Bun.sleep(60);
    expect(w.calls).toEqual(['release']);
    expect(w.pool.holdsLease(w.inst.id, 'fixture-task')).toBe(true);
    await w.cancel(shutdown);
    await Bun.sleep(60);
    expect(w.calls).toEqual(['release']);
  } finally { w.close(); }
});

test('a turn started inside the grace keeps the lease of the canceled one', async () => {
  const w = silentWorld();
  try {
    await w.pool.claim(w.inst, { id: 'fixture-task', state: 'doing' } as never);
    const interruptions = new TurnInterruptions(20);
    await w.cancel(interruptions);
    await Bun.sleep(2);
    interruptions.turnStarted('fixture-agent');
    await Bun.sleep(60);
    expect(w.calls).toEqual([]);
    expect(w.pool.holdsLease(w.inst.id, 'fixture-task')).toBe(true);
  } finally { w.close(); }
});

test('a report written after the lease ended is preserved with its task and listed on the next claim', async () => {
  const w = silentWorld();
  try {
    await w.pool.claim(w.inst, { id: 'fixture-task', state: 'doing' } as never);
    w.pool.dropLease(w.inst.id, 'fixture-task');
    const dir = w.pool.commDirFor(w.inst.id);
    writeFileSync(reportPath(dir), 'finished after the lease was revoked');
    expect((await w.pool.settle('fixture-agent')).status).toBe('no_claim');
    expect(existsSync(reportPath(dir))).toBe(false);
    const evidence = join(w.root, 'evidence', 'fixture-task');
    const kept = readdirSync(evidence).filter(f => f.startsWith('orphaned-report-fixture-employee-'));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(evidence, kept[0]!), 'utf8')).toBe('finished after the lease was revoked');
    await w.pool.claim(w.inst, { id: 'fixture-task', state: 'doing' } as never);
    const claim = JSON.parse(readFileSync(join(dir, 'claim.json'), 'utf8')) as { orphanedArtifacts?: string[] };
    expect(claim.orphanedArtifacts).toEqual([join(evidence, kept[0]!)]);
  } finally { w.close(); }
});

for (const phase of ['doing', 'review'] as const) test(`silent nudge names the ${phase} closeout tool`, async () => {
  const sent: string[] = [];
  const msgBody = `task.md ${phase} sck call ${phase === 'review' ? 'review' : 'submit'}`;
  const store = {
    ensureDraft: async (_task: string, step: string) => ({ id: 'm', hold: false, step, body: msgBody }),
    prepareSend: async (_task: string, _step: string) => ({ message: { id: 'm', body: msgBody }, body: msgBody }),
    markSent: async () => {},
  };
  const ctx = {
    sckBin: '/bin/sck',
    workforce: { insts: async () => [] },
    sidecar: {
      roleFor: () => 'engineering',
      commDirFor: () => '/tmp',
      settle: async () => ({ status: 'silent', silent: { instId: 'i', taskId: 't', nudges: 1, phase } }),
      releaseClaim: async () => {},
    },
    messages: store,
  };
  const paseo = { agents: { ref: () => ({ send: async (text: string) => { sent.push(text); } }) } };
  await settleCompanyTurn(ctx as never, paseo as never, { agent: { id: 'a' }, outcome: { kind: 'completed' }, timeline: [] } as never);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`call ${phase === 'review' ? 'review' : 'submit'}`);
  if (phase === 'review') expect(sent[0]).not.toContain('call submit');
});


test('续跑先到、旧取消后处理时，不回收新回合租约', async () => {
  const w=silentWorld();try {
    await w.pool.claim(w.inst,{id:'fixture-task',state:'doing'} as never);
    const interruptions=new TurnInterruptions(20);
    interruptions.turnStarted('fixture-agent','new-turn');
    await Bun.sleep(3);await w.cancel(interruptions);await Bun.sleep(60);
    expect(w.calls).toEqual([]);expect(w.pool.holdsLease(w.inst.id,'fixture-task')).toBe(true);
    interruptions.stop();
  }finally{w.close();}
});
test('复用回合编号时用事件收到时间保护续跑，租约检查也隔离派工批次', async () => {
  const interruptions=new TurnInterruptions(20);const observedAt=Date.now()-100;
  interruptions.turnStarted('agent','same-turn');
  expect(interruptions.startedSince('agent',observedAt,'same-turn')).toBe(true);
  const w=silentWorld();try{
    await w.pool.claim(w.inst,{id:'fixture-task',state:'doing'} as never);
    expect(w.pool.holdsLease(w.inst.id,'fixture-task','old-delivery')).toBe(false);
    expect(w.pool.holdsLease(w.inst.id,'fixture-task','fixture-delivery')).toBe(true);
  }finally{w.close();interruptions.stop();}
});

test('NativeRuntime 触发 factory-droid 认证失效或限流时立即 markExhausted 并按 providerFailure 退回队列', async () => {
  const { NativeRuntime } = await import('../src/runner/native.ts');
  for (const [label, line, expectedCause] of [
    ['auth', JSON.stringify({ type: 'error', message: 'Error: Authentication failed. Please log in using /login' }), 'unavailable'],
    ['quota', JSON.stringify({ type: 'error', message: '429 usage cap reached until 08:00' }), 'quota'],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), `native-failover-${label}-`));
    const calls: string[] = [];
    const inst = { id: 'qa-factory-droid-fix', role: 'qa' as const, provider: 'factory-droid', paseoAgentId: undefined as string | undefined, credential: 'synthetic' };
    const workforce = {
      insts: async () => [inst],
      markExhausted: async (provider: string, reason: string) => { calls.push(`exhausted:${provider}:${reason.slice(0, 30)}`); },
      refundQuotaWake: async () => { calls.push('refund'); },
    };
    const pool = new SidecarPool({
      runDir: join(root, 'comm'), heartbeatMs: 100000,
      core: {
        claim: async () => ({ task: { id: 'fixture-task', state: 'doing', version: 2 }, deliveryId: `del-${label}`, fence: 1, history: [] }),
        release: async (_c: string, _p: unknown, ev: { text: string }) => { calls.push(`release:${ev.text.includes('【基础设施：订阅额度耗尽】')}`); },
      } as never, workforce: workforce as never,
    });
    const script = join(root, 'cli.cjs');
    writeFileSync(script, `process.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({ type: 'system', session_id: 's-${label}' })); console.log(${JSON.stringify(line)}); process.exitCode = 1; });`);
    let ended!: () => void;
    const done = new Promise<void>(resolve => { ended = resolve; });
    const runtime = new NativeRuntime({
      root: join(root, 'native'), host: 'test', command: () => [process.execPath, script],
      environment: async () => ({}), stopGraceMs: 25,
      onEnded: async (event) => {
        await settleCompanyTurn({ sidecar: pool, workforce: workforce as never, messages: {} as never, sckBin: '/bin/sck' }, { agents: { ref: () => ({ send: async () => {} }) } }, event);
        ended();
      },
    });
    try {
      pool.env(inst);
      const agentId = await runtime.spawn({ title: 'SCK · qa', provider: 'factory-droid', model: 'claude-haiku-5-5', cwd: root, workspaceTitle: 't', labels: { employee_id: inst.id }, env: {}, prompt: 'go' });
      inst.paseoAgentId = agentId;
      pool.bindAgent(inst.id, agentId);
      await pool.claim(inst, { id: 'fixture-task', state: 'doing' } as never);
      await runtime.activate(agentId);
      await done;
      expect(calls.some(c => c.startsWith('exhausted:factory-droid:'))).toBe(true);
      expect(calls).toContain('release:true');
      expect(calls).toContain('refund');
      expect(expectedCause).toBeTruthy();
    } finally {
      await runtime.close(); pool.close(); rmSync(root, { recursive: true, force: true });
    }
  }
});
