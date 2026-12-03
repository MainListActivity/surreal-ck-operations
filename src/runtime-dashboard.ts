import { LANG_CODE, OWNER_LANG_DEFAULT, replyTranslationsOf } from './owner-lang.ts';
import { RecordId, type Surreal } from 'surrealdb';
import { activityText, type AgentActivity } from './agent-activity.ts';
import type { WorkContext } from './work-context.ts';
import { estimateRemaining, phaseDurations, type RuntimeEstimate } from './runtime-timing.ts';
import { readBoard, RUNNER_STALE_MS, type OwnerBoard } from './board.ts';
import { buildProjectRooms, type RuntimeProjectView } from './runtime-projects.ts';

/** 可观测性读模型，不导入宿主 SDK；数据不足时保留未知状态。 */
export interface HostMetrics {
  platform: string;
  arch: string;
  cpuModel: string;
  cores: number;
  memoryTotal: number;
  memoryUsed: number;
  cpuPercent?: number;
}
export interface RuntimeHostView {
  id: string;
  name: string;
  runnerIds: string[];
  state: 'online' | 'offline' | 'unknown';
  at?: number;
  metrics?: HostMetrics;
}
export interface RuntimePrompt {
  context?: WorkContext;
  text: string;
  source: 'sent' | 'template' | 'candidate';
  at?: number;
  truncated: boolean;
}
export interface RuntimeAgentView {
  definitionId?: string;
  taskState?: string;
  blockedReason?: string;
  /** The blocker as the employee wrote it, when blockedReason is its translation into the owner's language. */
  blockedReasonOriginal?: string;
  pendingMessages?: RuntimePendingMessage[];
  runtime?: 'native' | 'paseo' | 'unknown';
  activity?: AgentActivity;
  id: string;
  name: string;
  role: string;
  hostId: string;
  provider?: string;
  model?: string;
  modelSource: 'observed' | 'configured' | 'unknown';
  state: 'running' | 'waiting' | 'idle' | 'error' | 'unknown';
  observedAt?: number;
  taskId?: string;
  taskTitle?: string;
  project?: { id: string; name: string };
  estimate?: RuntimeEstimate;
  phase?: string;
  elapsedSeconds?: number;
  action?: string;
  currentPrompt?: RuntimePrompt;
  progress?: { done: number; total: number; label: string };
  next?: {
    taskId: string;
    title: string;
    source: 'candidate';
    prompt?: RuntimePrompt;
    reason: string;
  };
  destination?: { role: string; agentId?: string; source: 'planned'; label: string };
}
export interface RuntimePendingMessage {
  messageId: string;
  taskId: string;
  title: string;
  body: string;
  preview: string;
  context?: WorkContext;
  hold: boolean;
  /** A later-stage template is editable, but is not about to be delivered. */
  stage?: 'next' | 'later';
  /** Candidate assignment is not a delivery promise. */
  assignment: 'candidate' | 'current' | 'unassigned';
}
export interface RuntimeTransfer {
  id: string;
  taskId: string;
  /** Task ownership is stable even when the sender starts work in another project. */
  projectId?: string;
  title: string;
  from: string;
  to: string;
  at: number;
  kind: 'review' | 'rework' | 'handoff';
  label: string;
}
export interface RuntimeEvent {
  id: string;
  at: number;
  label: string;
  actor: string;
  taskId?: string;
  taskTitle?: string;
}
export interface RuntimeDelivery {
  id: string;
  taskId: string;
  title: string;
  sha: string;
  at: number;
  status: 'ci_passed' | 'ci_failed' | 'production_verified' | 'unknown';
  current: boolean;
  workflow?: string;
  runUrl?: string;
}
export interface RuntimeDashboard {
  projects?: RuntimeProjectView[];
  at: number;
  hosts: RuntimeHostView[];
  agents: RuntimeAgentView[];
  transfers: RuntimeTransfer[];
  events: RuntimeEvent[];
  deliveries: RuntimeDelivery[];
  summary: {
    hosts: number;
    onlineHosts: number;
    agents: number;
    runningAgents: number;
    idleAgents: number;
    tasks: number;
    queued: number;
    blocked: number;
  };
  warnings: string[];
  sample?: boolean;
}
type Row = Record<string, any>;
const key = (v: any): string =>
  String(v && typeof v === 'object' && 'id' in v ? v.id : (v ?? ''))
    .replace(/^(employee|task|project|runner_heartbeat):/, '')
    .replace(/^⟨|⟩$/g, '');
