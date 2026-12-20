import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dispatcher } from '../../src/dispatcher/dispatcher.ts';
import type { PaseoGateway } from '../../src/dispatcher/paseo.ts';
import { DEFAULT_CONFIG, buildSessionHandoff, type EmployeeInst, type EmployeeDef, type ProviderHealth, type SupervisedTask, Workforce } from '../../src/workforce.ts';
import type { CompanyCore, ProviderQuota, TaskView, LeaseProof, WriteScopeHolder } from '../../src/contracts.ts';
import { overlap } from '../../src/dispatcher/worktree-registry.ts';
import type { OwnerDesk } from '../../src/owner.ts';
import type { SidecarDeps } from '../../src/runner/sidecar.ts';
import { SidecarPool } from '../../src/runner/sidecar.ts';
import { readJsonFile, reqDir, resDir, reportPath, blockerPath } from '../../src/comm.ts';
import type { ArtifactReclaimResult } from '../../src/dispatcher/artifact-sweeper.ts';
import type { HostResources } from '../../src/dispatcher/host.ts';
import type { ArtifactTrigger } from '../../src/dispatcher/artifact-reclaim.ts';
import type { TurnActivity } from '../../src/runner/contracts.ts';

/** 每个测试文件在 afterEach 里清掉这里登记的临时目录。 */
export const cleanup: Array<() => void> = [];
export interface WorldOptions {
  /** 打开执行端日志（journal）：生产原生执行端一直开着，租约内的轮次遥测从那里读。 */
  journal?: boolean;
}
export function world(role: EmployeeDef['role'] = 'engineering', options: WorldOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-comm-'));
  const instances: EmployeeInst[] = [], rows: SupervisedTask[] = [];
  const views = new Map<string, TaskView>(), agents = new Map<string, { id: string; status: string; model?: string }>();
  const envs = new Map<string, Record<string, string>>(), events: string[] = [], retired = new Set<string>();
  const logs: string[] = [];
  const cwds = new Map<string, string>(), wtPaths = new Map<string, string>(), denied = new Map<string, string>();
  // Write scopes another writer holds right now, and tasks whose scope cannot be read (SYS-DISP R1): the preflight sees both.
  const held = new Set<string>(), scopeUnreadable = new Set<string>();
  // Authorised asset directories per task, and live assets holds of other writers: the registry's own overlap rule decides (B1).
  const assetPaths = new Map<string, string[]>(), assetHolds: Array<{ paths: string[]; holder: WriteScopeHolder }> = [];
  const authorsOf = new Map<string, string[]>();
  // Tasks whose audit history cannot be read right now (R3 replay): the read throws until the test clears the entry.
  const unreadable = new Set<string>();
  // Two seats: an independent reviewer other than the implementer needs a second engineer, so the fixture keeps a spare seat (R1).
  const def: EmployeeDef = { id: 'test', role, provider: 'codex', model: 'fixture', enabled: true, maxInstances: 2, priority: 0, weight: 1, errorStreak: 0 };
  let next = 0, request = 0, now = 1000;
  const addTask = (id: string, opts: { state?: TaskView['state']; submittedBy?: string; worktreePath?: string; discipline?: string; assets?: string[]; projectId?: string; repoPath?: string; acceptanceText?: string; context?: string; checkpoints?: string[] } = {}) => {
    if (opts.assets) assetPaths.set(id, opts.assets);
    const v: TaskView = { id, title: id, context: opts.context ?? '', state: opts.state ?? 'ready', executorRole: 'engineering', reviewerRole: 'engineering',
      kind: 'task', version: 1, fence: 0, submittedBy: opts.submittedBy, discipline: opts.discipline, acceptanceText: opts.acceptanceText };
    if (opts.checkpoints) (v as TaskView & { checkpoints?: string[] }).checkpoints = opts.checkpoints;
    if (opts.worktreePath) {
      wtPaths.set(id, opts.worktreePath);
      v.worktree = { id: `wt-${id}`, repo: '/repo', worktreePath: opts.worktreePath, mode: 'exclusive', intent: { kind: 'code' }, discipline: '' };
    }
    views.set(id, v); rows.push({ ...v, row: {}, repoPath: opts.repoPath ?? (opts.worktreePath ? '/repo' : undefined), projectId: opts.projectId ?? 'project-ck' } as unknown as SupervisedTask); };
  /** Per-test config overrides; the breaker floors stay 0 unless a test asks for them. */
  let cfgOverride: Partial<typeof DEFAULT_CONFIG> = {};
  const attempts = new Map<string, { id: string; employee: string; task?: string; kind: string; agent?: string; message?: string; activationRequired?: boolean; activation_state?: string; binding?: { cwd: string; repoHome?: string; workspaceScope?: string; model?: string } }>();
  const handoffs = new Map<string, { employee: string; text: string; bytes: number; task: string; project: string; domain: string; role: string; repo: string; key: string; consumed?: boolean }>();
  const wf = {
    pendingDispatchAttempts: async () => [...attempts.values()],
    recoverDispatchBindings: async () => [] as string[],
    beginDispatchAttempt: async (input: { employee: string; task?: string; kind: string; agent?: string }) => {
      const id = `attempt-${attempts.size + 1}`; attempts.set(id, { id, ...input }); return id;
    },
    acknowledgeDispatchAttempt: async (id: string, agent: string) => { attempts.get(id)!.agent = agent; },
    prepareDispatchActivation: async (id: string, agent: string) => {
      const attempt = attempts.get(id)!;
      await wf.bind(attempt.employee, { ...attempt.binding, agentId: agent, cwd: attempt.binding?.cwd ?? '/fixture' });
      attempt.activation_state = 'calling';
    },
    confirmDispatchActivation: async (id: string) => { attempts.get(id)!.activation_state = 'activated'; },
    rejectDispatchAttempt: async (id: string) => { attempts.delete(id); },
    rejectActivationAttempt: async (id: string) => { attempts.delete(id); },
    finishDispatchAttempt: async (id: string, agent: string) => {
      const attempt = attempts.get(id)!;
      await messages.markSent(attempt.message ?? 'fixture');
      if (attempt.kind === 'spawn') await wf.bind(attempt.employee, { ...attempt.binding, agentId: agent, cwd: attempt.binding?.cwd ?? '/fixture' });
      await wf.touchWake();
      attempts.delete(id);
    },
    config: async () => ({ ...DEFAULT_CONFIG, quotaFloorPct: 0, quotaWeeklyFloorPct: 0, sessionMaxWakes: 0, sessionMaxInputK: 0, jevDecisions: false, ...cfgOverride }),
    defs: async () => [def], serverNow: async () => now, insts: async () => instances.filter(i => !retired.has(i.id)), tasks: async () => rows,
    providerHealth: async () => health, lastDispatch: async () => undefined, recordDispatch: async () => {}, observeSessionIdle: async (observations: Array<{ id: string; since?: number }>) => {
      for (const o of observations) { const i = instances.find(i => i.id === o.id); if (i) i.idleSince = o.since; }
    }, openPendingWakes: async () => [],
    retireIdle: async (inst: EmployeeInst) => { events.push(`retire:${inst.id}:rotation`); retired.add(inst.id); },
    touchWake: async () => {}, defHealthy: async () => {},
    sessionTaskFacts: async () => ({ states: new Map([...views].map(([id, v]) => [id, v.state as string])) }),
    markExhausted: async (provider: string, _error: string, resetsAt?: number) => {
      events.push(`exhausted:${provider}`);
      health = new Map(health).set(provider, { provider, state: 'exhausted', until: resetsAt ?? now + 1800, failures: 1 });
      return health.get(provider)!; },
    markHealthy: async (provider: string) => { events.push(`healthy:${provider}`); health = new Map(health).set(provider, { provider, state: 'healthy', failures: 0 }); },
    defFailure: async () => { events.push('performance-failure'); return 1; },
    spawnInst: async (_def: EmployeeDef, repoHome?: string, scope?: string, sessionTask?: string,
      binding?: { domain?: string; project?: string }) => {
      const i: EmployeeInst = { id: `employee-${++next}`, def: def.id, role: def.role, provider: def.provider, model: def.model,
        credential: `fixture-${next}`, sessionTask, sessionDomain: binding?.domain, sessionProject: binding?.project,
        ...(scope ? { workspaceScope: scope } : {}), ...(repoHome ? { repoHome } : {}) };
      instances.push(i); return i;
    },
    recordSessionBinding: async (id: string, input: { task: string; domain?: string; project?: string }) => {
      Object.assign(instances.find(i => i.id === id)!, { sessionTask: input.task, sessionDomain: input.domain, sessionProject: input.project });
    },
    storeSessionHandoff: async (inst: EmployeeInst, input: { project?: string; domain?: string; role: string; repo: string; reason: string }) => {
      const taskId = inst.sessionTask ?? inst.lastTask;
      const view = taskId ? views.get(taskId) : undefined;
      if (!taskId || !view || !input.project || !input.domain) return undefined;
      const text = buildSessionHandoff({ taskId, title: view.title, state: view.state, discipline: input.domain, project: input.project,
        role: input.role, submission: view.context, acceptance: view.acceptanceText, checkpoints: (view as { checkpoints?: string[] }).checkpoints ?? [] });
      const key = `handoff-${taskId}-${input.project}-${input.domain}`;
      handoffs.set(key, { employee: inst.id, text, bytes: Buffer.byteLength(text), task: taskId, project: input.project,
        domain: input.domain, role: input.role, repo: input.repo, key });
      events.push(`handoff:${inst.id}:${taskId}`);
      return { key, bytes: Buffer.byteLength(text) };
    },
    pendingSessionHandoff: async (input: { project?: string; domain?: string; role: string; repo: string }) => {
      if (!input.project || !input.domain) return undefined;
      const matches = [...handoffs.values()].filter(h => !h.consumed && retired.has(h.employee) && h.project === input.project
        && h.domain === input.domain && h.role === input.role && h.repo === input.repo);
      return matches.at(-1);
    },
    consumeSessionHandoff: async (employee: string, key: string) => {
      const row = handoffs.get(key);
      if (row?.employee === employee) row.consumed = true;
      events.push(`handoff-consumed:${key}`);
    },
    bind: async (id: string, b: { agentId: string; cwd: string; repoHome?: string }) => {
      const { agentId, ...rest } = b;
      Object.assign(instances.find(i => i.id === id)!, { paseoAgentId: agentId, ...rest });
    },
    retire: async (id: string, _reason: string, kind: string) => { events.push(`retire:${id}:${kind}`); retired.add(id); },
    rotate: async (id: string) => { events.push(`rotate:${id}`); return `rotated-${id}`; },
    revokeLease: async (id: string, employee: string) => { const r = rows.find(t => t.id === id)!; if (r.currentEmployee !== employee) return false;
      events.push(`revoke:${id}`); Object.assign(r, { currentEmployee: undefined, state: 'ready', version: r.version + 1 }); Object.assign(views.get(id)!, r); return true; }, extendLease: async () => true,
    evalState: async () => ({ participants: [], metrics: {} }),
    // Authors are set per task by the test (authorsOf); no implementer is bound, so no execute gate applies.
    contributors: async (taskId: string) => {
      if (unreadable.has(taskId)) throw new Error('audit history unreadable');
      return { authors: [], reviewers: [], unknown: [], ambiguous: false, excluded: authorsOf.get(taskId) ?? [] };
    },
    setDispatchBlock: async (id: string, phase?: string, since?: number) => {
      Object.assign(rows.find(t => t.id === id)!, { dispatchBlockedPhase: phase, dispatchBlockedSince: since });
      return true;
    },
  };
  const sentBodies: Array<{ id: string; body: string }> = [];
  const spawnBodies: string[] = [];
  const notices = new Map<string, string>();
  const owner = { applyPending: async () => [], resolveNotice: async (key: string) => { notices.delete(key); },
    openNotices: async () => [...notices].map(([key, text]) => ({ key, text, at: '' })), triagePending: async () => [],
    raiseNotice: async (key: string, text: string) => { notices.set(key, text); return true; } };
  const check = (p: LeaseProof) => { const v = views.get(p.taskId)!; if (v.deliveryId !== p.deliveryId || v.fence !== p.fence || v.version !== p.expectedVersion) throw Object.assign(new Error('stale lease'), { code: 'stale_lease' }); return v; };
  const core = {
    writeScopeOf: async (id: string) => {
      if (scopeUnreadable.has(id)) throw new Error('write scope unreadable');
      const need = assetPaths.get(id) ?? [];
      const overlapping = assetHolds.filter(h => h.paths.some(a => need.some(b => overlap(a, b))));
      if (overlapping.length) return overlapping.map(h => h.holder);
      return held.has(id) ? [{ taskId: 'writer-1', employee: 'employee-7', intent: 'code' }] : [];
    },
    claim: async (cred: string, id: string) => { const i = instances.find(i => i.credential === cred || cred === `rotated-${i.id}`)!;
      const refusal = denied.get(id);
      if (refusal) { events.push(`claim-denied:${i.id}:${id}`); throw Object.assign(new Error(`refused: ${refusal}`), { code: refusal }); }
      events.push(`claim:${i.id}:${id}`); const v = views.get(id)!; Object.assign(v, { state: v.state === 'review' ? 'review' : 'doing', currentEmployee: i.id, version: v.version + 1, fence: v.fence + 1 }); v.deliveryId = `d-${id}-${v.fence}`;
      Object.assign(rows.find(t => t.id === id)!, v, { leaseExpiresAt: 2000 }); rows.find(t => t.id === id)!.row.delivery_id = v.deliveryId;
      rows.find(t => t.id === id)!.row.fence = v.fence; i.activeTask = id;
      i.lastTask = id; i.lastPhase = v.state === 'review' ? 'review' : 'execute';
      return { task: { ...v }, deliveryId: v.deliveryId, fence: v.fence, leaseExpiresAt: new Date().toISOString(), history: [], worktree: v.worktree }; },
    getTask: async (_c: string, id: string) => ({ ...views.get(id)! }), history: async () => [], authenticate: async () => ({ employeeId: 'fixture', role: 'owner' }),
    companyBrief: async () => ({}), listTasks: async () => [], relayDirection: async () => { events.push('management'); }, heartbeat: async (_c: string, p: LeaseProof) => ({ task: check(p) }),
    submit: async (_c: string, p: LeaseProof) => { const v = check(p); events.push(`submit:${p.taskId}`); const holder = v.currentEmployee; v.state = 'done'; v.currentEmployee = undefined; Object.assign(rows.find(t => t.id === v.id)!, v); const i = instances.find(x => x.id === holder); if (i) i.activeTask = undefined; return v; },
    block: async (_c: string, p: LeaseProof) => { check(p); events.push(`block:${p.taskId}`); return views.get(p.taskId)!; },
    accept: async (_c: string, p: LeaseProof) => { const v = check(p); events.push(`review:${p.taskId}`); return v; },
    // Channel rollback: lease dropped with no reviewer verdict — review stays review, doing goes ready.
    release: async (_c: string, p: LeaseProof) => { const v = check(p); events.push(`release:${p.taskId}`);
      const holder = v.currentEmployee; Object.assign(v, { currentEmployee: undefined, deliveryId: undefined, version: v.version + 1 });
      if (v.state === 'doing') v.state = 'ready';
      Object.assign(rows.find(t => t.id === v.id)!, v);
      const i = instances.find(i => i.id === holder); if (i) i.activeTask = undefined;
      return v; },
    returnTask: async (_c: string, p: LeaseProof) => { const v = check(p); events.push(`return:${p.taskId}`);
      Object.assign(v, { state: 'ready', currentEmployee: undefined, deliveryId: undefined, version: v.version + 1 });
      Object.assign(rows.find(t => t.id === v.id)!, v); return v; },
  };
  const ops = { tools: ['ops_info'], call: async () => { events.push('ops'); return {}; }, release: (id: string) => { events.push(`ops-release:${id}`); } };
  /** 租约内轮次的工具完成遥测：测试注入真实执行端或替身。 */
  let turnTelemetry: ((agent: string, turn: string) => TurnActivity | undefined) | undefined;
  const makePool = () => new SidecarPool({ core: core as unknown as CompanyCore, workforce: wf as unknown as SidecarDeps['workforce'], ops, runDir: root, sweepMs: 5, heartbeatMs: 1000000,
    ...(options.journal ? { managedLifecycle: true } : {}),
    turnActivity: (agent: string, turn: string) => turnTelemetry?.(agent, turn) });
  let pool = makePool();
  const paseo: PaseoGateway = {
    list: async () => agents, status: async id => agents.get(id) ? { status: agents.get(id)!.status, pendingPermissions: 0 } : undefined,
    lastError: async () => lastError, logsTail: async () => 'fixture transcript', lastInputTokens: async () => 0,
    spawn: async b => { const id = `agent-${b.labels.employee_id}`; agents.set(id, { id, status: 'running' }); envs.set(id, b.env); cwds.set(id, b.cwd); spawnBodies.push(b.prompt); events.push(`spawn:${id}`); return id; },
    send: async (id, body) => { events.push(`send:${id}`); sentBodies.push({ id, body }); agents.get(id)!.status = 'running'; }, stop: async id => { events.push(`stop:${id}`); agents.get(id)!.status = 'idle'; },
    reload: async id => { events.push(`reload:${id}`); agents.get(id)!.status = 'idle'; },
    archive: async id => { events.push(`archive:${id}`); agents.get(id)!.status = 'archived'; pool.detachAgent(id); },
    listWorkspaces: async () => [], listProjects: async () => [], archiveWorkspace: async () => {}, deleteProject: async () => {},
  };
  let host: HostResources = { freeMemMb: 8192, freeDiskMb: 65536 };
  /** Provider health the dispatcher reads; a test sets it to put a provider in (or past) cooldown. */
  let health = new Map<string, ProviderHealth>();
  /** What Paseo reports as the session's last error; empty unless a test sets it. */
  let lastError = '';
  // Artifact reclaim seam for the resource-gate tests; absent by default so the
  // existing gate test keeps exercising the "no reclaim wired" path.
  type ReclaimInput = { trigger?: ArtifactTrigger; targetFreeMb?: number; dryRun?: boolean; taskId?: string; emergency?: boolean };
  let reclaim: ((input?: ReclaimInput) => Promise<ArtifactReclaimResult>) | undefined;
  /** Realign seam: absent by default, so the "no realign path" behaviour is the default too. */
  type RealignFn = (agentId: string, model: string) => Promise<boolean>;
  let realign: RealignFn | undefined;
  /** Quota snapshot the breaker and the pre-warning read; empty unless a test sets one. */
  let quotaRows: ProviderQuota[] = [];
  // Translation gate (Dispatcher.translationPending): a task in `waiting` has no ready translation; `aligned` logs each alignment.
  const waiting = new Set<string>(), aligned: string[] = [];
  // Analysis gate (Dispatcher.analysisPending): a task in `analysing` waits for the analysis of its last return.
  const analysing = new Set<string>();
  const messages = {
    prepareSend: async (taskId: string, step: string, employeeId: string) => ({
      body: `fixture ${step} body for ${taskId}`,
      message: { id: `m-${taskId}-${step}`, taskId, step, role: 'x', body: `fixture ${step} body`, state: 'draft', hold: false, createdAt: '' },
    }),
    createDraft: async (taskId: string, step: string, role: string, _code?: boolean, _phase?: string, body?: string) => ({
      id: `d-${taskId}-${step}`, taskId, step, role, body: body ?? `fixture ${step} body`, state: 'draft', hold: false, createdAt: '',
    }),
    ensureDraft: async (taskId: string, step: string, role: string) => ({
      id: `d-${taskId}-${step}`, taskId, step, role, body: `fixture ${step} body`, state: 'draft', hold: false, createdAt: '',
    }),
    isHeld: async () => false,
    alignLanguage: async (taskId: string, step: string, employeeId: string) => { aligned.push(`${taskId}:${step}:${employeeId}`); },
    awaitingTranslation: async (taskId: string) => waiting.has(taskId),
    awaitingAnalysis: async (taskId: string) => analysing.has(taskId),
    markSent: async (messageId: string) => { events.push(`markSent:${messageId}`); },
    latestDraft: async () => undefined,
    machineCriterionId: async () => 'AC-1',
    list: async () => [],
    nextStep: async () => 'execute',
  };
  const dispatcher = () => new Dispatcher({ workforce: wf as unknown as Workforce, owner: owner as unknown as OwnerDesk, paseo, sidecar: pool, messages: messages as never,
    env: { opsRepo: '/fixture', sckBin: '/bin/sck', paseoBin: '/bin/paseo' }, rand: () => 0, hostResources: () => host,
    log: (message: string) => { logs.push(message); },
    ...(reclaim ? { reclaimArtifacts: (input?: ReclaimInput) => reclaim!(input) } : {}),
    ...(realign ? { realignAgent: (agentId: string, model: string) => realign!(agentId, model) } : {}),
    quota: async () => quotaRows });
  const relay = async (env: Record<string, string>, tool: string, args: Record<string, unknown> = {}) => {
    const name = `${++request}.json`, dir = env.SCK_COMM_DIR!;
    writeFileSync(join(reqDir(dir), name), JSON.stringify({ key: env.SCK_COMM_KEY, tool, args }));
    for (let n = 0; n < 100 && !existsSync(join(resDir(dir), name)); n++) await Bun.sleep(5);
    const r = readJsonFile<{ ok: boolean; error?: string }>(join(resDir(dir), name)); if (!r) throw new Error('relay timeout'); return r;
  };
  cleanup.push(() => { for (const i of instances) if (i.paseoAgentId) pool.detachAgent(i.paseoAgentId); rmSync(root, { recursive: true, force: true }); });
  return { wf, messages, attempts, addTask, dispatcher, def, notices, instances, rows, agents, envs, cwds, events, logs, views, relay, denied, held, scopeUnreadable, sentBodies, spawnBodies, waiting, analysing, aligned, handoffs,
    holdAssets: (paths: string[], holder: WriteScopeHolder) => { assetHolds.push({ paths, holder }); }, freeAssets: () => { assetHolds.splice(0); },
    authorsOf, unreadable, paseo, get pool() { return pool; },
    setNow: (v: number) => { now = v; },
    setHost: (v: HostResources) => { host = v; },
    setReclaim: (fn: typeof reclaim) => { reclaim = fn; },
    setRealign: (fn: typeof realign) => { realign = fn; },
    setQuota: (rows: ProviderQuota[]) => { quotaRows = rows; },
    setTurnTelemetry: (fn: typeof turnTelemetry) => { turnTelemetry = fn; },
    setConfig: (v: Partial<typeof DEFAULT_CONFIG>) => { cfgOverride = v; },
    setHealth: (rows: Map<string, ProviderHealth>) => { health = rows; },
    setLastError: (text: string) => { lastError = text; },
    restart: async () => { for (const i of instances) if (i.paseoAgentId) pool.detachAgent(i.paseoAgentId); pool = makePool(); await pool.adopt(instances.map(i => ({ ...i, credential: undefined }))); } };
}
