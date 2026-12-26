import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActivationRefusedError, isActivationRefused, NativeRuntime, nativeArgs, parseNativeResult, STARTING_REAP_GRACE_MS, UNSTARTED_SESSION_ERROR, type NativeOptions, type NativeSession } from '../src/runner/native.ts';
import type { SpawnInput, TurnEnded } from '../src/runner/contracts.ts';

const input = (provider = 'factory-droid'): SpawnInput => ({ title: 'SCK · fixture', provider, model: 'fixture-model',
  cwd: tmpdir(), workspaceTitle: 'fixture', labels: { employee_id: 'fixture' }, env: { SECRET: 'never-persist-this' }, prompt: '你好 $(no-shell) `no-exec`' });
const until = async (fn: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300; i++) { if (await fn()) return; await Bun.sleep(10); }
  throw new Error('fixture timeout');
};
function fixture(code: string, options: Partial<NativeOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sck-native-'));
  const script = join(root, 'fixture.cjs');
  writeFileSync(script, code);
  const events: TurnEnded[] = [];
  const runtime = new NativeRuntime({ root, host: 'test', command: () => [process.execPath, script],
    environment: async () => ({ PATH: process.env.PATH ?? '', FIXTURE_ROOT: root }),
    onEnded: async event => { events.push(event); }, stopGraceMs: 25, ...options });
  return { runtime, root, events, async close() { await runtime.close(); rmSync(root, { recursive: true, force: true }); } };
}
const success = `let prompt = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', s => prompt += s);
process.stdin.on('end', () => {
 require('fs').writeFileSync(process.env.FIXTURE_ROOT + '/received.json', JSON.stringify({ argv: process.argv.slice(2), prompt }));
 console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'native-session', result: '完成', usage: { input_tokens: 7 } }));
});`;

test('原生 CLI 首轮在绑定后激活；prompt 走 stdin，续跑固定 session，凭证不入持久状态', async () => {
  const f = fixture(success);
  try {
    const id = await f.runtime.spawn(input());
    expect((await f.runtime.status(id))?.status).toBe('running');
    expect(f.events).toHaveLength(0);
    await f.runtime.activate(id);
    await until(() => f.events.length === 1);
    expect(f.events[0]?.outcome.kind).toBe('completed');
    expect(await f.runtime.lastInputTokens(id)).toBe(7);
    const first = JSON.parse(readFileSync(join(f.root, 'received.json'), 'utf8'));
    expect(first.prompt).toBe(input().prompt);
    expect(first.argv).not.toContain(input().prompt);
    await f.runtime.send(id, '继续');
    await until(() => f.events.length === 2);
    expect(JSON.parse(readFileSync(join(f.root, 'received.json'), 'utf8')).argv).toContain('--session-id');
    const state = readFileSync(join(f.root, 'sessions.json'), 'utf8');
    expect(state).toContain('native-session');
    expect(state).not.toContain('never-persist-this');
    expect(state).not.toContain(input().prompt);
    expect(f.events[0]!.turnId).not.toBe(f.events[1]!.turnId);
  } finally { await f.close(); }
});

for (const [name, output, exit] of [
  ['空输出', '', 0], ['普通文本', 'looks done', 0],
  ['供应商失败', JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: '429 usage cap reached' }), 0],
  ['缺少会话标识', JSON.stringify({ type: 'result', subtype: 'success', is_error: false }), 0],
  ['非零退出', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's' }), 1],
] as const) test(`不能把${name}判为成功`, async () => {
  const f = fixture(`process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${exit}; });`);
  try { const id = await f.runtime.spawn(input()); await f.runtime.activate(id); await until(() => f.events.length === 1);
    expect(f.events[0]?.outcome.kind).toBe('failed'); expect((await f.runtime.status(id))?.status).toBe('error');
  } finally { await f.close(); }
});

test('同一会话拒绝并发发送；stop 强制结束不响应 TERM 的进程且只产生一次取消事件', async () => {
  const f = fixture(`process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.env.FIXTURE_ROOT + '/ready', 'ready'); process.stdin.resume(); setInterval(() => {}, 1000);`);
  try {
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id);
    await until(() => existsSync(join(f.root, 'ready')));
    await expect(f.runtime.send(id, 'duplicate')).rejects.toThrow('不可发送');
    await f.runtime.stop(id); expect(f.events).toHaveLength(1); expect(f.events[0]?.outcome.kind).toBe('canceled');
    expect((await f.runtime.status(id))?.status).not.toBe('running');
  } finally { await f.close(); }
});

test('一个节点只允许一个写者；正常退出后重新加载会话可续跑', async () => {
  const f = fixture(success);
  let replacement: NativeRuntime | undefined;
  try {
    expect(() => new NativeRuntime({ root: f.root, host: 'test', command: () => [], environment: async () => ({}) })).toThrow();
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id); await until(() => f.events.length === 1);
    await f.runtime.close();
    replacement = new NativeRuntime({ root: f.root, host: 'test', command: () => [process.execPath, join(f.root, 'fixture.cjs')],
      environment: async () => ({ FIXTURE_ROOT: f.root }) });
    expect(replacement.describe(id)?.nativeSessionId).toBe('native-session');
    await replacement.send(id, 'after restart');
    await until(async () => (await replacement!.status(id))?.status === 'idle');
  } finally { await replacement?.close(); await f.close(); }
});