const time = (v: any): number | undefined => {
  const n = typeof v === 'number' ? v : new Date(v?.toDate?.() ?? v).getTime();
  return Number.isFinite(n) ? n : undefined;
};
const bounded = (
  text: unknown,
  source: RuntimePrompt['source'],
  at?: number,
): RuntimePrompt | undefined =>
  typeof text === 'string' && text
    ? { text: text.slice(0, 16000), source, at, truncated: text.length > 16000 }
    : undefined;
const promptContext = (prompt: RuntimePrompt | undefined, context?: WorkContext): RuntimePrompt | undefined =>
  prompt ? { ...prompt, context } : undefined;
const online = (at: number | undefined, now: number) =>
  at !== undefined && at <= now + 5000 && now - at <= RUNNER_STALE_MS;
export interface DashboardRows {
  projects?: Row[];
  requirements?: Row[];
  plans?: Row[];
  board: OwnerBoard;
  employees: Row[];
  beats: Row[];
  telemetry: Row[];
  tasks: Row[];
  sent: Row[];
  current: Row[];
  audits: Row[];
  executions?: Row[];
  evidence?: Row[];
  warnings?: string[];
  activities?: Row[];
  timingEvents?: Row[];
  /** Latest block audit for each currently blocked task; independent of the recent-event window. */
  blockedAudits?: Row[];
}

