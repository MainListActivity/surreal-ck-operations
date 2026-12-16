import { LANG_CODE, langMatches, OWNER_LANG_DEFAULT } from './owner-lang.ts';
/**
 * 老板看板的数据层：每个员工现在在干什么、接下来干什么、要发给他的消息原文。
 *
 * 只读数据库、不读宿主状态，会跑在 Cloudflare Worker 上，因此不引入任何 Node 内建模块（tests/board-purity.test.ts 逐级检查）。
 * 排队与候选判定来自本机调度器：它每轮用同一个 staffingPool 算出排队与每位员工的候选，写进 company_meta:board_view。
 * 这里读回来后与数据库现状对齐：已派走、已完成、已作废的不再显示；租约、交接与放行门按数据库现状计算。
 */
import type { RecordId, Surreal } from 'surrealdb';
import { workContext, type WorkContext } from './work-context.ts';
import { latestFindings } from './dispatcher/brief.ts';
import { HANDOVER_ROWS } from './handover-window.ts';
import { deliveryOf, effectiveLangOf, translationStateOf, type DeliveryMessage } from './outbound-delivery.ts';
import { OutboundMessageStore } from './outbound-messages.ts';
import { acIdOf, dispatchText, renderDispatchBody, renderMessage, stepOfTask, type MessageStep, type RenderContext } from './outbound-render.ts';

export type BoardPhase = 'execute' | 'review';

/** One queued work item in dispatch order. `body` is the reason without its position; the reader adds the position. */
export interface BoardQueueItem {
  taskId: string;
  title: string;
  phase: BoardPhase;
  role: string;
  /** True when a pass-wide gate, a held message or a dispatch-blocked verdict keeps the item from being dispatched. */
  blocked: boolean;
  /** True when some candidate, an existing employee or a seat to spawn one, may take the item in that pass. */
  eligible: boolean;
  body: string;
}

/** One queued item an employee could take, as the pass judged it for that employee. */
export interface BoardNextEntry {
  taskId: string;
  title: string;
  phase: BoardPhase;
  eligible: boolean;
  body: string;
}

export interface BoardEmployeeView {
  /** Absolute comm dir of the employee's channel, the one a dispatch message names. */
  commDir: string;
  /** 多执行节点时保留此员工所在节点的命令路径。 */
  env?: { sckBin: string; opsRepo: string };
  next: BoardNextEntry[];
}

/**
 * The scheduler's view of the queue and of each employee's next rows. `queue` is in dispatch order, so a row's position is its
 * index plus one. `env` carries the values a rendered dispatch message names and the database cannot know.
 */
export interface BoardView {
  at: number;
  env: { sckBin: string; opsRepo: string };
  queue: BoardQueueItem[];
  employees: Record<string, BoardEmployeeView>;
}

/** The position phrase of a queue or next row: eligible rows read as ready, the others name what they wait for. */
export const boardReason = (position: number, eligible: boolean, body: string): string =>
  eligible ? `排在第 ${position} 位，可接` : `排在第 ${position} 位；${body}`;

/** Writes the latest pass's view. One row, replaced on every pass. */
export async function writeBoardView(db: Surreal, view: BoardView, runner?: string): Promise<void> {
  if (!runner) {
    await db.query('UPSERT company_meta:board_view CONTENT { at: $at, json: $json };', { at: view.at, json: JSON.stringify(view) });
    return;
  }
  await db.query('UPSERT type::record("company_meta", $key) CONTENT { kind: "runner_board", runner: $runner, at: $at, json: $json };',
    { key: `board_view:${runner}`, runner, at: view.at, json: JSON.stringify(view) });
}

function parseBoardViewRows(rows: Array<{ json?: string }> | undefined): BoardView | undefined {
  const views: BoardView[] = [];
  for (const row of rows ?? []) {
    try { const view = JSON.parse(row.json ?? '') as BoardView;
      if (typeof view.at === 'number' && view.env && Array.isArray(view.queue) && view.employees) views.push(view);
    } catch { /* 未完成/旧格式快照不参与合并。 */ }
  }
  views.sort((a, b) => b.at - a.at);
  if (!views.length) return undefined;
  const employees: BoardView['employees'] = {};
  const queue = new Map<string, BoardQueueItem>();
  for (const view of views) {
    for (const [id, employee] of Object.entries(view.employees)) employees[id] ??= { ...employee, env: employee.env ?? view.env };
    for (const item of view.queue) {
      const key = `${item.taskId}:${item.phase}`, prev = queue.get(key);
      if (!prev || !prev.eligible && item.eligible) queue.set(key, item);
    }
  }
  return { ...views[0]!, employees, queue: [...queue.values()] };
}