test('崩溃后仍存活的原进程标记 unknown，拒绝重载和重复发送', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-native-orphan-'));
  writeFileSync(join(root, 'sessions.json'), JSON.stringify({ version: 1, host: 'test', workspaces: [], sessions: [{
    id: 'orphan', host: 'test', provider: 'factory-droid', status: 'running', pid: process.pid, nativeSessionId: 's', labels: {},
  }] }));
  const runtime = new NativeRuntime({ root, host: 'test', command: () => [], environment: async () => ({}) });
  try { expect((await runtime.status('orphan'))?.status).toBe('unknown');
    await expect(runtime.reload('orphan')).rejects.toThrow(); await expect(runtime.send('orphan', 'duplicate')).rejects.toThrow();
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('接管时活着的原生 PID 后来退出：排空解除、原 turn 的失败可重放且不二次结算', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-adopted-exit-'));
  const worker = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
  const id = 'native:test:adopted', turnId = 'original-turn';
  const live = { id, host: 'test', provider: 'claude', title: 'SCK · fixture', status: 'running', turnId, pid: worker.pid, labels: {} };
  writeFileSync(join(root, 'sessions.json'), JSON.stringify({ version: 1, host: 'test', workspaces: [], sessions: [
    live, { ...live, id: 'bridge', provider: 'codex-cloud' }, { ...live, id: 'unrelated', pid: process.pid },
  ] }));
  const events: TurnEnded[] = [];
  const options: NativeOptions = { root, host: 'test', command: () => { throw new Error('不得启动/重发'); },
    environment: async () => ({}), onEnded: async event => { await Bun.sleep(5); events.push(event); } };
  const runtime = new NativeRuntime(options);
  let reopened: NativeRuntime | undefined;
  try {
    expect((await runtime.list()).get(id)?.status).toBe('unknown');
    await runtime.recoverFinishedTurns(); expect(events).toHaveLength(0);
    worker.kill(); await worker.exited;
    expect((await runtime.list()).get(id)?.status).toBe('error');
    expect((await runtime.status('unrelated'))?.status).toBe('unknown');
    expect((await runtime.status('bridge'))?.status).toBe('unknown');
    const saved = JSON.parse(readFileSync(join(root, 'sessions.json'), 'utf8')).sessions.find((s: NativeSession) => s.id === id);
    expect(saved.pendingEnd).toMatchObject({ agent: { id }, turnId, outcome: { kind: 'failed', error: { code: 'native_process_exited' } } });
    await runtime.close(); reopened = new NativeRuntime(options);
    await Promise.all([reopened.recoverFinishedTurns(), reopened.recoverFinishedTurns()]);
    await reopened.heartbeat();
    expect(events.map(e => [e.agent.id, e.turnId, e.outcome.kind])).toEqual([[id, turnId, 'failed']]);
    expect(reopened.describe(id)?.pendingEnd).toBeUndefined();
  } finally { worker.kill(); await worker.exited; await reopened?.close(); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform === 'win32')('父进程及其组退出但独立进程持有管道：宽限后收尾，不向持管道者发送信号', async () => {
  let now = Date.now();
  const f = fixture(`const fs = require('fs'), {spawn} = require('child_process'), root = process.env.FIXTURE_ROOT;
    const holder = spawn(process.execPath, ['-e', "const fs=require('fs'),root=process.env.FIXTURE_ROOT; const t=setInterval(()=>{if(fs.existsSync(root+'/release')){clearInterval(t);fs.writeFileSync(root+'/released','yes');process.exit(0)}},20);setTimeout(()=>process.exit(0),6000)"],
      { detached: true, stdio: ['ignore', 1, 2] });
    fs.writeFileSync(root+'/worker-pids', process.pid+','+holder.pid); holder.unref();`, { activityClock: () => now });
  try {
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id);
    await until(() => existsSync(join(f.root, 'worker-pids')));
    const [pid, holder] = readFileSync(join(f.root, 'worker-pids'), 'utf8').split(',').map(Number);
    await until(() => { try { process.kill(pid!, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; } });
    await f.runtime.list(); now += 31_000;
    await until(async () => { await f.runtime.list(); return f.events.length === 1; });
    expect(f.events[0]?.outcome.kind).toBe('failed');
    expect((await f.runtime.status(id))?.status).toBe('error');
    expect(() => process.kill(holder!, 0)).not.toThrow();
  } finally {
    writeFileSync(join(f.root, 'release'), 'yes');
    try { if (existsSync(join(f.root, 'worker-pids'))) await until(() => existsSync(join(f.root, 'released'))); }
    finally { await f.close(); }
  }
});

test('输出超限杀掉进程并报错；关闭执行端不触发派工收尾', async () => {
  const f = fixture(`process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('x'.repeat(2000)));`, { maxOutputBytes: 30 });
  try { const id = await f.runtime.spawn(input()); await f.runtime.activate(id); await until(() => f.events.length === 1);
    expect(await f.runtime.lastError(id)).toContain('超过限制');
  } finally { await f.close(); }
  const g = fixture(`process.stdin.resume(); setInterval(() => {}, 1000);`);
  try { const id = await g.runtime.spawn(input()); await g.runtime.activate(id); await g.runtime.close(); expect(g.events).toHaveLength(0); }
  finally { await g.close(); }
});

test('不存在的 CLI 路径返回启动失败并退出 running', async () => {
  const f = fixture('', { command: () => ['/nonexistent/sck-fixture'] });
  try { const id = await f.runtime.spawn(input()); await expect(f.runtime.activate(id)).rejects.toThrow();
    await until(() => f.events.length === 1); expect((await f.runtime.status(id))?.status).toBe('error');
  } finally { await f.close(); }
});

test('Claude 与 Codex 使用原生明确续跑参数，Codex 只接受正式终态', () => {
  expect(nativeArgs({ provider: 'claude', model: 'm', nativeSessionId: 'session' })).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'm', '--resume', 'session']);
  expect(nativeArgs({ provider: 'codex', model: 'm', nativeSessionId: 'session' }).slice(0, 4)).toEqual(['exec', 'resume', 'session', '--json']);
  const lines = [{ type: 'thread.started', thread_id: 's' }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }];
  expect(parseNativeResult('codex', lines.map(value => JSON.stringify(value)).join('\n')).completed).toBe(false);
  const done = [...lines, { type: 'turn.completed', usage: { input_tokens: 9 } }].map(value => JSON.stringify(value)).join('\n');
  expect(parseNativeResult('codex', done)).toMatchObject({ completed: true, sessionId: 's', inputTokens: 9 });
  expect(parseNativeResult('codex', done + '\n' + JSON.stringify({ type: 'turn.failed', error: { message: 'failure' } })).completed).toBe(false);
});

