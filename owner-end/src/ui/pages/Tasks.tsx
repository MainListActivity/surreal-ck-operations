import { useLiveRefresh } from '../realtime.ts';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { outcomeText, runCommand } from '../api.ts';
import { useDispatchStall, useTasks } from '../store.ts';
import {
  incidentEscalationBadge, isIncidentRed, summarizeDispatchStall, type DispatchStallView,
} from '../../../../src/incident-escalation-shared.ts';
import {
  Badge, Dialog, EmptyState, ErrorState, Field, FilterTabs, Loading, NoticeLine, PageHeader, Pre, RoleSelect, Section, roleText, timeText, useAction,
} from '../common.tsx';
import { taskTone } from '../iteration.ts';
import { TASK_STATE_ZH, hrefOf, taskIdOf, validateReassign, validateTaskForm, type Route, type TaskFormValues } from '../model.ts';

interface TaskRow {
  id?: unknown;
  title?: string;
  state?: string;
  executor_role?: string;
  reviewer_role?: string;
  type?: string;
  parent?: unknown;
  runtime_execution?: { state: string; attempts?: number; error?: string };
  [key: string]: unknown;
}

interface AuditRow { id?: unknown; action?: string; actor?: unknown; at?: unknown; evidence?: string }
interface AnalysisRow { status: string; summary: string; needs: string[]; next: string; confidence: string; lowReason?: string }
interface TaskDetail { task: TaskRow; audit?: AuditRow[]; messages?: unknown[]; translations?: Record<string, string>; analyses?: Record<string, AnalysisRow>; turns?: TurnRow[] }
interface TurnRow { employee: string; runtime: string; state: string; startedAt: number; lastActivityAt: number; actionsDropped?: number;
  actions: Array<{ at: number; tool: string; text: string; state: 'running' | 'ok' | 'failed'; endedAt?: number }> }
const ANALYSIS_STATUS_ZH: Record<string, string> = { completed: '已按验收完成', partial: '部分完成', blocked: '受阻', rejected: '被退回' };

/** 审计编号的键部分（JSON 里是 `audit:xxx` 或 `audit:⟨xxx⟩`），用来找它的译文。 */
const auditKey = (id: unknown): string => String(id ?? '').replace(/^audit:/, '').replace(/^⟨(.*)⟩$/, '$1');

const EMPTY_FORM: TaskFormValues = { title: '', requirement: '', resources: '', acceptanceText: '', executorRole: '', reviewerRole: '', type: '' };

const GROUPS: ReadonlyArray<{ id: string; label: string; states?: string[] }> = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中', states: ['doing', 'review'] },
  { id: 'waiting', label: '待领取', states: ['ready', 'planned'] },
  { id: 'blocked', label: '受阻', states: ['blocked'] },
  { id: 'done', label: '已完成', states: ['done'] },
  { id: 'void', label: '已作废', states: ['void'] },
];
const inGroup = (state: string | undefined, group: string) => {
  const g = GROUPS.find(x => x.id === group);
  return !g?.states || g.states.includes(state ?? '');
};

const ACTION_ZH: Record<string, string> = {
  create: '创建', claim: '领取', checkpoint: '更新进度', submit: '提交交付', review: '复核', return: '退回返工', block: '报告受阻', approve: '通过', accept: '验收通过', reject: '退回', reassign: '改派', void: '作废', release: '释放', revoked: '中止这一轮', owner_note: '老板插话', owner_reply: '老板答复',
  incident_escalated: '严重故障单升级', incident_recovered: '告警恢复', incident_drill_closed: '演练单关闭',
};

export function TasksPage({ route }: { route: Route }) {
  return route.id ? <TaskDetailPage key={route.id} taskId={route.id} /> : <TaskList route={route} />;
}