/** 合并节点快照，保留原版单行格式的读取兼容；一个节点不能覆盖另一节点的员工。 */
export async function readBoardView(db: Surreal): Promise<BoardView | undefined> {
  const [rows] = await db.query<[Array<{ json?: string }>]>(
    'SELECT json, at FROM company_meta WHERE id = company_meta:board_view OR kind = "runner_board" ORDER BY at DESC;');
  return parseBoardViewRows(rows);
}

/** The local runner beats every thirty seconds; three missed beats read as offline. */
export const RUNNER_BEAT_MS = 30_000;
export const RUNNER_STALE_MS = 3 * RUNNER_BEAT_MS;
/** Company activity rows the board shows. */
export const BOARD_RECENT_ROWS = 20;
/** What the board says about a queued item whose message the owner holds: the tick never claims for a held message. */
const HELD_TEXT = '消息待老板放行';
/** What the board says about a queued item whose message waits for its translation in the employee's language. */
const AWAITING_TRANSLATION_TEXT = '消息待译文';
const AWAITING_ANALYSIS_TEXT = '等上一轮的完工分析（几分钟内自动派出）';
const OPEN_STATES = ['ready', 'doing', 'review'];

/** Writes the runner's heartbeat. One row for the local runner, replaced on every beat. */
export async function writeRunnerHeartbeat(db: Surreal, beat: { runner: string; host: string; version: string }): Promise<void> {
  await db.query('UPSERT type::record("runner_heartbeat", $runner) CONTENT { runner: $runner, host: $host, version: $version, at: time::now() };', beat);
}

export interface BoardRunner {
  state: 'online' | 'offline' | 'unknown';
  id?: string;
  host?: string;
  version?: string;
  /** Unix milliseconds of the last beat. */
  at?: number;
}

export interface BoardProgress {
  /** Unix milliseconds. */
  at: number;
  action: string;
  label: string;
  /** The first line of the entry's text, cut short. */
  summary: string;
}

/** What an employee is doing now: a live lease on a task, or idle. */
export type BoardNow =
  | {
    state: 'leased';
    taskId: string;
    title: string;
    phase: BoardPhase;
    /** Unix milliseconds of the claim that started this lease. */
    leaseStartedAt?: number;
    elapsedSeconds?: number;
    /** Unix milliseconds when the lease runs out. */
    leaseExpiresAt?: number;
    /** False when the lease has lapsed but the task is still bound to this employee. */
    leaseActive: boolean;
    progress?: BoardProgress;
  }
  | { state: 'idle'; idleSeconds?: number };

/** One queued item this employee could take next, with its place in the queue. */
export interface BoardNextRow {
  taskId: string;
  title: string;
  phase: BoardPhase;
  position: number;
  eligible: boolean;
  reason: string;
}

/**
 * A message's translation for an employee's language. `ready` carries the text the employee receives; `stale` means the translation was
 * made from an older body; `missing` means there is no translation in that language. `text` is rendered on an employee's outbox row and
 * stored as written in the message list.
 */
export interface BoardTranslation {
  lang: string;
  status: 'ready' | 'missing' | 'stale';
  text?: string;
}

/** An unsent message for this employee, as the employee would receive it. */
export interface BoardOutboxRow {
  context?: WorkContext;
  messageId: string;
  taskId: string;
  title: string;
  step: MessageStep;
  /** Rendered text: exactly what the dispatch sends, workdir line included when the task names one. */
  body: string;
  /**
   * True while the task names no worktree yet. Its claim allocates one, and the dispatch then appends a workdir line
   * that this text does not show yet.
   */
  workdirPending: boolean;
  hold: boolean;
  /** Why the system held it by rule (a second rework round, a new requirement's first dispatch); absent on the owner's own hold. */
  holdReason?: string;
  /** The language the stored body is written in: the owner's language (company_meta:config.owner_lang, zh by default). */
  lang: string;
  editable: true;
  /** Only when the message has a language for this employee (see effectiveLangOf): the translation the employee would receive. */
  translation?: BoardTranslation;
}