test('业务收尾完成前保持忙碌，关闭等待收尾后才释放节点写锁', async () => {
  let finish!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = fixture(success, { onEnded: async () => { entered = true; await gate; } });
  try {
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id); await until(() => entered);
    expect((await f.runtime.status(id))?.status).toBe('running');
    // 收尾窗口与 status() 一致：不能收外部消息，催办不能投递进正在收尾的会话。
    expect(f.runtime.canSend(id)).toBe(false);
    await expect(f.runtime.send(id, 'nudge')).rejects.toThrow('收尾');
    let closed = false;
    const stopping = f.runtime.close().then(() => { closed = true; });
    await Bun.sleep(10); expect(closed).toBe(false);
    finish(); await stopping; expect(closed).toBe(true);
  } finally { finish(); await f.close(); }
});

test('环境解析期间停止不会留下迟到启动的进程', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(success, { environment: async () => { await gate; return {}; } });
  try {
    const id = await f.runtime.spawn(input());
    const starting = f.runtime.activate(id);
    const result = starting.then(() => undefined, error => error as Error);
    const stopping = f.runtime.close();
    release(); expect((await result)?.message).toContain('正在关闭'); await stopping;
    expect(f.events).toHaveLength(0);
  } finally { release(); await f.close(); }
});

 test('Claude verbose JSON 数组只以最后的正式 result 判断完成', () => {
  const result = { type: 'result', subtype: 'success', is_error: false, session_id: 'real-session', result: 'done' };
  expect(parseNativeResult('claude', JSON.stringify([{ type: 'system' }, result]))).toMatchObject({ completed: true, sessionId: 'real-session', text: 'done' });
  expect(parseNativeResult('claude', JSON.stringify([result, { type: 'assistant' }])).completed).toBe(false);
  expect(parseNativeResult('claude', '[]').completed).toBe(false);
  expect(nativeArgs({ provider: 'codex', model: '' })).toContain('--skip-git-repo-check');
  expect(nativeArgs({ provider: 'codex', model: '', nativeSessionId: 'resumed' })).toContain('--skip-git-repo-check');
});

test('原生回合结束通知失败后持久保存结果，重启只重放结果不重跑模型', async () => {
  const f = fixture(success, { onEnded: async () => { throw new Error('synthetic host unavailable'); } });
  let replacement: NativeRuntime | undefined;
  try {
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id);
    await until(() => !!f.runtime.describe(id)?.pendingEnd);
    await f.runtime.close();
    const recovered: TurnEnded[] = [];
    replacement = new NativeRuntime({ root: f.root, host: 'test', command: () => { throw new Error('must not start a process'); },
      environment: async () => ({}), onEnded: async event => { recovered.push(event); } });
    await replacement.recoverFinishedTurns(); await replacement.recoverFinishedTurns();
    expect(recovered).toHaveLength(1); expect(recovered[0]?.outcome.kind).toBe('completed');
    expect(recovered[0]?.timeline[0]?.text).toBe('完成');
    expect(replacement.describe(id)?.pendingEnd).toBeUndefined();
  } finally { await replacement?.close(); await f.close(); }
});

