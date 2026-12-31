// Controlled local integration entry. QA needs no company credentials or employee creation rights.
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { stopGroups } from './test-processes.ts';
const dir = mkdtempSync(join(tmpdir(), 'sck-wt-regression-'));
const groups: number[] = [];
let finished = false;
let watchdog: ReturnType<typeof Bun.spawn> | undefined;
const save = () => {
  const state = { parent: process.pid, groups, finished, watchdog: watchdog?.pid, dir };
  writeFileSync(join(dir, 'processes.tmp'), JSON.stringify(state), { mode: 0o600 });
  renameSync(join(dir, 'processes.tmp'), join(dir, 'processes.json'));
  if (process.env.SCK_TEST_PROCESS_MANIFEST) writeFileSync(process.env.SCK_TEST_PROCESS_MANIFEST, JSON.stringify(state), { mode: 0o600 });
};
save();
watchdog = Bun.spawn([process.execPath, join(import.meta.dir, 'test-watchdog.ts'), String(process.pid), dir], { detached: true, stdout: 'ignore', stderr: 'ignore' });
let cleanupPromise: Promise<void> | undefined;
const cleanup = () => cleanupPromise ??= (async () => {
  await stopGroups(groups);
  finished = true; save();
  if (watchdog) {
    await Promise.race([watchdog.exited, Bun.sleep(1000)]);
    if (watchdog.exitCode === null) watchdog.kill();
  }
  rmSync(dir, { recursive: true, force: true });
})();
let interrupted: number | undefined;
const terminate = (code: number) => { interrupted ??= code; void cleanup().then(() => process.exit(interrupted)); };
process.once('SIGINT', () => terminate(130));
process.once('SIGTERM', () => terminate(143));
const seconds = Number(process.env.SCK_TEST_TIMEOUT_SECONDS ?? 1800);
if (!Number.isFinite(seconds) || seconds <= 0) { await cleanup(); throw new Error('SCK_TEST_TIMEOUT_SECONDS must be positive'); }
const deadline = setTimeout(() => terminate(124), seconds * 1000);
const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('fixture') });
const port = socket.port!; socket.stop(true);
const rootPassword = 'isolated-local-regression-only';
const server = Bun.spawn([join(homedir(), '.surrealdb/surreal'), 'start', '--bind', `127.0.0.1:${port}`, '--user', 'root', '--pass', rootPassword,
  '--log', 'error', `rocksdb:${dir}/db`], { detached: true, stdout: 'ignore', stderr: 'ignore' });