export function buildRuntimeDashboard(input: DashboardRows, now = Date.now()): RuntimeDashboard {
  const warnings = [...(input.warnings ?? [])];
  const telemetry = new Map(input.telemetry.map((t) => [String(t.runner), t]));
  const hosts = new Map<string, RuntimeHostView>();
  const runnerHost = new Map<string, string>();
  const employeeMap = new Map(input.employees.map((e) => [key(e.id), e]));
  const assignedRunners = new Set(input.board.employees.map(e => employeeMap.get(e.id)?.runner_id).filter(Boolean));
  for (const b of input.beats) {
    const runner = String(b.runner);
    const at = time(b.at);
    // 已退出且没有在岗员工归属的旧进程心跳是历史记录，不代表当前仍有一台主机。
    // 有员工的离线节点仍显示；在线但暂未分配员工的节点也保留。
    if (!online(at, now) && !assignedRunners.has(runner)) continue;
    const t = telemetry.get(runner);
    const id = typeof t?.node === 'string' ? t.node : runner;
    runnerHost.set(runner, id);
    const h = hosts.get(id) ?? {
      id,
      name: String(b.host || runner),
      runnerIds: [],
      state: 'unknown' as const,
    };
    h.runnerIds.push(runner);
    if (h.at === undefined || (at ?? 0) > h.at) {
      h.at = at;
      h.state = online(at, now) ? 'online' : 'offline';
      h.name = String(b.host || runner);
    }
    if (online(time(t?.at), now) && t?.metrics && typeof t.metrics === 'object')
      h.metrics = t.metrics as HostMetrics;
    hosts.set(id, h);
  }
  const taskMap = new Map(input.tasks.map((t) => [key(t.id), t]));
  // readBoard orders drafts by task/step then creation, oldest first. Only the newest unsent
  // execute/review/rework draft can be consumed by the dispatcher's latestDraft path.
  // System notice/nudge sends create a new body on each attempt; editing their leftover rows
  // does not affect a later send, so they must not be advertised as editable upcoming work.
  const latestDrafts = new Map<string, OwnerBoard['messages'][number]>();
  for (const m of input.board.messages) {
    const task = taskMap.get(m.taskId);
    if (!task || !['planned','ready','doing','review','blocked'].includes(task.state) ||
      !['execute','review','rework'].includes(m.step)) continue;
    if (task.state === 'review' && m.step !== 'review') continue;
    latestDrafts.set(`${m.taskId}:${m.step}`, m);
  }
  const messages: RuntimePendingMessage[] = [...latestDrafts.values()].map(m => {
    const task = taskMap.get(m.taskId)!;
    return {messageId:m.messageId,taskId:m.taskId,title:m.title,body:m.body,preview:m.body,
      context:m.context,hold:m.hold,assignment:'unassigned',
      stage:task.state === 'planned' || task.state === 'blocked' || (m.step === 'review' && task.state !== 'review') ? 'later' : 'next'};
  });
  const blockedAudit = new Map<string, Row>();
  for (const audit of [...(input.blockedAudits ?? input.audits.filter(a => a.action === 'block'))]
    .sort((a,b)=>(time(b.at) ?? 0)-(time(a.at) ?? 0))) {
    if (!blockedAudit.has(key(audit.task))) blockedAudit.set(key(audit.task),audit);
  }
  const timings = phaseDurations((input.timingEvents ?? []).map(e => ({
    task: key(e.task), actor: key(e.actor), action: e.action, phase: e.phase,
    project: key(e.project_ref), kind: e.kind, role: e.role, at: time(e.at) ?? 0,
  })), now);
  const agents: RuntimeAgentView[] = input.board.employees.map((e) => {
    const row = employeeMap.get(e.id);
    const hostId =
      runnerHost.get(String(row?.runner_id)) ??
      (row?.runner_id ? String(row.runner_id) : 'unassigned');
    if (!hosts.has(hostId))
      hosts.set(hostId, {
        id: hostId,
        name: hostId === 'unassigned' ? '未上报主机归属' : '等待主机心跳',
        runnerIds: row?.runner_id ? [row.runner_id] : [],
        state: 'unknown',
      });
    const host = hosts.get(hostId)!;
    const observedAt = time(row?.runtime_at);
    const fresh = host.state === 'online' && online(observedAt, now);
    const leased = e.now.state === 'leased' ? e.now : undefined;
    const blockedTask = leased ? undefined : input.tasks.find(t => t.state === 'blocked' &&
      [key(row?.session_task),key(row?.last_task)].includes(key(t.id)) &&
      key(blockedAudit.get(key(t.id))?.actor) === e.id);
    const task = leased ? taskMap.get(leased.taskId) : blockedTask;
    const blockedReason = blockedTask
      ? activityText(String(blockedAudit.get(key(blockedTask.id))?.evidence ?? '')).trim() || '等待前置条件恢复'
      : undefined;
    const blockedOriginal = blockedTask && blockedAudit.get(key(blockedTask.id))?.evidence_original !== undefined
      ? activityText(String(blockedAudit.get(key(blockedTask.id))?.evidence_original ?? '')).trim() || undefined
      : undefined;
    const project = task?.project_ref ? {id: key(task.project_ref), name: String(task.project_name || key(task.project_ref))} : undefined;
    const elapsedSeconds = leased?.leaseStartedAt !== undefined
      ? Math.max(0, Math.floor((now - leased.leaseStartedAt) / 1000)) : leased?.elapsedSeconds;
    const state: RuntimeAgentView['state'] = !fresh
      ? 'unknown'
      : ['running', 'starting'].includes(row?.runtime_state)
        ? 'running'
        : row?.runtime_state === 'error'
          ? 'error'
          : row?.runtime_state === 'idle'
            ? leased
              ? 'waiting'
              : 'idle'
            : 'waiting';
    const sent = input.current
      .filter((m) => key(m.sent_to) === e.id && key(m.task) === leased?.taskId)
      .sort((a, b) => (time(b.sent_at) ?? 0) - (time(a.sent_at) ?? 0))[0];
    const eligibleSent =
      sent && (!leased?.leaseStartedAt || (time(sent.sent_at) ?? 0) >= leased.leaseStartedAt - 1000)
        ? sent
        : undefined;
    const next = e.next[0];
    const activity = input.activities?.find(a => a.agent === row?.paseo_agent_id &&
      key(a.employee) === e.id && (!task || key(a.task) === key(task.id)) &&
      (!task || (task?.runtime_execution?.agent === a.agent && task?.runtime_execution?.turn === a.activity?.turn)) &&
      (!leased?.leaseStartedAt || a.activity?.startedAt >= leased.leaseStartedAt - 1000))?.activity as AgentActivity | undefined;
    const draft = next ? e.outbox.find((m) => m.taskId === next.taskId) : undefined;
    // parent 是前置任务，不能误当子任务。百分比只能来自已落地的需求执行清单。
    const execution = leased
      ? input.executions?.find(
          (x) => Array.isArray(x.tasks) && x.tasks.some((id: unknown) => key(id) === leased.taskId),
        )
      : undefined;
    const steps: Row[] = execution
      ? execution.tasks
          .map((id: unknown) => taskMap.get(key(id)))
          .filter((t: Row | undefined): t is Row => !!t && t.state !== 'void')
      : [];
    const completePlan = execution && execution.tasks.every((id: unknown) => taskMap.has(key(id)));
    const role = leased?.phase === 'review' ? task?.executor_role : task?.reviewer_role;
    const successor =
      leased?.phase === 'review'
        ? input.tasks.find(
            (t) => key(t.parent) === leased.taskId && ['planned', 'ready'].includes(t.state),
          )
        : undefined;
    const destinationRole =
      leased?.phase === 'review'
        ? successor?.executor_role
        : typeof role === 'string'
          ? role
          : undefined;
    const candidates = input.board.employees.filter(
      (a) => a.role === destinationRole && a.id !== e.id,
    );
    return {
      id: e.id,
      definitionId: e.def,
      taskState: task?.state,
      blockedReason,
      ...(blockedOriginal ? { blockedReasonOriginal: blockedOriginal } : {}),
      pendingMessages: messages.flatMap<RuntimePendingMessage>(m => {
        const draft=e.outbox.find(o=>o.messageId===m.messageId);
        if (draft) return [{...m,preview:draft.translation?.status === 'ready' ? draft.translation.text ?? draft.body : draft.body,
          context:draft.context,assignment:'candidate' as const}];
        return [];
      }),
      name: e.name,
      role: e.role,
      hostId,
      runtime: row?.paseo_agent_id ? String(row.paseo_agent_id).startsWith('native:') ? 'native' : 'paseo' : 'unknown',
      activity,
      project,
      ...(leased ? { estimate: leased.leaseActive && state === 'running' && (!activity || activity.state === 'running')
        ? estimateRemaining({task: leased.taskId, phase: leased.phase, project: project?.id ?? '', role: e.role, kind: task?.kind ?? ''}, elapsedSeconds, timings)
        : {status: 'unavailable' as const, samples: 0} } : {}),
      provider: e.provider,
      model: fresh && row?.runtime_model ? row.runtime_model : e.model,
      modelSource: fresh && row?.runtime_model ? 'observed' : e.model ? 'configured' : 'unknown',
      state,
      observedAt,
      ...(blockedTask ? {taskId:key(blockedTask.id),taskTitle:String(blockedTask.title),action:blockedReason} : {}),
      ...(leased
        ? {
            taskId: leased.taskId,
            taskTitle: leased.title,
            phase: leased.phase,
            elapsedSeconds,
            action: leased.progress?.summary || leased.progress?.label,
          }
        : {}),
      ...(eligibleSent
        ? {
            currentPrompt: promptContext(bounded(
              eligibleSent.sent_body ?? eligibleSent.body,
              eligibleSent.sent_body ? 'sent' : 'template',
              time(eligibleSent.sent_at),
            ), task?.runtime_context?.delivery === task?.delivery_id ? task?.runtime_context : undefined),
          }
        : {}),
      ...(completePlan && steps.length
        ? {
            progress: {
              done: steps.filter((t) => t.state === 'done').length,
              total: steps.length,
              label: '所属需求已验收任务',
            },
          }
        : {}),
      ...(next
        ? {
            next: {
              taskId: next.taskId,
              title: next.title,
              source: 'candidate' as const,
              reason: next.reason,
              prompt: promptContext(bounded(
                draft?.translation?.status === 'ready' ? draft.translation.text : draft?.body,
                'candidate',
              ), draft?.context),
            },
          }
        : {}),
      ...(destinationRole
        ? {
            destination: {
              role: destinationRole,
              agentId: candidates.length === 1 ? candidates[0]!.id : undefined,
              source: 'planned' as const,
              label: destinationRole === 'owner' ? '老板验收' : '提交后交付复核，接收人待调度',
            },
          }
        : {}),
    };
  });
  const transfers: RuntimeTransfer[] = [];
  // 仅已确认送达的派工消息构成交接；草稿、候选与租约变化不会触发动画。
  const previous = new Map<string, Row>();
  for (const m of [...input.sent].sort(
    (a, b) => (time(a.sent_at) ?? 0) - (time(b.sent_at) ?? 0) || key(a.id).localeCompare(key(b.id)),
  )) {
    if (!['execute', 'review', 'rework'].includes(m.step)) continue;
    const taskId = key(m.task),
      from = previous.get(taskId) ?? previous.get(key(taskMap.get(taskId)?.parent));
    const to = key(m.sent_to);
    if (from && key(from.sent_to) !== to && to) {
      const kind = m.step === 'review' ? 'review' : m.step === 'rework' ? 'rework' : 'handoff';
      transfers.push({
        id: key(m.id),
        taskId,
        ...(taskMap.has(taskId) ? { projectId: key(taskMap.get(taskId)?.project_ref) || 'company-unassigned' } : {}),
        title: String(taskMap.get(taskId)?.title ?? taskId),
        from: key(from.sent_to),
        to,
        at: time(m.sent_at) ?? 0,
        kind,
        label: kind === 'review' ? '交付复核' : kind === 'rework' ? '退回返工' : '任务交接',
      });
    }
    if (['execute', 'review', 'rework'].includes(m.step)) previous.set(taskId, m);
  }
  const events: RuntimeEvent[] = input.audits.map((a) => ({
    id: key(a.id),
    at: time(a.at) ?? 0,
    label:
      (
        {
          claim: '领取任务',
          checkpoint: '更新进展',
          submit: '提交成果',
          return: '退回返工',
          accept: '验收通过',
          block: '报告阻塞',
          owner_approve: '老板批准',
        } as Record<string, string>
      )[a.action] ?? String(a.action),
    actor: input.board.employees.find((e) => e.id === key(a.actor))?.name ?? key(a.actor),
    taskId: key(a.task),
    taskTitle: taskMap.get(key(a.task))?.title,
  }));
  const list = [...hosts.values()].sort((a, b) => a.id.localeCompare(b.id));
  const deliveries = new Map<string, RuntimeDelivery>();
  for (const e of input.evidence ?? []) {
    if (e.verified !== true || e.verifier !== 'github-actions' || typeof e.sha !== 'string')
      continue;
    const taskId = key(e.task),
      task = taskMap.get(taskId),
      source = e.source ?? {};
    const runUrl =
      typeof source.runUrl === 'string' &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(source.runUrl)
        ? source.runUrl
        : undefined;
    const status: RuntimeDelivery['status'] =
      e.environment === 'production' &&
      source.conclusion === 'success' &&
      source.deployment?.deploymentId &&
      ['success', 'succeeded'].includes(source.deployment.status)
        ? 'production_verified'
        : source.conclusion === 'success'
          ? 'ci_passed'
          : ['failure', 'cancelled', 'timed_out'].includes(source.conclusion)
            ? 'ci_failed'
            : 'unknown';
    const delivery = {
      id: key(e.id),
      taskId,
      title: String(task?.title ?? taskId),
      sha: e.sha,
      at: time(e.at) ?? 0,
      status,
      current: !!task && e.sha === task.acceptance_head && e.attempt === task.acceptance_attempt,
      workflow: typeof source.workflowName === 'string' ? source.workflowName : undefined,
      runUrl,
    };
    const identity = `${taskId}:${e.sha}:${runUrl ?? e.id}:${e.environment ?? ''}`;
    const previous = deliveries.get(identity);
    if (!previous || delivery.at > previous.at) deliveries.set(identity, delivery);
  }
  agents.sort((a, b) => a.id.localeCompare(b.id));
  if (agents.some((a) => a.state === 'unknown'))
    warnings.push('部分 Agent 尚无新鲜运行观测；任务租约不等于模型正在运行。');
  if (list.some((h) => h.state === 'online' && !h.metrics))
    warnings.push('部分主机尚未上报资源指标，请更新对应执行端。');
  const blocked = new Set(input.tasks.filter((t) => t.state === 'blocked').map((t) => key(t.id)));
  for (const q of input.board.unassigned) if (q.blocked) blocked.add(q.taskId);
  return {
    at: now,
    projects: buildProjectRooms({projects:input.projects,tasks:input.tasks,requirements:input.requirements,
      plans:input.plans,executions:input.executions,agents,messages,history:timings}),
    hosts: list,
    agents,
    transfers: transfers.slice(-60),
    events: events.slice(0, 40),
    deliveries: [...deliveries.values()].sort((a, b) => b.at - a.at).slice(0, 12),
    warnings,
    summary: {
      hosts: list.filter((h) => h.id !== 'unassigned').length,
      onlineHosts: list.filter((h) => h.state === 'online').length,
      agents: agents.length,
      runningAgents: agents.filter((a) => a.state === 'running').length,
      idleAgents: agents.filter((a) => a.state === 'idle').length,
      tasks: input.tasks.filter((t) => ['doing', 'review'].includes(t.state)).length,
      queued: input.tasks.filter((t) => ['ready', 'planned'].includes(t.state)).length,
      blocked: blocked.size,
    },
  };
}