test('真实执行端进程 SIGKILL 后内核锁释放，可接管；未激活 starting 持久落 error 且不自动激活或重发', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-native-process-crash-'));
  const source = new URL('../src/runner/native.ts', import.meta.url).pathname;
  const script = join(root, 'runner.ts');
  const ready = join(root, 'ready');
  writeFileSync(script, `import { NativeRuntime } from ${JSON.stringify(source)};
    import { writeFileSync } from 'node:fs';
    const runtime = new NativeRuntime({ root: ${JSON.stringify(root)}, host: 'crash-fixture',
      command: () => { throw new Error('No execution permitted in this fixture'); }, environment: async () => ({}) });
    if (process.env.REOPEN === '1') {
      writeFileSync(${JSON.stringify(join(root, 'reopened'))}, JSON.stringify([...await runtime.list()]));
      await runtime.close();
    } else {
      const id = await runtime.spawn(${JSON.stringify(input())});
      writeFileSync(${JSON.stringify(ready)}, id); setInterval(() => {}, 1000);
    }`);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    child = Bun.spawn([process.execPath, script], { stdout: 'ignore', stderr: 'ignore' });
    await until(() => existsSync(ready));
    child.kill('SIGKILL'); await child.exited; child = undefined;
    const before = readFileSync(join(root, 'sessions.json'), 'utf8');
    expect(JSON.parse(before).sessions[0].status).toBe('starting');
    const replacement = Bun.spawn([process.execPath, script], { stdout: 'ignore', stderr: 'pipe', env: { ...process.env, REOPEN: '1' } });
    child = replacement;
    expect(await replacement.exited).toBe(0);
    const recovered = JSON.parse(readFileSync(join(root, 'reopened'), 'utf8'));
    expect(recovered).toHaveLength(1); expect(recovered[0][1].status).toBe('error');
    const after = JSON.parse(readFileSync(join(root, 'sessions.json'), 'utf8')) as { sessions: NativeSession[] };
    expect(after.sessions[0]?.status).toBe('error');
    expect(after.sessions[0]?.notStarted).toBe(true);
    expect(after.sessions[0]?.error).toBe(UNSTARTED_SESSION_ERROR);
    expect(after.sessions[0]?.pendingEnd).toBeUndefined();
    // Permanent inode remains; takeover never deletes the lock or replays a prompt.
  } finally { if (child && child.exitCode === null) { child.kill(); await child.exited; } rmSync(root, { recursive: true, force: true }); }
}, 10000);