groups.push(server.pid); save();
let exit = 1;
try {
  let ready = false;
  for (let n = 0; n < 160; n++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch {} await Bun.sleep(25); }
  if (!ready) throw new Error('Company fork fixture did not become healthy');
  const explicit = process.argv.slice(2).filter(arg => arg.endsWith('.test.ts'));
  const targets = explicit.length ? explicit : process.argv.includes('--all') ? [] : [
    'tests/worktree-lock.test.ts', 'tests/worktree-reclaim.test.ts', 'tests/worktree-registry.fork.test.ts', 'tests/repo-lock-busy.fork.test.ts',
    'tests/artifact-reclaim.test.ts', 'tests/artifact-sweeper.test.ts', 'tests/artifact-reclaim.fork.test.ts',
    'tests/magpie-quota.test.ts', 'tests/agent-model.test.ts', 'tests/quota-store.fork.test.ts',
    'tests/paseo-dead-paths.test.ts',
    'tests/db.integration.test.ts', 'tests/dispatcher-sidecar.fork.test.ts', 'tests/dispatch-episode.fork.test.ts', 'tests/dispatch-board.fork.test.ts', 'tests/memory-lru.fork.test.ts', 'tests/idle-sessions.fork.test.ts', 'tests/session-domain-reuse.fork.test.ts', 'tests/ops-denial-circuit.fork.test.ts', 'tests/ops-denial-circuit.test.ts', 'tests/host-resources.test.ts', 'tests/scratch-gc.test.ts', 'tests/test-runner-cleanup.test.ts',
    'tests/quota-turn.test.ts', 'tests/turn-closeout.test.ts', 'tests/native-turn-activity.test.ts',
    'tests/session-history.test.ts', 'tests/factory-queue.test.ts', 'tests/dispatcher-sidecar.test.ts', 'tests/sidecar.test.ts', 'tests/sidecar-quota-gate.fork.test.ts',
    'tests/sidecar-late-lease.test.ts', 'tests/worktrees.test.ts',
    'tests/owner-aging.fork.test.ts', 'tests/story-author.fork.test.ts', 'tests/cinematography.fork.test.ts', 'tests/owner-reassign.fork.test.ts', 'tests/pr-gate.fork.test.ts', 'tests/owner-commands.fork.test.ts',
    // 老板回复受阻任务：经真实接口与 OwnerDesk 事务；会话失去身份后恢复或明确暂时不可用，不把权限失败报成任务不存在（自建隔离库，RUN_SCK_OWNER_REPLY_TESTS）。
    'tests/owner-reply.fork.test.ts',
    'tests/coordination.test.ts', 'owner-end/tests/coordination.fork.test.ts',
    // v0.13.147 单 MCP 三场景 scope、路径别名与 work_next（真实 fork + 实际 HTTP/MCP 服务，合成资料）。
    'owner-end/tests/mcp-scopes.fork.test.ts',
    // v0.13.148 三别名 OAuth discovery 与一次授权回执合同（真实 fork + 实际 HTTP/MCP/OAuth 验签，合成密钥/资料）。
    'owner-end/tests/mcp-authorization.fork.test.ts',
    // v0.13.149 老板签发独立 MCP 授权接入（真实 fork + 老板命令 + HTTP/MCP，合成资料；不打印授权码）。
    'owner-end/tests/mcp-grants.fork.test.ts',
    'owner-end/tests/mcp-grants.test.ts',
    // v0.13.150 项目限定 GitHub App repo_access（合成密钥/受控 fetch；MCP 场景守卫与审计脱敏）。
    'tests/github-repo-access.test.ts',
    'owner-end/tests/mcp-repo-access.test.ts',
    'owner-end/tests/mcp-scopes.test.ts',
    // #2365 协调身份：真实 fork 库上的读、写、裁决与真实 CLI 入口（RUN_SCK_OWNER_COMMANDS_TESTS）。
    'tests/coordinator.fork.test.ts', 'tests/coord-cli.fork.test.ts',
    // 同一组：令牌过期降为匿名、服务端会话到期（4 秒会话）两种真实服务端行为，并与“任务确实不存在”对照。
    'tests/owner-session-identity.fork.test.ts',
    // #2356 协调席自测裁决：隔离库验证放行、退回、去重、自审与证据边界。
    'tests/query-paging.integration.test.ts', 'tests/acceptance-gate.fork.test.ts', 'tests/coordinator-adjudication.fork.test.ts',
    'tests/deployment-source.fork.test.ts',
    'tests/dual-seats.fork.test.ts', 'tests/dual-roster.fork.test.ts', 'tests/paseo-roster-sync.test.ts',
    'tests/stage2-affinity.test.ts', 'tests/stage2-affinity.fork.test.ts', 'tests/stage2-paseo-wake.fork.test.ts', 'tests/dual-session-access.fork.test.ts',
    'tests/input-bounds.integration.test.ts',
    'tests/null-absent.fork.test.ts',
    // SYS04：故障分类与持久预算、真实 TLS 传输的回归。
    'tests/faults.test.ts', 'tests/fault-budget.fork.test.ts', // SYS05：时间/外部事件等待状态机、调度零派工与租约结束回收；fork 用例在隔离库验证原子进入、一次释放与版本锁。
    // SYS04：负责人对已耗尽恢复预算的一次性事件恢复授权（窗口从首次真实尝试消费时开始；隔离库验证幂等、并发、越权与审计）。
    'tests/fault-recovery-grant.fork.test.ts',
    // SYS07：目标终验图、成果证据、只读看板/指标与最终验收阻断；隔离库验证 CAS、分页、权限与历史不回写。
    'tests/null-absent.fork.test.ts',
    'tests/snapshot-quota.fork.test.ts',
    // 线的笔记：提议、生效、作废、上限与线间隔离（自建隔离库）。
    'tests/lane-notes.fork.test.ts',
    // 数据库连接层：root 登录与数据库用户 token 登录，在自建隔离库上验证（RUN_SCK_DB_CONNECTION_TESTS）。
    'tests/db-connection.test.ts',
    // 线的笔记整理：合并近似笔记、超目标清理、dry run、撤销与并发守卫，以及每日调度（自建隔离库）。
    'tests/lane-notes-consolidate.fork.test.ts',
    // SYS-INT：QA 评审协同的持久事件唤醒（自建隔离库；订阅/信号/事件只解除协同任务自己的 feedback 等待）。
    // 老板对在途任务追加验收要求（自建隔离库；验证租约不中断、门禁不动、通知可读可 ack、幂等与版本 CAS）。
    // 公司库 JWT 访问方式（055）、字段守卫、命令守卫表（056）与命令守卫判定（自建隔离库，令牌用 HS512 替身）。
    'tests/company-access.test.ts', 'tests/company-access.fork.test.ts', 'tests/command-guard.test.ts',
    // 严重故障单两级升级、停滞标红、恢复关联与并发去重（自建隔离库，RUN_SCK_INCIDENT_ESCALATION_TESTS）。
    'tests/incident-escalation.fork.test.ts',
    // 同一告警键第二次故障时的恢复关联基线用例：升级前基线树与当前树都要过（自建隔离库，RUN_SCK_INCIDENT_ESCALATION_TESTS）。
    'tests/incident-recovery-merge.fork.test.ts',
    // 老板端网关访问规则（自建隔离库应用 058，访问方式用生产的 055；058 之后 gateway 令牌写 protected_command / agent_policy 被拒、改删 ops_audit 被拒；RUN_SCK_OWNER_END_TESTS）。
    'owner-end/tests/gateway-access.fork.test.ts',
    // 节点记录、升级结果、回退记录与租约计数（自建隔离库，RUN_SCK_NODE_RELEASE_TESTS）。
    'tests/node-release.test.ts',
    // 双节点跨目录共库租约负例与第二节点心跳（自建隔离库，RUN_SCK_DUAL_NODE_LEASE_TESTS）。
    'tests/dual-node-lease.fork.test.ts',
    ];
  const test = Bun.spawn([process.execPath, 'test', ...targets], { detached: true, stdout: 'inherit', stderr: 'inherit', env: {
    ...process.env, RUN_COORDINATION_FORK_TESTS: '1', SCK_PRODUCT_ENV: '/dev/null', SURREAL_URL: `ws://127.0.0.1:${port}/rpc`, SURREAL_ROOT_USER: 'root', SURREAL_ROOT_PASS: rootPassword,
    // 隔离运行一律连本次自建的 fork：清掉调用方带来的云端地址（例如云端模式下调用的安装脚本）。
    COMPANY_DB_URL: '',
    RUN_SCK_WORKTREE_FORK_TESTS: '1', RUN_SCK_CHANNEL_FORK_TESTS: '1', RUN_SCK_OWNER_AGING_TESTS: '1', RUN_SCK_STORY_AUTHOR_TESTS: '1', RUN_SCK_CINEMATOGRAPHY_TESTS: '1', RUN_SCK_REASSIGN_TESTS: '1', RUN_SCK_PR_GATE_TESTS: '1', RUN_SCK_OWNER_COMMANDS_TESTS: '1', RUN_SCK_NODE_RELEASE_TESTS: '1', RUN_SCK_DUAL_NODE_LEASE_TESTS: '1', RUN_SCK_ARTIFACT_FORK_TESTS: '1', RUN_SCK_TASK_ROUTES_TESTS: '1', RUN_SCK_DB_CONNECTION_TESTS: '1', RUN_SCK_COMPANY_ACCESS_TESTS: '1', RUN_SCK_OWNER_END_TESTS: '1', RUN_SCK_CLOUD_RUNNER_TESTS: '1', RUN_SCK_OWNER_REPLY_TESTS: '1', RUN_SCK_INCIDENT_ESCALATION_TESTS: '1',
  } });
  groups.push(test.pid); save();
  exit = await test.exited;
} finally { clearTimeout(deadline); await cleanup(); }
process.exit(interrupted ?? exit);