const timingCache = new WeakMap<Surreal, { at: number; rows: Row[] }>();

export async function readRuntimeDashboard(db: Surreal, opts?: { timingTtlMs?: number }): Promise<RuntimeDashboard> {
  const ttl = opts?.timingTtlMs ?? 0;
  const now = Date.now();
  const cachedTiming = ttl > 0 ? timingCache.get(db) : undefined;
  const useTimingCache = cachedTiming !== undefined && now - cachedTiming.at < ttl;
  const batch1Sql = [
    'SELECT id, runner_id, paseo_agent_id, runtime_at, runtime_state, runtime_model, session_task, last_task FROM employee WHERE revoked != true AND retired != true;',
    'SELECT runner, host, version, at FROM runner_heartbeat;',
    'SELECT runner, node, at, metrics FROM company_meta WHERE kind = "runner_telemetry";',
    "SELECT id, title, state, kind, parent, proposed_in, executor_role, reviewer_role, current_employee, previous_employee, acceptance_head, acceptance_attempt, runtime_context, runtime_execution, delivery_id, project AS project_ref, project.name AS project_name FROM task WHERE state NOT IN ['done', 'void'];",
    "SELECT id, title, state, acceptance_head, acceptance_attempt, project AS project_ref, project.name AS project_name FROM task WHERE state = 'done';",
    'SELECT id, task, sent_to, sent_at, step FROM outbound_message WHERE state = "sent" AND step IN ["execute", "review", "rework"] ORDER BY sent_at DESC LIMIT 240;',
    'SELECT id, task, actor, action, at FROM audit WHERE action IN ["claim", "checkpoint", "submit", "return", "accept", "block", "owner_approve"] ORDER BY at DESC LIMIT 40;',
    'SELECT requirement, revision, tasks FROM requirement_execution;',
    'SELECT id, task, sha, attempt, environment, source, verified, verifier, at FROM acceptance_evidence WHERE verified = true AND verifier = "github-actions" ORDER BY at DESC LIMIT 100;',
    // 总览只看近一天的当前动态：动作记录保留 7 天，不按天数限定的话每次实时刷新都会把一周的记录读回来。
    `SELECT employee, agent, task, activity, observed_at FROM agent_activity WHERE expires_at > time::now() AND observed_at > ${now - 86_400_000} ORDER BY observed_at DESC LIMIT 400;`,
    'SELECT id, name FROM project;',
    'SELECT id, project, approved_revision, state FROM product_requirement WHERE approved_revision != NONE;',
  ];
  if (!useTimingCache) {
    batch1Sql.push(`SELECT task, actor, action, phase, at, task.kind AS kind,
      task.project AS project_ref,
      IF phase = 'review' THEN task.reviewer_role ELSE task.executor_role END AS role
      FROM audit WHERE at > time::now() - 30d AND action IN ['claim', 'submit', 'accept', 'return', 'block', 'released', 'expire', 'void']
      ORDER BY at DESC LIMIT 2000;`);
  }
  // 核心数据失败则整次失败，让页面保留旧快照并明确报错；不把失败伪装为零。
  const [board, batch1] = await Promise.all([
    readBoard(db, { activeOnly: true }),
    db.query<Row[][]>(batch1Sql.join('\n')),
  ]);
  const employees = batch1[0] ?? [];
  const beats = batch1[1] ?? [];
  const telemetry = batch1[2] ?? [];
  const tasks = [...(batch1[3] ?? []), ...(batch1[4] ?? [])];
  const sent = batch1[5] ?? [];
  const audits = batch1[6] ?? [];
  const executions = batch1[7] ?? [];
  const evidence = batch1[8] ?? [];
  const activities = batch1[9] ?? [];
  const projects = batch1[10] ?? [];
  const requirements = batch1[11] ?? [];
  const timingEvents = useTimingCache ? cachedTiming.rows : (batch1[12] ?? []);
  if (!useTimingCache && ttl > 0) timingCache.set(db, { at: now, rows: timingEvents });

  const planIds = requirements
    .filter(r => r.approved_revision !== undefined && r.approved_revision !== null)
    .map(r => new RecordId('requirement_plan', `${key(r.id)}:${r.approved_revision}`));
  const ids = board.employees.filter((e) => e.now.state === 'leased').map((e) => e.id);
  const blockedTasks = tasks.filter(t => t.state === 'blocked');

  const r2Sql: string[] = [];
  const r2Vars: Record<string, unknown> = {};
  let plansIdx = -1;
  let langIdx = -1;
  if (planIds.length) {
    plansIdx = r2Sql.length;
    r2Vars.planIds = planIds;
    r2Sql.push('SELECT requirement, revision, body FROM requirement_plan WHERE id IN $planIds;');
  }
  const currentIdxs = ids.map((employee, i) => {
    r2Vars[`emp${i}`] = employee;
    const idx = r2Sql.length;
    r2Sql.push(`SELECT id, task, sent_to, sent_at, body, sent_body FROM outbound_message WHERE state = "sent" AND sent_to = $emp${i} ORDER BY sent_at DESC LIMIT 1;`);
    return idx;
  });
  const blockedIdxs = blockedTasks.map((t, i) => {
    r2Vars[`bt${i}`] = t.id;
    const idx = r2Sql.length;
    // A block can last much longer than the 40-event feed or 30-day timing window.
    // Read one bounded latest audit per blocked task, never infer its author from a released lease.
    r2Sql.push(`SELECT id, task, actor, evidence, at FROM audit WHERE task = $bt${i} AND action = "block" ORDER BY at DESC LIMIT 1;`);
    return idx;
  });
  if (blockedTasks.length) {
    langIdx = r2Sql.length;
    r2Sql.push('SELECT VALUE owner_lang FROM company_meta:config;');
  }
  const batch2 = r2Sql.length ? await db.query<Row[][]>(r2Sql.join('\n'), r2Vars) : [];
  const plans = plansIdx >= 0 ? (batch2[plansIdx] ?? []) : [];
  const current = currentIdxs.flatMap(idx => batch2[idx] ?? []);
  const blockedAudits = blockedIdxs.flatMap(idx => batch2[idx] ?? []);
  const rawLang = langIdx >= 0 ? batch2[langIdx]?.[0] : undefined;
  const ownerLang = typeof rawLang === 'string' && LANG_CODE.test(rawLang) ? rawLang : OWNER_LANG_DEFAULT;

  // A blocker written in a role's own language shows in the owner's language once the cron has translated it (067 reply_translation).
  const translated = blockedAudits.length ? await replyTranslationsOf(db, blockedAudits, ownerLang) : new Map<string, string>();
  for (const audit of blockedAudits) {
    const text = translated.get(key(audit.id));
    if (text) Object.assign(audit, { evidence_original: audit.evidence, evidence: text });
  }
  return buildRuntimeDashboard({
    board,
    employees,
    beats,
    telemetry,
    tasks,
    sent,
    current,
    audits,
    executions,
    evidence,
    activities,
    timingEvents,
    blockedAudits,
    projects,
    requirements,
    plans,
  });
}