test('真实并发启动仅一个写者；SIGKILL后多个候选仍仅一个；PID复用不影响内核锁', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-writer-contenders-'));
  const source = new URL('../src/runner/native.ts', import.meta.url).pathname;
  const script = join(root, 'contender.ts');
  writeFileSync(script, `import { NativeRuntime } from ${JSON.stringify(source)};
    import { writeFileSync, existsSync } from 'node:fs';
    while (!existsSync(${JSON.stringify(join(root, 'go'))})) await Bun.sleep(5);
    try {
      const r = new NativeRuntime({ root: ${JSON.stringify(root)}, host: 'test', command: () => [], environment: async () => ({}) });
      writeFileSync(${JSON.stringify(root)} + '/winner-' + process.pid, 'held');
      setInterval(() => {}, 1000);
    } catch { process.exit(17); }`);
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  const launch = () => { const p = Bun.spawn([process.execPath, script], { stdout: 'ignore', stderr: 'ignore' }); children.push(p); return p; };
  try {
    // Stale v2 metadata deliberately names a live unrelated process (simulated PID reuse).
    // Kernel ownership, not this diagnostic PID, determines who may enter.
    writeFileSync(join(root, 'writer.lock'), JSON.stringify({ version: 2, host: 'test', pid: process.pid }));
    const first = Array.from({ length: 6 }, launch);
    writeFileSync(join(root, 'go'), 'go');
    await until(() => first.filter(p => p.exitCode !== null).length === 5);
    const winner = first.find(p => p.exitCode === null)!;
    expect(first.filter(p => existsSync(join(root, `winner-${p.pid}`)))).toHaveLength(1);
    expect(first.filter(p => p.exitCode === 17)).toHaveLength(5);
    const liveContender = launch(); expect(await liveContender.exited).toBe(17);
    winner.kill('SIGKILL'); await winner.exited;
    const next = Array.from({ length: 6 }, launch);
    await until(() => next.filter(p => p.exitCode !== null).length === 5);
    expect(next.filter(p => existsSync(join(root, `winner-${p.pid}`)))).toHaveLength(1);
    expect(next.filter(p => p.exitCode === 17)).toHaveLength(5);
  } finally {
    for (const p of children) if (p.exitCode === null) p.kill('SIGKILL');
    await Promise.all(children.map(p => p.exited)); rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test('旧锁迁移：活PID及损坏锁保守拒绝，实测已退出PID可接管', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-legacy-lock-'));
  const options = { root, host: 'test', command: () => [], environment: async () => ({}) };
  let runtime: NativeRuntime | undefined;
  try {
    writeFileSync(join(root, 'writer.lock'), JSON.stringify({ host: 'test', pid: process.pid }));
    expect(() => new NativeRuntime(options)).toThrow('旧执行端仍存活');
    writeFileSync(join(root, 'writer.lock'), '');
    expect(() => new NativeRuntime(options)).toThrow('损坏');
    const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], { stdout: 'ignore', stderr: 'ignore' }); await dead.exited;
    writeFileSync(join(root, 'writer.lock'), JSON.stringify({ host: 'test', pid: dead.pid }));
    runtime = new NativeRuntime(options);
    expect(JSON.parse(readFileSync(join(root, 'writer.lock'), 'utf8')).version).toBe(2);
    expect(() => new NativeRuntime(options)).toThrow('写锁已占用');
    await runtime.close(); runtime = new NativeRuntime(options); await runtime.close();
  } finally { await runtime?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('分块事件在进程结束前可读；开始镜像先完成，旧终态在新回合后仍待确认', async () => {
  const f = fixture(`process.stdin.resume(); process.stdin.on('end', () => {
    const e=JSON.stringify({type:'message',role:'assistant',text:'执行中'});process.stdout.write(e.slice(0,10));
    setTimeout(()=>process.stdout.write(e.slice(10)+'\\n'),20);
    setTimeout(()=>console.log(JSON.stringify({type:'completion',session_id:'s',finalText:'完成'})),100);
  });`, {onStarted:async () => {await Bun.sleep(40);}});
  try {
    const id = await f.runtime.spawn(input()); await f.runtime.activate(id);
    await until(() => f.runtime.activity().some(a => a.events.some(e => e.text === '执行中')));
    expect(f.events).toHaveLength(0);
    await until(() => f.events.length === 1);
    const first = f.runtime.activity()[0]!;
    await f.runtime.send(id,'继续');
    expect(f.runtime.activity().some(a => a.turn === first.turn && a.state === 'completed')).toBe(true);
    f.runtime.acknowledgeActivity(id,first.turn);
    expect(f.runtime.activity().some(a => a.turn === first.turn)).toBe(false);
    await until(() => f.events.length === 2);
  } finally {await f.close();}
});

test('合法工具事件总量超过缓冲上限仍继续；只保留有界公开事件', async () => {
  const f = fixture(`process.stdin.resume(); process.stdin.on('end',()=>{
    for(let i=0;i<100;i++)console.log(JSON.stringify({type:'tool_result',id:String(i),toolId:String(i),value:'x'.repeat(200)}));
    console.log(JSON.stringify({type:'completion',session_id:'s',finalText:'done'}));
  });`,{maxOutputBytes:512});
  try {const id = await f.runtime.spawn(input());await f.runtime.activate(id);await until(()=>f.events.length===1);
    expect(f.events[0]!.outcome.kind).toBe('completed');expect(JSON.stringify(f.runtime.activity()).length).toBeLessThan(1500);
  } finally {await f.close();}
});

test('公司工具 MCP 注入：claude 的 --mcp-config 紧跟 -p 且后接 -- 参数', () => {
  const mcp = { command: '/Users/y/Library/Application Support/SurrealCKCompany/bin/sck' };
  const args = nativeArgs({ provider: 'claude', model: 'm', mode: 'bypassPermissions', companyMcp: mcp });
  expect(args[0]).toBe('-p');
  expect(args[1]).toBe('--mcp-config');
  // --mcp-config 是变长参数：它的下一个参数必须以 -- 开头。
  expect(args[3]).toMatch(/^--/);
  const config = JSON.parse(args[2]!) as { mcpServers: Record<string, { command: string; args: string[]; env?: unknown }> };
  expect(config.mcpServers['sck-company']).toEqual({ command: mcp.command, args: ['mcp'] });
  expect(config.mcpServers['sck-company']!.env).toBeUndefined();
});

test('公司工具 MCP 注入：codex 三条 -c 在末尾 - 之前，带空格路径 TOML 转义', () => {
  const mcp = { command: '/Users/y/Library/Application Support/SurrealCKCompany/bin/sck' };
  const args = nativeArgs({ provider: 'codex', model: 'm', mode: 'full-access', companyMcp: mcp });
  expect(args.at(-1)).toBe('-');
  const tail = args.slice(0, -1);
  const mcpFlags = tail.filter((_, i) => tail[i - 1] === '-c' && String(tail[i]).startsWith('mcp_servers.sck-company.'));
  expect(mcpFlags).toEqual([
    `mcp_servers.sck-company.command=${JSON.stringify(mcp.command)}`,
    'mcp_servers.sck-company.args=["mcp"]',
    'mcp_servers.sck-company.env_vars=["SCK_COMM_DIR","SCK_COMM_KEY","SCK_SCRATCH_DIR","SCK_SERVICE_HOME"]',
  ]);
  // JSON.stringify 把带空格的路径转成带引号的合法 TOML 字符串。
  expect(mcpFlags[0]).toBe(`mcp_servers.sck-company.command="${mcp.command}"`);
});

test('公司工具 MCP 注入：droid 与云端通道不注入；不传 companyMcp 参数与改动前一致', () => {
  const mcp = { command: '/x/bin/sck' };
  expect(nativeArgs({ provider: 'factory-droid', model: 'm', companyMcp: mcp }).join(' ')).not.toContain('mcp');
  expect(nativeArgs({ provider: 'devin-cloud', model: 'm', companyMcp: mcp }).join(' ')).not.toContain('mcp');
  expect(nativeArgs({ provider: 'claude', model: 'm', nativeSessionId: 'session' }))
    .toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'm', '--resume', 'session']);
  expect(nativeArgs({ provider: 'codex', model: '', mode: 'full-access' }))
    .toEqual(['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-']);
});