function TaskList({ route }: { route: Route }) {
  const shared = useTasks();
  const tasks = shared.data as TaskRow[] | undefined;
  const error = shared.error;
  const stall = summarizeDispatchStall(useDispatchStall().data as DispatchStallView | undefined, Date.now());
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const group = GROUPS.some(g => g.id === route.params.s) ? route.params.s! : 'all';
  const counts = useMemo(() => Object.fromEntries(GROUPS.map(g => [g.id, (tasks ?? []).filter(t => inGroup(t.state, g.id)).length])), [tasks]);
  const needle = query.trim().toLowerCase();
  const rows = (tasks ?? []).filter(t => inGroup(t.state, group) && (!needle || (t.title ?? '').toLowerCase().includes(needle) || taskIdOf(t).includes(needle)));

  return (
    <div class="page">
      <PageHeader
        title="执行任务"
        description="任务完成表示执行与复核结束，不代表已上线。"
        actions={<button type="button" class="primary" onClick={() => setCreating(true)}>新建任务</button>}
      />
      {stall ? (
        <div class="notice err incident-stall" role="alert">
          <span class="notice-icon" aria-hidden="true">!</span>
          <span class="notice-text">派工停滞：{stall.reasonText} · {stall.durationText}</span>
        </div>
      ) : null}
      <div class="toolbar">
        <FilterTabs label="按任务状态筛选" value={group} onChange={id => { location.hash = hrefOf('tasks', undefined, { s: id === 'all' ? undefined : id }); }}
          items={GROUPS.map(g => ({ id: g.id, label: g.label, count: counts[g.id] ?? 0 }))} />
        <label class="search">
          <span class="visually-hidden">搜索任务</span>
          <input type="search" placeholder="搜索任务标题或编号" value={query} onInput={e => setQuery(e.currentTarget.value)} />
        </label>
      </div>
      {error ? <ErrorState message={error} onRetry={() => void shared.reload()} /> : null}
      {!tasks && !error ? <Loading label="正在读取任务…" rows={5} /> : null}
      {tasks && !rows.length ? (
        <EmptyState title={tasks.length ? '没有符合条件的任务' : '还没有执行任务'}>
          {tasks.length ? '换一个状态或搜索词看看。' : '需求确认开工后，Agent 拆出的任务会出现在这里。'}
        </EmptyState>
      ) : null}
      {rows.length ? (
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th scope="col">任务</th><th scope="col">状态</th><th scope="col">执行岗</th><th scope="col">复核岗</th><th scope="col">类型</th></tr></thead>
            <tbody>
              {rows.map(t => {
                const id = taskIdOf(t);
                const escalation = incidentEscalationBadge(t);
                return (
                  <tr key={id} class={isIncidentRed(t) ? 'is-red' : t.state === 'blocked' ? 'is-blocked' : undefined}>
                    <td class="cell-title"><a class="row-link" href={hrefOf('tasks', id)}>{t.title || id}</a>{escalation ? <span class={`tag ${escalation.tone === 'red' ? 'danger' : 'warn'} incident-escalation-tag`}>{escalation.text}</span> : null}<span class="cell-sub" title={id}><code>#{id.slice(0, 8)}</code></span></td>
                    <td data-label="状态"><Badge tone={taskTone(t.state)}>{TASK_STATE_ZH[t.state ?? ''] ?? t.state ?? '未知'}</Badge></td>
                    <td data-label="执行岗">{roleText(t.executor_role)}</td>
                    <td data-label="复核岗">{roleText(t.reviewer_role)}</td>
                    <td data-label="类型">{t.type ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {creating ? (
        <Dialog wide title="新建执行任务" onClose={() => setCreating(false)}>
          <p class="hint">直接派给员工执行。还没决定要不要做的事，请先放进<a href="#requirements">需求</a>，由你确认后再开工。</p>
          <TaskForm onDone={() => { setCreating(false); void shared.reload(); }} onCancel={() => setCreating(false)} />
        </Dialog>
      ) : null}
    </div>
  );
}

function TaskDetailPage({ taskId }: { taskId: string }) {
  const dispatchStall = useDispatchStall();
  const [detail, setDetail] = useState<TaskDetail>();
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [panel, setPanel] = useState<'subtask' | 'reassign' | 'void' | 'stop' | 'interject' | null>(null);
  const [notice, setNotice] = useState<string>('');

  useEffect(() => {
    let active = true;
    setError('');
    void runCommand<TaskDetail>('task.detail', { taskId }).then(out => {
      if (!active) return;
      if (out.kind === 'ok') setDetail(out.result);
      else setError(outcomeText(out, ''));
    }).catch(() => active && setError('任务详情读取失败'));
    return () => { active = false; };
  }, [taskId, tick]);

  useLiveRefresh(['task','audit','outbound_message'], () => setTick(t => t + 1), !panel);
  const crumbs = [{ label: '执行任务', href: '#tasks' }];
  if (error && !detail) return <div class="page"><PageHeader title="任务详情" crumbs={crumbs} /><ErrorState title="没有读取到这个任务" message={error} onRetry={() => setTick(t => t + 1)} /></div>;
  if (!detail) return <div class="page"><PageHeader title="任务详情" crumbs={crumbs} /><Loading label="正在读取任务…" rows={5} /></div>;

  const t = detail.task;
  const escalation = incidentEscalationBadge(t);
  const stall = summarizeDispatchStall(dispatchStall.data as DispatchStallView | undefined, Date.now());
  const text = (key: string) => (typeof t[key] === 'string' && (t[key] as string).trim() ? t[key] as string : undefined);
  const description = text('requirement');
  const resources = text('resources');
  const acceptance = text('acceptance_text') ?? text('acceptanceText') ?? text('acceptance');
  const parent = t.parent ? taskIdOf({ id: t.parent }) : undefined;
  const done = (message: string) => { setPanel(null); setNotice(message); setTick(x => x + 1); };

  return (
    <div class="page detail-page">
      <PageHeader
        crumbs={crumbs}
        title={t.title || taskId}
        meta={(
          <>
            <Badge tone={taskTone(t.state)}>{TASK_STATE_ZH[t.state ?? ''] ?? t.state ?? '未知'}</Badge>
            <span>执行：{roleText(t.executor_role)}</span>
            <span>复核：{roleText(t.reviewer_role)}</span>
            <code>{taskId}</code>
          </>
        )}
        actions={<button type="button" class="ghost" onClick={() => setTick(x => x + 1)}>刷新</button>}
      />
      {escalation ? (
        <div class={`callout ${escalation.tone === 'red' ? 'tone-red' : 'tone-warn'}`} role="alert">
          <div class="callout-body">
            <p class="callout-title">{escalation.text}</p>
            <div class="callout-text">
              <p>建单后无人接单的按时长升级；{typeof t.incident_substitute === 'string' && t.incident_substitute ? `替补员工 ${t.incident_substitute}` : '未找到替补，仅提升优先级'}。高级别升级不改变任务状态，也不关闭任务。</p>
              {stall ? <p>派工停滞：{stall.reasonText} · {stall.durationText}</p> : null}
            </div>
          </div>
        </div>
      ) : null}
      {t.runtime_execution ? <p class="hint">执行端：{
        ({ reserved: '已预留，等待启动确认', running: '执行中', collecting: '正在保存结果', pending: '结果已保存，自动处理中',
          settled: '结果已入库', interrupted: '本轮中断，等待恢复', superseded: '执行批次已被接替', attention: '等待处理' } as Record<string, string>)[t.runtime_execution.state]
          ?? t.runtime_execution.state
      }{t.runtime_execution.attempts ? ` · 已重试 ${t.runtime_execution.attempts} 次` : ''}
      {t.runtime_execution.error ? ` · ${t.runtime_execution.error}` : ''}</p> : null}
      {notice ? <NoticeLine notice={{ tone: 'ok', text: notice }} onClose={() => setNotice('')} /> : null}
      {t.state === 'blocked' ? <div class="callout tone-blocked"><div class="callout-body"><p class="callout-title">任务受阻</p><div class="callout-text"><p>查看下方进展记录了解原因；可以改派岗位，或作废后重新拆分。</p></div></div></div> : null}

      <div class="detail-grid">
        <div class="detail-main">
          <Section title="任务说明">{description ? <p class="prose">{description}</p> : <p class="hint">没有填写说明。</p>}</Section>
          {resources ? <Section title="可以用什么"><p class="prose">{resources}</p></Section> : null}
          <Section title="验收标准">{acceptance ? <p class="prose">{acceptance}</p> : <p class="hint">没有填写验收标准。</p>}</Section>
          <Section title="进展记录" hint="领取、进度、提交与复核，新的在下。">
            {detail.audit?.length ? (
              <ol class="timeline">
                {detail.audit.map((a, i) => (
                  <li key={i}>
                    <time>{timeText(a.at)}</time>
                    <span><strong>{ACTION_ZH[a.action ?? ''] ?? a.action ?? '—'}</strong> · {String(a.actor ?? '')}{a.evidence ? <Evidence text={a.evidence} translated={detail.translations?.[auditKey(a.id)]} /> : null}
                      <Analysis value={detail.analyses?.[auditKey(a.id)]} /></span>
                  </li>
                ))}
              </ol>
            ) : <p class="hint">还没有进展记录。</p>}
          </Section>
          <Section title="动作记录" hint="每一轮里员工做了什么：执行的命令、读写的文件、搜索和通道的每一步。只留一行摘要，不存文件内容和命令输出；保留 7 天。">
            {detail.turns?.length ? detail.turns.map((turn, n) => (
              <details key={n} class="original" open={turn.state === 'running' || n === detail.turns!.length - 1}>
                <summary>第 {n + 1} 轮 · {turn.employee} · {TURN_STATE_ZH[turn.state] ?? turn.state} · {timeText(turn.startedAt)} 开始 · {turn.actions.length} 个动作{turn.actionsDropped ? `（更早的 ${turn.actionsDropped} 个未保留）` : ''}</summary>
                {turn.actions.length ? (
                  <ol class="timeline">
                    {turn.actions.map((action, i) => (
                      <li key={i}>
                        <time>{timeText(action.at)}</time>
                        <span>{action.text}{action.state === 'failed' ? <strong> · 失败</strong> : action.state === 'running' ? ' · 进行中' : ''}</span>
                      </li>
                    ))}
                  </ol>
                ) : <p class="hint">这一轮没有记录到动作。</p>}
              </details>
            )) : <p class="hint">还没有动作记录（任务还没开始，或已超过 7 天）。</p>}
          </Section>
          <details class="raw-details">
            <summary>原始数据（排障用）</summary>
            <Pre value={detail} />
          </details>
        </div>
        <aside class="detail-side" aria-label="任务操作">
          <Section title="概要">
            <dl class="facts">
              <dt>状态</dt><dd>{TASK_STATE_ZH[t.state ?? ''] ?? t.state}</dd>
              <dt>执行岗</dt><dd>{roleText(t.executor_role)} <small class="hint">{t.executor_role}</small></dd>
              <dt>复核岗</dt><dd>{roleText(t.reviewer_role)} <small class="hint">{t.reviewer_role}</small></dd>
              {t.type ? <><dt>类型</dt><dd>{t.type}</dd></> : null}
              {parent ? <><dt>父任务</dt><dd><a href={hrefOf('tasks', parent)}>{parent}</a></dd></> : null}
              <dt>派工消息</dt><dd>{detail.messages?.length ? <a href="#messages">{detail.messages.length} 条</a> : '无'}</dd>
            </dl>
          </Section>
          <Section title="操作">
            <div class="action-stack">
              <button type="button" disabled={t.state === 'void' || t.state === 'done'} onClick={() => setPanel('interject')}>插话…</button>
              <button type="button" disabled={t.state === 'void' || t.state === 'done'} onClick={() => setPanel('stop')}>中止或暂停…</button>
              <button type="button" onClick={() => setPanel('subtask')}>加子任务</button>
              <button type="button" onClick={() => setPanel('reassign')}>改派岗位</button>
              <button type="button" class="danger" disabled={t.state === 'void'} onClick={() => setPanel('void')}>作废任务…</button>
            </div>
          </Section>
        </aside>
      </div>

      {panel === 'subtask' ? (
        <Dialog wide title="加子任务" onClose={() => setPanel(null)}>
          <TaskForm parent={taskId} onDone={() => done('已添加子任务')} onCancel={() => setPanel(null)} />
        </Dialog>
      ) : null}
      {panel === 'reassign' ? (
        <Dialog title="改派岗位" onClose={() => setPanel(null)}>
          <ReassignForm taskId={taskId} current={t} onDone={() => done('已改派')} onCancel={() => setPanel(null)} />
        </Dialog>
      ) : null}
      {panel === 'interject' ? (
        <Dialog title="插话" onClose={() => setPanel(null)}>
          <InterjectForm taskId={taskId} running={Boolean((t as { current_employee?: unknown }).current_employee)} onDone={text => done(text)} onCancel={() => setPanel(null)} />
        </Dialog>
      ) : null}
      {panel === 'stop' ? (
        <Dialog title="中止或暂停" onClose={() => setPanel(null)}>
          <StopForm taskId={taskId} running={Boolean((t as { current_employee?: unknown }).current_employee)} onDone={text => done(text)} onCancel={() => setPanel(null)} />
        </Dialog>
      ) : null}
      {panel === 'void' ? (
        <Dialog title="作废任务" tone="danger" onClose={() => setPanel(null)}>
          <VoidForm taskId={taskId} onDone={() => done('已作废')} onCancel={() => setPanel(null)} />
        </Dialog>
      ) : null}
    </div>
  );
}

export function TaskForm({ parent, onDone, onCancel }: { parent?: string; onDone(): void; onCancel?(): void }) {
  const [form, setForm] = useState<TaskFormValues>(EMPTY_FORM);
  const [problems, setProblems] = useState<string[]>([]);
  const { busy, notice, run } = useAction();
  const set = (key: keyof TaskFormValues) => (value: string) => setForm(prev => ({ ...prev, [key]: value }));

  const submit = (event: Event) => {
    event.preventDefault();
    const found = validateTaskForm(form);
    setProblems(found);
    if (found.length) return;
    void run('task.create', {
      title: form.title.trim(),
      requirement: form.requirement.trim(),
      ...(form.resources.trim() ? { resources: form.resources.trim() } : {}),
      acceptanceText: form.acceptanceText.trim(),
      executorRole: form.executorRole,
      reviewerRole: form.reviewerRole,
      ...(form.type.trim() ? { type: form.type.trim() } : {}),
      ...(parent ? { parent } : {}),
    }, parent ? '已添加子任务' : '已创建任务', () => {
      setForm(EMPTY_FORM);
      onDone();
    });
  };

  return (
    <form class="form" onSubmit={submit} noValidate>
      {parent ? <p class="hint">父任务：<code>{parent}</code></p> : null}
      <Field label="标题" required><input value={form.title} disabled={busy} onInput={e => set('title')(e.currentTarget.value)} /></Field>
      <Field label="做什么" required><textarea rows={4} value={form.requirement} disabled={busy} onInput={e => set('requirement')(e.currentTarget.value)} /></Field>
      <Field label="可以用什么" hint="可空；工具、账号、资料、参考实现。原样写进派工消息的“可以用”一段。"><textarea rows={2} value={form.resources} disabled={busy} onInput={e => set('resources')(e.currentTarget.value)} /></Field>
      <Field label="验收标准" required><textarea rows={3} value={form.acceptanceText} disabled={busy} onInput={e => set('acceptanceText')(e.currentTarget.value)} /></Field>
      <div class="grid-2">
        <Field label="执行岗" required><RoleSelect value={form.executorRole} disabled={busy} onChange={set('executorRole')} /></Field>
        <Field label="复核岗" required hint="执行岗与复核岗不能相同。"><RoleSelect value={form.reviewerRole} disabled={busy} withOwner onChange={set('reviewerRole')} /></Field>
      </div>
      <Field label="类型" hint="可空；填了则按该类型的路线派工。"><input value={form.type} disabled={busy} onInput={e => set('type')(e.currentTarget.value)} /></Field>
      {problems.length ? <ul class="errors" role="alert">{problems.map(p => <li key={p}>{p}</li>)}</ul> : null}
      <NoticeLine notice={notice} />
      <div class="button-row end">
        {onCancel ? <button type="button" disabled={busy} onClick={onCancel}>取消</button> : null}
        <button type="submit" class="primary" disabled={busy}>{parent ? '添加子任务' : '提交任务'}</button>
      </div>
    </form>
  );
}

function ReassignForm({ taskId, current, onDone, onCancel }: { taskId: string; current?: TaskRow; onDone(): void; onCancel(): void }) {
  const [executorRole, setExecutorRole] = useState('');
  const [reviewerRole, setReviewerRole] = useState('');
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const { busy, notice, run } = useAction();

  const submit = () => {
    const found = validateReassign({ executorRole, reviewerRole, note });
    setProblems(found);
    if (found.length) return;
    void run('task.reassign', {
      taskId,
      ...(executorRole ? { executorRole } : {}),
      ...(reviewerRole ? { reviewerRole } : {}),
      note: note.trim(),
    }, '已改派', () => { setNote(''); onDone(); });
  };

  return (
    <div class="form">
      <p class="hint">当前：执行 {roleText(current?.executor_role)} · 复核 {roleText(current?.reviewer_role)}。留空的岗位保持不变。</p>
      <div class="grid-2">
        <Field label="新执行岗"><RoleSelect value={executorRole} allowBlank blankText="保持不变" disabled={busy} onChange={setExecutorRole} /></Field>
        <Field label="新复核岗"><RoleSelect value={reviewerRole} allowBlank blankText="保持不变" withOwner disabled={busy} onChange={setReviewerRole} /></Field>
      </div>
      <Field label="改派原因" required><textarea rows={2} value={note} disabled={busy} onInput={e => setNote(e.currentTarget.value)} /></Field>
      {problems.length ? <ul class="errors" role="alert">{problems.map(p => <li key={p}>{p}</li>)}</ul> : null}
      <NoticeLine notice={notice} />
      <div class="button-row end">
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" class="primary" disabled={busy} onClick={submit}>改派</button>
      </div>
    </div>
  );
}

function VoidForm({ taskId, onDone, onCancel }: { taskId: string; onDone(): void; onCancel(): void }) {
  const [note, setNote] = useState('');
  const { busy, notice, run } = useAction();
  return (
    <div class="form">
      <p>作废后任务不再派工，且<strong>无法撤回</strong>。请写明原因（至少 2 个字）。</p>
      <Field label="作废原因" required><textarea rows={2} value={note} disabled={busy} onInput={e => setNote(e.currentTarget.value)} /></Field>
      <NoticeLine notice={notice} />
      <div class="button-row end">
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" class="danger" disabled={busy || note.trim().length < 2} onClick={() => void run('task.void', { taskId, note: note.trim() }, '已作废', () => { setNote(''); onDone(); })}>确认作废</button>
      </div>
    </div>
  );
}

/** 插话：老板的话随这张任务的下一条消息带给员工；也可以立即打断正在进行的这一轮。 */
function InterjectForm({ taskId, running, onDone, onCancel }: { taskId: string; running: boolean; onDone(text: string): void; onCancel(): void }) {
  const [text, setText] = useState('');
  const { busy, notice, run } = useAction();
  const send = (interrupt: boolean) => void run<{ interrupted?: boolean }>('task.interject', { taskId, text: text.trim(), interrupt }, '已记下', result => {
    setText(''); onDone(result?.interrupted ? '已插话并中止这一轮，带着这句话重新派工'
      : interrupt ? '已插话；这一轮刚好已经结束，没有打断，随下一条执行消息带给员工' : '已插话，随下一条执行消息带给员工');
  });
  return (
    <div class="form">
      <p>你的话会原样放在这张任务下一条执行或返工消息的最前面。{running ? '这一轮正在进行：可以等它结束后随下一条消息带上，也可以立即打断、带着这句话重新派工（这一轮已做的工作留在工作目录里，由下一轮接着做）。' : '任务现在没有人在做，下一次派工时带上。'}</p>
      <Field label="要说的话" required><textarea rows={3} value={text} disabled={busy} onInput={e => setText(e.currentTarget.value)} /></Field>
      <NoticeLine notice={notice} />
      <div class="button-row end">
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" class="primary" disabled={busy || text.trim().length < 2} onClick={() => send(false)}>随下一条消息带上</button>
        {running ? <button type="button" class="danger" disabled={busy || text.trim().length < 2} onClick={() => send(true)}>立即打断并重派</button> : null}
      </div>
    </div>
  );
}

/** 中止：停掉这一轮，任务回到队列重新派工。暂停：停掉这一轮，并把下一条消息扣住，放行才继续。 */
function StopForm({ taskId, running, onDone, onCancel }: { taskId: string; running: boolean; onDone(text: string): void; onCancel(): void }) {
  const [note, setNote] = useState('');
  const { busy, notice, run } = useAction();
  const stop = (hold: boolean) => void run('task.stop', { taskId, hold, ...(note.trim() ? { note: note.trim() } : {}) }, '已处理', () => {
    setNote(''); onDone(hold ? '已暂停：下一条消息已扣住，在派工消息页放行即恢复' : '已中止这一轮，任务回到队列');
  });
  return (
    <div class="form">
      <p>{running ? '这一轮正在进行。' : '任务现在没有人在做。'}<strong>中止</strong>会停掉这一轮，任务回到队列、由调度器重新派工。<strong>暂停</strong>在此基础上把下一条消息扣住，你在派工消息页放行后才继续。已做的工作留在工作目录里。</p>
      <Field label="原因（可不填）"><textarea rows={2} value={note} disabled={busy} onInput={e => setNote(e.currentTarget.value)} /></Field>
      <NoticeLine notice={notice} />
      <div class="button-row end">
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" disabled={busy || !running} onClick={() => stop(false)}>中止这一轮</button>
        <button type="button" class="primary" disabled={busy} onClick={() => stop(true)}>暂停</button>
      </div>
    </div>
  );
}

const TURN_STATE_ZH: Record<string, string> = { running: '进行中', completed: '已结束', failed: '失败', canceled: '已取消' };

/** 员工回报：有老板语言的译文时显示译文，原文折叠在下面。 */
/** 完工分析：模型读任务卡与这次结果写的判断。只供老板参考，不改派工消息，也不决定任务流转。 */
function Analysis({ value }: { value?: AnalysisRow }) {
  if (!value) return null;
  return (
    <details class="original" open={value.status !== 'completed' || value.confidence !== 'high'}>
      <summary>完工分析 · {ANALYSIS_STATUS_ZH[value.status] ?? value.status}{value.confidence === 'high' ? '' : ` · 把握不足${value.lowReason ? `（${value.lowReason}）` : ''}`}</summary>
      <span>{value.summary}</span>
      {value.needs.length ? <span><br />还缺：{value.needs.join('；')}</span> : null}
      {value.next ? <span><br />建议下一条消息的开头：{value.next}</span> : null}
    </details>
  );
}

function Evidence({ text, translated }: { text: string; translated?: string }) {
  if (!translated) return <span class="timeline-note">{text}</span>;
  return (
    <span class="timeline-note">
      {translated}
      <details class="original"><summary>原文</summary><span>{text}</span></details>
    </span>
  );
}