/** An unsent message as the owner edits it: the stored body, not rendered. */
export interface BoardMessageRow {
  context?: WorkContext;
  messageId: string;
  taskId: string;
  title: string;
  step: MessageStep;
  state: 'draft' | 'held';
  hold: boolean;
  holdReason?: string;
  /** The stored body (原文). Not rendered: a queued task names no employee, and the owner edits the stored text. */
  body: string;
  /**
   * The language the message goes out in (see effectiveLangOf): the one the owner chose, else the holder's default. Absent when it goes
   * out as written. A queued task has no holder, so only a language the owner chose counts there.
   */
  lang?: string;
  /** The translation in that language. Absent when the message goes out as written. */
  translation?: BoardTranslation;
  /** The employee who holds the task. Absent for a queued task, which has no employee yet. */
  employeeId?: string;
  editable: true;
}

export interface BoardEmployee {
  id: string;
  /** The employee's definition id when it has one, otherwise its role. */
  name: string;
  role: string;
  def?: string;
  provider?: string;
  model?: string;
  project?: string;
  now: BoardNow;
  next: BoardNextRow[];
  outbox: BoardOutboxRow[];
}

export interface BoardUnassignedRow {
  taskId: string;
  title: string;
  phase: BoardPhase;
  position: number;
  blocked: boolean;
  eligible: boolean;
  reason: string;
  /** The draft of this queued item's next step; absent when it has none. Stored body, no employee, no translation. */
  message?: BoardMessageRow;
}

export interface BoardActivity {
  /** Unix milliseconds. */
  at: number;
  actor: string;
  action: string;
  label: string;
  taskId?: string;
  taskTitle?: string;
}

export interface OwnerBoard {
  /** Unix milliseconds when this board was read. */
  at: number;
  /** When the scheduler last wrote its queue view; absent before its first pass. */
  scheduler?: { at: number; ageMs: number };
  runner: BoardRunner;
  employees: BoardEmployee[];
  unassigned: BoardUnassignedRow[];
  recent: BoardActivity[];
  /** Every unsent message (state != sent): queued items, held tasks and the rest. Ordered by task title, step and creation. */
  messages: BoardMessageRow[];
}

type Row = Record<string, unknown>;

/** Record ids come back as RecordId objects; the key is what the board shows and what the scheduler stored. */
const keyOf = (value: unknown): string =>
  value !== null && typeof value === 'object' && 'id' in value ? String((value as { id: unknown }).id) : String(value ?? '');

/** Datetimes come back as Date objects; strings and Dates parse too. Unix milliseconds out. */
const dateMs = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && 'toDate' in value && typeof (value as { toDate: unknown }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().getTime();
  }
  const time = new Date(value as string | Date).getTime();
  return Number.isNaN(time) ? undefined : time;
};

const ACTION_LABEL: Record<string, string> = {
  claim: '领取任务', checkpoint: '记录进展', submit: '提交成果', return: '退回返工', owner_reject: '老板退回',
  accept: '验收通过', owner_approve: '老板批准', block: '阻塞', released: '释放租约', revoked: '收回租约',
  task_project_update: '调整项目', proposal_voided: '提议作废', coordinator_adjudication: '协调裁决', create: '创建任务',
  coordination_unblock: '协调解阻', coordination_dispatch: '协调派工',
};
const labelOf = (action: string): string => ACTION_LABEL[action] ?? action;

const SUMMARY_CHARS = 120;
const summaryOf = (text: unknown): string => {
  const first = typeof text === 'string' ? (text.trim().split(/\r?\n/)[0] ?? '') : '';
  return first.length > SUMMARY_CHARS ? `${first.slice(0, SUMMARY_CHARS)}…` : first;
};

/** The worktree a task names once it has been claimed: the workdir line a dispatch appends. */
const workdirOf = (worktree: unknown): string | undefined => {
  const path = worktree && typeof worktree === 'object' ? (worktree as { worktreePath?: unknown }).worktreePath : undefined;
  return typeof path === 'string' && path ? path : undefined;
};

/** A lane names its project; the company's own lane of a role names none. */
const projectOfLane = (lane: unknown): string | undefined => {
  const project = typeof lane === 'string' ? lane.split(':')[0] : undefined;
  return project && project !== 'company' ? project : undefined;
};