test('启动前 environment 抛错：activate 抛 ActivationRefusedError、activationRefused 为真、子进程未启动', async () => {
  const f = fixture(success, { environment: async () => { throw new Error('员工身份或 sidecar 通道不可用'); } });
  try {
    const id = await f.runtime.spawn(input());
    const err = await f.runtime.activate(id).then(() => { throw new Error('should reject'); }, e => e as Error);
    expect(err).toBeInstanceOf(ActivationRefusedError);
    expect(isActivationRefused(err)).toBe(true);
    expect(err.message).toBe('员工身份或 sidecar 通道不可用');
    expect(f.runtime.activationRefused(id)).toBe(true);
    expect(existsSync(join(f.root, 'received.json'))).toBe(false);
    const persisted = JSON.parse(readFileSync(join(f.root, 'sessions.json'), 'utf8')) as { sessions: NativeSession[] };
    expect(persisted.sessions[0]?.status).toBe('error');
    expect(persisted.sessions[0]?.notStarted).toBe(true);
    expect(persisted.sessions[0]?.pid).toBeUndefined();
  } finally { await f.close(); }
});

test('正常启动后 activationRefused 为假；不存在的会话也为假', async () => {
  const f = fixture(success);
  try {
    const id = await f.runtime.spawn(input());
    await f.runtime.activate(id);
    await until(() => f.events.length === 1);
    expect(f.runtime.activationRefused(id)).toBe(false);
    expect(f.runtime.activationRefused('native:test:missing')).toBe(false);
  } finally { await f.close(); }
});

test('旧 sessions.json 迁移：只为启动前错误文本补 notStarted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-native-'));
  const session = (id: string, error: string, extra: Partial<NativeSession> = {}): NativeSession =>
    ({ id, host: 'test', provider: 'claude', title: 't', cwd: tmpdir(), model: 'm', labels: {}, status: 'error', error, ...extra });
  writeFileSync(join(root, 'sessions.json'), JSON.stringify({ version: 1, host: 'test', workspaces: [], sessions: [
    session('a', '员工身份或 sidecar 通道不可用'),
    session('b', '原生启动命令必须使用绝对路径'),
    session('c', '执行端正在关闭'),
    session('d', '本节点没有配置 claude 的员工沙箱命令'),
    session('e', '原生回合未完整结束：缺少终态'),
    session('f', '回合收尾失败：onEnded 抛错'),
    session('g', '员工身份或 sidecar 通道不可用', { pid: 99999999 }),
    session('h', '员工身份或 sidecar 通道不可用', { nativeSessionId: 'n1' }),
  ] }));
  let runtime: NativeRuntime | undefined;
  try {
    runtime = new NativeRuntime({ root, host: 'test', command: () => [process.execPath],
      environment: async () => ({}), stopGraceMs: 25 });
    for (const id of ['a', 'b', 'c', 'd']) { expect(runtime.describe(id)?.notStarted).toBe(true); expect(runtime.activationRefused(id)).toBe(true); }
    for (const id of ['e', 'f', 'g', 'h']) { expect(runtime.describe(id)?.notStarted).toBeUndefined(); expect(runtime.activationRefused(id)).toBe(false); }
  } finally { await runtime?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('parseNativeResult 与 NativeRuntime 保留认证/限流错误诊断并脱敏凭证，且识别 stderr 401/429 分类', async () => {
  const droidAuth = [
    { type: 'system', subtype: 'init', session_id: 'd-auth-1' },
    { type: 'error', source: 'cli', message: 'Error: Authentication failed. Please log in using /login or set FACTORY_API_KEY=fk-secret123456789' },
  ].map(v => JSON.stringify(v)).join('\n');
  const parsedAuth = parseNativeResult('factory-droid', droidAuth);
  expect(parsedAuth.completed).toBe(false);
  expect(parsedAuth.sessionId).toBe('d-auth-1');
  expect(parsedAuth.error).toContain('Authentication failed');
  expect(parsedAuth.error).not.toBe('原生 CLI 缺少 result 终态');
  expect(parsedAuth.error).not.toContain('fk-secret123456789');

  const droidQuota = [
    { type: 'system', subtype: 'init', session_id: 'd-quota-1' },
    { type: 'error', code: 429, message: 'Bearer topsecret-tok usage cap reached' },
  ].map(v => JSON.stringify(v)).join('\n');
  const parsedQuota = parseNativeResult('factory-droid', droidQuota);
  expect(parsedQuota.completed).toBe(false);
  expect(parsedQuota.error).toContain('[429]');
  expect(parsedQuota.error).toContain('usage cap reached');
  expect(parsedQuota.error).not.toContain('topsecret-tok');

  const codexFail = [
    { type: 'thread.started', thread_id: 'cx-1' },
    { type: 'turn.failed', error: { message: 'token=raw-secret-val 402 payment required' } },
  ].map(v => JSON.stringify(v)).join('\n');
  const parsedCodex = parseNativeResult('codex', codexFail);
  expect(parsedCodex.completed).toBe(false);
  expect(parsedCodex.error).toContain('402 payment required');
  expect(parsedCodex.error).not.toContain('raw-secret-val');

  // Empty stdout + 401 / 429 on stderr: emits safe enum classification, never leaks raw stderr or secret
  const f = fixture(`process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('Authorization: Bearer super-secret-xyz Error: Authentication failed 401\\n'); process.exitCode = 1; });`);
  try {
    const id = await f.runtime.spawn(input());
    await f.runtime.activate(id);
    await until(() => f.events.length === 1);
    expect(f.events[0]?.outcome.kind).toBe('failed');
    const err = await f.runtime.lastError(id);
    expect(err).toContain('401/503');
    expect(err).not.toContain('super-secret-xyz');
    const state = readFileSync(join(f.root, 'sessions.json'), 'utf8');
    expect(state).not.toContain('super-secret-xyz');
  } finally { await f.close(); }
});

test('原生首发和唤醒：子进程已起时等待本轮开始镜像，不与承接收尾抢写', async () => {
  let entered = 0, returned = 0;
  let release!: () => void;
  const f = fixture(success, { onStarted: () => new Promise<void>(resolve => { entered++; release = resolve; }) });
  try {
    const id = await f.runtime.spawn(input());
    for (let n = 1; n <= 2; n++) {
      const receipt = (n === 1 ? f.runtime.activate(id) : f.runtime.send(id, '继续')).then(() => { returned++; });
      await until(() => entered === n);
      await Bun.sleep(10);
      expect(returned).toBe(n - 1);
      release();
      await receipt;
      await until(() => f.events.length === n);
      expect(returned).toBe(n);
    }
  } finally { release?.(); await f.close(); }
});

test('原生开始镜像超时不重派，结束事件仍等真实开始镜像', async () => {
  let release!: () => void;
  let starts = 0;
  const f = fixture(success, { startMirrorWaitMs: 25, onStarted: () => new Promise<void>(resolve => { starts++; release = resolve; }) });
  try {
    const id = await f.runtime.spawn(input());
    await f.runtime.activate(id);
    expect(starts).toBe(1);
    expect(f.events).toHaveLength(0);
    await expect(f.runtime.send(id, 'duplicate')).rejects.toThrow();
    release();
    await until(() => f.events.length === 1);
    expect(starts).toBe(1);
    expect(f.events[0]?.outcome.kind).toBe('completed');
  } finally { release?.(); await f.close(); }
});

test('M1 启动入口：超期 starting 无 pid/turn 持久落 error；重读/重启幂等且无业务成功回执', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sck-native-m1-starting-'));
  const ghost: NativeSession = {
    id: 'native:test:b2d58b26-ghost', host: 'test', provider: 'claude', title: 'SCK · fixture',
    cwd: tmpdir(), model: 'm', labels: { employee_id: 'retired-fixture' }, status: 'starting',
    // Legacy row: no spawnedAt, no pid, no turn — same shape as the production .142 ghost.
  };
  writeFileSync(join(root, 'sessions.json'), JSON.stringify({ version: 1, host: 'test', workspaces: [], sessions: [ghost] }));
  const events: TurnEnded[] = [];
  const options: NativeOptions = {
    root, host: 'test',
    command: () => { throw new Error('不得启动/重发'); },
    environment: async () => ({}),
    onEnded: async event => { events.push(event); },
  };
  let first: NativeRuntime | undefined;
  let second: NativeRuntime | undefined;
  try {
    first = new NativeRuntime(options);
    expect(first.describe(ghost.id)?.status).toBe('error');
    expect(first.describe(ghost.id)?.notStarted).toBe(true);
    expect(first.describe(ghost.id)?.error).toBe(UNSTARTED_SESSION_ERROR);
    expect(first.activationRefused(ghost.id)).toBe(true);
    expect((await first.list()).get(ghost.id)?.status).toBe('error');
    const persisted = JSON.parse(readFileSync(join(root, 'sessions.json'), 'utf8')) as { sessions: NativeSession[] };
    expect(persisted.sessions[0]).toMatchObject({
      id: ghost.id, status: 'error', notStarted: true, error: UNSTARTED_SESSION_ERROR,
    });
    expect(persisted.sessions[0]?.pendingEnd).toBeUndefined();
    expect(persisted.sessions[0]?.pid).toBeUndefined();
    expect(persisted.sessions[0]?.turnId).toBeUndefined();
    await first.recoverFinishedTurns();
    await first.heartbeat();
    expect(events).toHaveLength(0);
    await first.close();
    first = undefined;
    second = new NativeRuntime(options);
    expect(second.describe(ghost.id)?.status).toBe('error');
    expect(second.describe(ghost.id)?.notStarted).toBe(true);
    expect(second.activationRefused(ghost.id)).toBe(true);
    await second.recoverFinishedTurns();
    expect(events).toHaveLength(0);
    const again = JSON.parse(readFileSync(join(root, 'sessions.json'), 'utf8')) as { sessions: NativeSession[] };
    expect(again.sessions[0]?.status).toBe('error');
    expect(again.sessions[0]?.error).toBe(UNSTARTED_SESSION_ERROR);
  } finally {
    await second?.close();
    await first?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('M2 运行入口：宽限后收割未激活 starting 并解锁排空；短窗/在途/存活负例不误收', async () => {
  let now = 1_000_000;
  const events: TurnEnded[] = [];
  const f = fixture(success, {
    activityClock: () => now,
    onEnded: async event => { events.push(event); },
    command: () => { throw new Error('负例不得启动'); },
  });
  // Keep a second live runtime path for the "still launching / within grace" checks via spawn only.
  const live = fixture(`require('fs').writeFileSync(process.env.FIXTURE_ROOT + '/ready', 'ready'); process.stdin.resume(); setInterval(() => {}, 1000);`, {
    activityClock: () => now,
  });
  try {
    // Positive: spawn then abandon past grace → error, notStarted, no pendingEnd, list not running.
    const abandoned = await f.runtime.spawn(input());
    expect((await f.runtime.status(abandoned))?.status).toBe('running'); // starting projected as running
    expect(f.runtime.describe(abandoned)?.status).toBe('starting');
    now += STARTING_REAP_GRACE_MS - 1;
    expect((await f.runtime.list()).get(abandoned)?.status).toBe('running');
    expect(f.runtime.describe(abandoned)?.status).toBe('starting');
    now += 2;
    expect((await f.runtime.list()).get(abandoned)?.status).toBe('error');
    expect(f.runtime.describe(abandoned)?.status).toBe('error');
    expect(f.runtime.describe(abandoned)?.notStarted).toBe(true);
    expect(f.runtime.describe(abandoned)?.error).toBe(UNSTARTED_SESSION_ERROR);
    expect(f.runtime.activationRefused(abandoned)).toBe(true);
    const disk = JSON.parse(readFileSync(join(f.root, 'sessions.json'), 'utf8')) as { sessions: NativeSession[] };
    expect(disk.sessions.find(s => s.id === abandoned)).toMatchObject({
      status: 'error', notStarted: true, error: UNSTARTED_SESSION_ERROR,
    });
    expect(disk.sessions.find(s => s.id === abandoned)?.pendingEnd).toBeUndefined();
    // Replay reconcile: no duplicate close, no business end.
    expect((await f.runtime.list()).get(abandoned)?.status).toBe('error');
    await f.runtime.recoverFinishedTurns();
    expect(events).toHaveLength(0);

    // Negative: within grace stays starting.
    const fresh = await f.runtime.spawn(input());
    expect(f.runtime.describe(fresh)?.status).toBe('starting');
    now += STARTING_REAP_GRACE_MS - 10;
    expect((await f.runtime.list()).get(fresh)?.status).toBe('running');
    expect(f.runtime.describe(fresh)?.status).toBe('starting');

    // Negative: activated / live process must not be reaped as unstarted.
    const liveId = await live.runtime.spawn(input());
    await live.runtime.activate(liveId);
    await until(() => existsSync(join(live.root, 'ready')));
    now += STARTING_REAP_GRACE_MS + 1_000;
    expect((await live.runtime.status(liveId))?.status).toBe('running');
    expect(live.runtime.describe(liveId)?.status).toBe('running');
    expect(live.runtime.describe(liveId)?.notStarted).toBeUndefined();
    expect(live.runtime.describe(liveId)?.error === UNSTARTED_SESSION_ERROR).toBe(false);

    // Negative: stop() on starting is explicit cancel, not the overdue reap path; still notStarted.
    const canceled = await f.runtime.spawn(input());
    await f.runtime.stop(canceled);
    expect(f.runtime.describe(canceled)?.status).toBe('error');
    expect(f.runtime.describe(canceled)?.error).toBe('首轮激活前取消');
    expect(f.runtime.activationRefused(canceled)).toBe(true);
    expect(events).toHaveLength(0);
  } finally {
    await live.close();
    await f.close();
  }
});