/** The fields the delivery rule reads, from a message row. */
const deliveryFieldsOf = (row: Row): DeliveryMessage => ({
  body: String(row.body ?? ''),
  ...(typeof row.lang === 'string' && row.lang ? { lang: row.lang } : {}),
  langChosen: row.lang_chosen === true,
  ...(typeof row.translated_text === 'string' ? { translatedText: row.translated_text } : {}),
  ...(typeof row.translated_from_hash === 'string' ? { translatedFromHash: row.translated_from_hash } : {}),
});

/**
 * A message's translation for one employee's language, judged by the same rule the dispatch judges it with (translationStateOf). Ready
 * when the translation is in that language and was made from the body it has now; stale when it was made from an older body; missing
 * when there is no translation in that language. `render` turns the stored translation into the text the view shows: the dispatch text
 * on an outbox row, the stored text in the list. Undefined when the message goes out as written.
 */
const translationOf = (message: DeliveryMessage, employeeLang: string | undefined,
  render: (text: string) => string): BoardTranslation | undefined => {
  const lang = effectiveLangOf(message, employeeLang);
  if (!lang) return undefined;
  const state = translationStateOf(message, employeeLang);
  if (state === 'ready') return { lang, status: 'ready', text: render(message.translatedText ?? '') };
  return { lang, status: state === 'stale' ? 'stale' : 'missing' };
};

/** Message steps in the order the owner reads them: the dispatch order of one task. */
const STEP_ORDER: readonly string[] = ['execute', 'review', 'rework', 'nudge', 'notice'];
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const rowsOf = (db: Surreal, sql: string, vars?: Record<string, unknown>): Promise<Row[]> =>
  db.query<[Row[]]>(sql, vars).then(result => result[0] ?? []);

const findingsFromHistory = (history: Row[]): string | undefined =>
  latestFindings([...history].reverse().map(row => ({
    auditId: keyOf(row.id), action: String(row.action), actor: keyOf(row.actor),
    at: String(row.cat), evidence: typeof row.evidence === 'string' ? row.evidence : undefined,
  })))?.file;

/**
 * The findings file a rework message names: the newest return's, numbered over the window a claim's handover reads. Undefined when
 * the task has no return on record.
 */
export async function findingsFileOf(db: Surreal, task: RecordId): Promise<string | undefined> {
  // The window is read newest first and handed over oldest first, as the claim's handover history is.
  const history = await rowsOf(db, `SELECT id, action, actor, evidence, at, <string>at AS cat FROM audit
    WHERE task = $task AND !string::starts_with(action, 'ops_') ORDER BY at DESC, id DESC LIMIT ${HANDOVER_ROWS};`, { task });
  return findingsFromHistory(history);
}

/**
 * The values a message of one task renders with for one employee. The board's outbox and the owner's edit of it both take their
 * values here, so the text the owner edits is the text the board shows. Undefined when the view lacks the employee's comm dir.
 */
export function renderContextFor(view: BoardView, employeeId: string,
  task: { taskId: string; step: MessageStep; acceptanceCriteria: unknown; findingsFile?: string }): RenderContext | undefined {
  const commDir = view.employees[employeeId]?.commDir;
  if (!commDir) return undefined;
  const acId = acIdOf(task.step, task.acceptanceCriteria);
  return {
    sckBin: (view.employees[employeeId]?.env ?? view.env).sckBin, commDir, taskId: task.taskId,
    ...(task.findingsFile ? { findingsFile: task.findingsFile } : {}),
    ...(acId ? { acId } : {}),
  };
}

/** The owner board, read from the database and the scheduler's latest view. Read-only. */
export async function readBoard(db: Surreal, opts: { now?: number; activeOnly?: boolean } = {}): Promise<OwnerBoard> {
  const now = opts.now ?? Date.now();
  const nowSec = Math.floor(now / 1000);
  const unsentWhere = opts.activeOnly ? "state != 'sent' AND task.state NOT IN ['done', 'void']" : "state != 'sent'";
  const [viewRows, beats, employeeRows, openRows, recentRows, policyRows, unsentRows, ownerLangRows] = await db.query<
    [Array<{ json?: string }>, Row[], Row[], Row[], Row[], Row[], Row[], unknown[]]
  >([
    'SELECT json, at FROM company_meta WHERE id = company_meta:board_view OR kind = "runner_board" ORDER BY at DESC;',
    'SELECT runner, host, version, at FROM runner_heartbeat ORDER BY at DESC LIMIT 1;',
    `SELECT id, role, def, provider, model, idle_since, lane FROM employee
      WHERE revoked != true AND retired != true AND (def != NONE OR paseo_agent_id != NONE) ORDER BY id;`,
    `SELECT id, title, state, reviewer_role, current_employee, lease_expires_at, project, worktree, acceptance_criteria
      FROM task WHERE state IN ['ready', 'doing', 'review'] OR current_employee != NONE;`,
    `SELECT task, actor, action, at FROM audit WHERE !string::starts_with(action, 'ops_')
      ORDER BY at DESC LIMIT ${BOARD_RECENT_ROWS};`,
    'SELECT agent, lang FROM agent_policy;',
    `SELECT id, task, step, state, hold, hold_reason, body, body_verbatim, lang, lang_chosen, translated_text, translated_from_hash, created_at
      FROM outbound_message WHERE ${unsentWhere} ORDER BY created_at DESC;`,
    'SELECT VALUE owner_lang FROM company_meta:config;',
  ].join('\n'));
  const view = parseBoardViewRows(viewRows);
  const unsent = unsentRows ?? [];
  const rawLang = ownerLangRows?.[0];
  const ownerLang = typeof rawLang === 'string' && LANG_CODE.test(rawLang) ? rawLang : OWNER_LANG_DEFAULT;
  const tasks = new Map((openRows ?? []).map(row => [keyOf(row.id), row] as const));
  const previewIds = [...new Map(unsent.map(row => [keyOf(row.task), row.task])).values()];
  const holders = (openRows ?? []).filter(row => row.current_employee && OPEN_STATES.includes(String(row.state)));

  // The queue as it stands now: only items whose task still waits for the same phase and has no holder.
  const queue = (view?.queue ?? []).filter(item => {
    const row = tasks.get(item.taskId);
    if (!row || row.current_employee) return false;
    return item.phase === 'review' ? row.state === 'review' && row.reviewer_role !== 'owner' : row.state === 'ready' || row.state === 'doing';
  });
  const positionOf = new Map(queue.map((item, index) => [`${item.taskId}:${item.phase}`, index + 1] as const));

  // Only the tasks this board shows in detail are read further: each holder's and each queued item's.
  const focus = new Map<string, Row>();
  for (const row of holders) focus.set(keyOf(row.id), row);
  for (const item of queue) {
    const row = tasks.get(item.taskId);
    if (row) focus.set(item.taskId, row);
  }
  const focusIds = [...focus.values()].map(row => row.id);
  const outside = new Map<string, unknown>();
  for (const row of [...(recentRows ?? []), ...unsent]) if (row.task && !tasks.has(keyOf(row.task))) outside.set(keyOf(row.task), row.task);

  const stmts: string[] = [];
  const vars: Record<string, unknown> = {};
  let previewIdx = -1, returnsIdx = -1, outsideIdx = -1;
  if (previewIds.length) {
    previewIdx = stmts.length;
    stmts.push('SELECT id, title, context, requirement, resources, acceptance_text FROM task WHERE id IN $previewIds;');
    vars.previewIds = previewIds;
  }
  if (focusIds.length) {
    returnsIdx = stmts.length;
    stmts.push("SELECT task FROM audit WHERE task IN $focusIds AND action IN ['return', 'owner_reject'];");
    vars.focusIds = focusIds;
  }
  if (outside.size) {
    outsideIdx = stmts.length;
    stmts.push('SELECT id, title FROM task WHERE id IN $outsideIds;');
    vars.outsideIds = [...outside.values()];
  }
  const claimIdxs: number[] = [];
  const progressIdxs: number[] = [];
  holders.forEach((row, index) => {
    const varName = `holder${index}`;
    vars[varName] = row.id;
    claimIdxs.push(stmts.length);
    stmts.push(`SELECT at FROM audit WHERE task = $${varName} AND action = 'claim' ORDER BY at DESC LIMIT 1;`);
    progressIdxs.push(stmts.length);
    stmts.push(`SELECT action, evidence, at FROM audit WHERE task = $${varName} AND action != 'claim' AND !string::starts_with(action, 'ops_') ORDER BY at DESC LIMIT 1;`);
  });

  const batch = stmts.length ? await db.query<Row[][]>(stmts.join('\n'), vars) : [];
  const previewRows = previewIdx >= 0 ? (batch[previewIdx] ?? []) : [];
  const returns = returnsIdx >= 0 ? (batch[returnsIdx] ?? []) : [];
  const outsideRows = outsideIdx >= 0 ? (batch[outsideIdx] ?? []) : [];
  const contexts = new Map(previewRows.map(row => [keyOf(row.id), workContext({ task: row as never }, 'preview', now)]));
  const leaseFacts = new Map<string, { claimAt?: number; progress?: BoardProgress }>();
  holders.forEach((row, index) => {
    const claimRow = batch[claimIdxs[index]!]?.[0];
    const last = batch[progressIdxs[index]!]?.[0];
    leaseFacts.set(keyOf(row.id), {
      claimAt: dateMs(claimRow?.at),
      ...(last ? { progress: { at: dateMs(last.at) ?? 0, action: String(last.action), label: labelOf(String(last.action)), summary: summaryOf(last.evidence) } } : {}),
    });
  });

  const returned = new Set(returns.map(row => keyOf(row.task)));
  // The newest unsent message of each task and step: the draft a dispatch of that step would send. `unsent` is newest first.
  const draftOf = new Map<string, Row>();
  for (const row of unsent) {
    const key = `${keyOf(row.task)}:${String(row.step)}`;
    if (!draftOf.has(key)) draftOf.set(key, row);
  }
  const stepOf = (taskId: string): MessageStep => stepOfTask(String(tasks.get(taskId)?.state), returned.has(taskId));

  // Each employee's language: agent_policy is keyed by role, so an employee takes its role's language. A role without one gets no
  // translation rows.
  const langByRole = new Map<string, string>();
  for (const row of policyRows ?? []) {
    // A role that speaks the owner's language gets no translation (see OutboundMessageStore.langOf).
    if (typeof row.lang === 'string' && row.lang && !langMatches(row.lang, ownerLang)) langByRole.set(String(row.agent), row.lang);
  }
  const roleOfEmployee = new Map((employeeRows ?? []).map(row => [keyOf(row.id), String(row.role ?? '')] as const));
  const langOf = { get: (employeeId: string): string | undefined => langByRole.get(roleOfEmployee.get(employeeId) ?? '') };
  // Titles of the tasks the board names only through activity or messages, outside the open set.
  const titles = new Map<string, string>();
  for (const row of outsideRows) {
    titles.set(keyOf(row.id), String(row.title ?? ''));
  }
  const titleOf = (taskId: string): string => String(tasks.get(taskId)?.title ?? titles.get(taskId) ?? '');
  // A message row. The employee is named only when the caller knows the holder: a queued task has none, so it gets no translation.
  const messageOf = (row: Row, employeeId?: string): BoardMessageRow => {
    const taskId = keyOf(row.task);
    const message = deliveryFieldsOf(row);
    const translation = translationOf(message, employeeId ? langOf.get(employeeId) : undefined, text => text);
    return {
      messageId: keyOf(row.id), taskId, title: titleOf(taskId), step: String(row.step) as MessageStep,
      state: row.state === 'held' ? 'held' : 'draft', hold: row.hold === true, body: message.body,
      ...(typeof row.hold_reason === 'string' && row.hold === true ? { holdReason: row.hold_reason } : {}),
      context: contexts.get(taskId),
      ...(translation ? { lang: translation.lang, translation } : {}),
      ...(employeeId ? { employeeId } : {}),
      editable: true,
    };
  };
  // The owner's hold on the message a dispatch of this task would send next. The tick never claims for a held message.
  const heldAt = (taskId: string): boolean => {
    const draft = draftOf.get(`${taskId}:${stepOf(taskId)}`);
    return draft !== undefined && (draft.hold === true || draft.state === 'held');
  };
  // The translation gate on the message a dispatch of this task would send next, for an employee with this language (undefined: a queued
  // item with no holder). Judged as the dispatch judges it (OutboundMessageStore.awaitingTranslation): with no draft, a fresh one comes
  // with the employee's language and no translation, so an employee with a language waits.
  const awaitingAt = (taskId: string, employeeLang: string | undefined): boolean => {
    const draft = draftOf.get(`${taskId}:${stepOf(taskId)}`);
    if (!draft) return Boolean(employeeLang);
    return !deliveryOf(deliveryFieldsOf(draft), employeeLang).ok;
  };

  // A rework message waits a bounded time for the analysis of the return it answers, judged as the dispatch judges it.
  // A rework message names the findings file of the newest return.
  const analysing = new Set<string>();
  const findingsFile = new Map<string, string>();
  const store = new OutboundMessageStore(db);
  const reworkFocus = [...focus.keys()].filter(taskId => stepOf(taskId) === 'rework');
  const outboxTasks = new Set<string>();
  for (const row of employeeRows ?? []) {
    for (const entry of view?.employees[keyOf(row.id)]?.next ?? []) {
      if (positionOf.has(`${entry.taskId}:${entry.phase}`)) outboxTasks.add(entry.taskId);
    }
  }
  const returnedFocus = [...outboxTasks].filter(taskId => returned.has(taskId) && focus.has(taskId));
  await Promise.all([
    ...reworkFocus.map(async taskId => {
      if (await store.awaitingAnalysis(taskId, 'rework').catch(() => false)) analysing.add(taskId);
    }),
    returnedFocus.length ? (async () => {
      const fStmts: string[] = [];
      const fVars: Record<string, unknown> = {};
      returnedFocus.forEach((taskId, i) => {
        fVars[`rt${i}`] = focus.get(taskId)!.id;
        fStmts.push(`SELECT id, action, actor, evidence, at, <string>at AS cat FROM audit WHERE task = $rt${i} AND !string::starts_with(action, 'ops_') ORDER BY at DESC, id DESC LIMIT ${HANDOVER_ROWS};`);
      });
      const fBatch = await db.query<Row[][]>(fStmts.join('\n'), fVars);
      returnedFocus.forEach((taskId, i) => {
        const file = findingsFromHistory(fBatch[i] ?? []);
        if (file) findingsFile.set(taskId, file);
      });
    })() : Promise.resolve(),
  ]);

  // The text a dispatch of this task to this employee would send now: the same render and join the send path makes. Undefined when the
  // view lacks the employee's comm dir or the task has no draft for its next step, so the board shows nothing it cannot render exactly.
  const outboxOf = (employeeId: string, taskId: string): BoardOutboxRow | undefined => {
    const row = tasks.get(taskId);
    if (!view || !row) return undefined;
    const step = stepOf(taskId);
    const draft = draftOf.get(`${taskId}:${step}`);
    if (!draft) return undefined;
    const ctx = renderContextFor(view, employeeId, { taskId, step, acceptanceCriteria: row.acceptance_criteria, findingsFile: findingsFile.get(taskId) });
    if (!ctx) return undefined;
    const workdir = workdirOf(row.worktree);
    const message = deliveryFieldsOf(draft);
    const edited = { bodyVerbatim: draft.body_verbatim === true };
    // The translation rendered the same way: a translated dispatch names the same paths, workdir line included.
    const translation = translationOf(message, langOf.get(employeeId), text => dispatchText(renderDispatchBody(text, edited, ctx), workdir));
    return { messageId: keyOf(draft.id), taskId, title: String(row.title ?? ''), step,
      context: contexts.get(taskId),
      body: dispatchText(renderDispatchBody(message.body, edited, ctx), workdir), workdirPending: workdir === undefined, hold: heldAt(taskId), lang: ownerLang, editable: true,
      ...(typeof draft.hold_reason === 'string' && heldAt(taskId) ? { holdReason: draft.hold_reason } : {}),
      ...(translation ? { translation } : {}) };
  };

  const employees: BoardEmployee[] = (employeeRows ?? []).map(row => {
    const id = keyOf(row.id);
    const lease = holders.find(task => keyOf(task.current_employee) === id);
    const leaseTask = lease ? keyOf(lease.id) : undefined;
    const facts = leaseTask ? leaseFacts.get(leaseTask) : undefined;
    const expires = lease?.lease_expires_at;
    const doing: BoardNow = lease && leaseTask
      ? {
        state: 'leased', taskId: leaseTask, title: String(lease.title ?? ''), phase: String(lease.state) === 'review' ? 'review' : 'execute',
        ...(facts?.claimAt !== undefined ? { leaseStartedAt: facts.claimAt, elapsedSeconds: Math.max(0, Math.floor((now - facts.claimAt) / 1000)) } : {}),
        ...(typeof expires === 'number' ? { leaseExpiresAt: expires * 1000 } : {}),
        leaseActive: typeof expires === 'number' && expires > nowSec,
        ...(facts?.progress ? { progress: facts.progress } : {}),
      }
      : { state: 'idle', ...(typeof row.idle_since === 'number' ? { idleSeconds: Math.max(0, nowSec - row.idle_since) } : {}) };
    const next: BoardNextRow[] = (view?.employees[id]?.next ?? []).flatMap(entry => {
      const position = positionOf.get(`${entry.taskId}:${entry.phase}`);
      if (position === undefined) return [];
      const held = heldAt(entry.taskId);
      const awaiting = awaitingAt(entry.taskId, langOf.get(id));
      const analysis = analysing.has(entry.taskId);
      const eligible = entry.eligible && !held && !awaiting && !analysis;
      return [{ taskId: entry.taskId, title: String(tasks.get(entry.taskId)?.title ?? ''), phase: entry.phase, position, eligible,
        reason: boardReason(position, eligible, held ? HELD_TEXT : awaiting ? AWAITING_TRANSLATION_TEXT : analysis ? AWAITING_ANALYSIS_TEXT : entry.body) }];
    });
    // The holder's message went out at its claim, so the outbox holds only what would go to this employee next.
    const outbox = next.flatMap(entry => {
      const message = outboxOf(id, entry.taskId);
      return message ? [message] : [];
    });
    const project = lease?.project ? keyOf(lease.project) : projectOfLane(row.lane);
    return {
      id, name: row.def ? keyOf(row.def) : String(row.role ?? id), role: String(row.role ?? ''),
      ...(row.def ? { def: keyOf(row.def) } : {}),
      ...(row.provider ? { provider: String(row.provider) } : {}),
      ...(row.model ? { model: String(row.model) } : {}),
      ...(project ? { project } : {}),
      now: doing, next, outbox,
    };
  });

  const unassigned: BoardUnassignedRow[] = queue.map((item, index) => {
    const position = index + 1;
    const held = heldAt(item.taskId);
    // A queued item has no holder yet: the instance spawned for it takes its role's language.
    const awaiting = awaitingAt(item.taskId, langByRole.get(String(item.role ?? '')));
    const analysis = analysing.has(item.taskId);
    const eligible = item.eligible && !held && !awaiting && !analysis;
    const draft = draftOf.get(`${item.taskId}:${stepOf(item.taskId)}`);
    return { taskId: item.taskId, title: String(tasks.get(item.taskId)?.title ?? item.title), phase: item.phase, position,
      blocked: item.blocked || held || awaiting || analysis, eligible, reason: boardReason(position, eligible, held ? HELD_TEXT : awaiting ? AWAITING_TRANSLATION_TEXT : analysis ? AWAITING_ANALYSIS_TEXT : item.body),
      ...(draft ? { message: messageOf(draft) } : {}) };
  });

  // Every unsent message, ordered by task title, then task, step and creation. A holder's messages name the holder's language.
  const stepRank = (step: unknown): number => {
    const rank = STEP_ORDER.indexOf(String(step));
    return rank === -1 ? STEP_ORDER.length : rank;
  };
  const messages: BoardMessageRow[] = [...unsent]
    .sort((a, b) => byText(titleOf(keyOf(a.task)), titleOf(keyOf(b.task))) || byText(keyOf(a.task), keyOf(b.task))
      || stepRank(a.step) - stepRank(b.step) || (dateMs(a.created_at) ?? 0) - (dateMs(b.created_at) ?? 0))
    .map(row => {
      const holder = tasks.get(keyOf(row.task))?.current_employee;
      return messageOf(row, holder ? keyOf(holder) : undefined);
    });

  const recent: BoardActivity[] = (recentRows ?? []).map(row => {
    const taskId = row.task ? keyOf(row.task) : undefined;
    const taskTitle = taskId ? (tasks.has(taskId) ? String(tasks.get(taskId)?.title ?? '') : titles.get(taskId)) : undefined;
    return { at: dateMs(row.at) ?? 0, actor: keyOf(row.actor), action: String(row.action), label: labelOf(String(row.action)),
      ...(taskId ? { taskId } : {}), ...(taskTitle !== undefined ? { taskTitle } : {}) };
  });

  const beat = (beats ?? [])[0];
  const beatAt = dateMs(beat?.at);
  const runner: BoardRunner = beat === undefined ? { state: 'unknown' } : {
    state: beatAt !== undefined && now - beatAt <= RUNNER_STALE_MS ? 'online' : 'offline',
    id: String(beat.runner ?? ''), host: String(beat.host ?? ''), version: String(beat.version ?? ''),
    ...(beatAt !== undefined ? { at: beatAt } : {}),
  };
  return {
    at: now,
    ...(view ? { scheduler: { at: view.at, ageMs: Math.max(0, now - view.at) } } : {}),
    runner, employees, unassigned, recent, messages,
  };
}
