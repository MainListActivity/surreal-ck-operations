import { useLiveRefresh } from '../realtime.ts';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { COMMAND_CATALOG } from '../../command-catalog.ts';
import { outcomeText, runCommand } from '../api.ts';
import { Empty, NoticeLine, PageHeader, Panel, Pre, timeText, useAction } from '../common.tsx';
import { catalogGroups, catalogTags, parseJsonObject } from '../model.ts';

interface JobRow {
  id: string;
  command: string;
  state: string;
  actorKind?: string;
  actor?: string;
  createdAt?: unknown;
  finishedAt?: unknown;
  error?: unknown;
}

interface AuditRow {
  at?: unknown;
  actorKind?: string;
  actor?: string;
  task?: string;
  command?: string;
  outcome?: string;
  reason?: string;
  summary?: string;
}

interface IdpStatus {
  configured?: Record<string, boolean>;
  tenantId?: string;
}

interface ClientSecret {
  clientId: string;
  clientSecret: string;
  note: string;
}

const OPS_SECTIONS = [['ops-commands', '命令目录'], ['ops-quota', '订阅额度'], ['ops-jobs', '执行端作业'], ['ops-audit', '审计'], ['ops-dual', '双身份协同'], ['ops-read', '只读查询'], ['ops-idp', '身份服务'], ['ops-cf', 'Cloudflare'], ['ops-write', '直接写库']] as const;

const CLIENT_ROLES = ['gateway', 'viewer', 'automation', 'runner', 'migrator', 'agentClaims'] as const;

export function OpsPage() {
  return (
    <div class="page">
      <PageHeader title="运维" description="排障与维护工具。直接写库默认折叠，执行前二次确认。" />
      <nav class="jump-bar" aria-label="页内导航">
        {OPS_SECTIONS.map(([id, label]) => (
          <a key={id} href="#ops" onClick={e => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }); }}>{label}</a>
        ))}
      </nav>
      <CommandPanel />
      <QuotaPanel />
      <JobsPanel />
      <AuditPanel />
      <DualCoordinationPanel />
      <ReadSqlPanel />
      <IdpPanel />
      <CfApiPanel />
      <DbWritePanel />
    </div>
  );
}

// ---- 命令面板：网关全部命令的用途与参数，只展示不执行 ----

function CommandPanel() {
  const [query, setQuery] = useState('');
  const groups = catalogGroups(COMMAND_CATALOG, query);
  return (
    <Panel id="ops-commands" title="命令面板" hint="网关的全部命令与参数。这里只展示，不执行。员工经 company_cmd 调用的也是这些命令，高危命令应先确认保护清单。">
      <label class="field">
        <span>搜索（命令名、用途或分组）</span>
        <input value={query} onInput={e => setQuery(e.currentTarget.value)} />
      </label>
      {groups.length === 0 ? <Empty>没有匹配的命令</Empty> : null}
      {groups.map(view => (
        <details key={view.group} open={query.trim() !== ''}>
          <summary>{view.group}（{view.commands.length}）</summary>
          <ul class="list compact">
            {view.commands.map(spec => (
              <li key={spec.command} class="row">
                <div class="row-main">
                  <code>{spec.command}</code>
                  <span>{spec.title}</span>
                  {catalogTags(spec).map(tag => <span key={tag} class={tag === '高危' ? 'tag danger' : 'tag'}>{tag}</span>)}
                </div>
                <div class="hint">参数：{spec.params}</div>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </Panel>
  );
}

// ---- 双身份协同：老板命令执行及完整业务审计（不经过旧员工任务） ----

function DualCoordinationPanel() {
  const [coordinatorSub, setCoordinatorSub] = useState('');
  const [executorSub, setExecutorSub] = useState('');
  const [project, setProject] = useState('');
  const [taskId, setTaskId] = useState('');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [opened, setOpened] = useState<unknown>();
  const [audit, setAudit] = useState<Record<string,unknown>>();
  const pending=useRef<{body:string,key:string}|undefined>(undefined);
  const open = async () => {
    if (!coordinatorSub.trim() || !project.trim() || !message.trim() || (!taskId.trim() && !title.trim())) return;
    setBusy(true); setError(undefined); setOpened(undefined);
    try {
      const body={coordinatorSub:coordinatorSub.trim(),project:project.trim(),...(title.trim()?{title:title.trim()}:{}),message,
        ...(taskId.trim()?{taskId:taskId.trim()}:{}),};
      const serialized=JSON.stringify(body);
      if(pending.current?.body!==serialized)pending.current={body:serialized,key:crypto.randomUUID()};
      const out=await runCommand('mcp.coordination.open',{...body,requestKey:pending.current.key});
      if (out.kind==='ok') {setOpened(out.result);setMessage('');pending.current=undefined;}
      else setError(outcomeText(out,''));
    } catch {setError('协调任务提交失败，请查询审计确认是否已入库');}
    finally {setBusy(false);}
  };
  const load = async (next=false) => {
    setBusy(true);setError(undefined);
    try {
      const out=await runCommand<Record<string,unknown>>('mcp.coordination.audit',{
        ...(coordinatorSub.trim()?{coordinatorSub:coordinatorSub.trim()}:{}),
        ...(executorSub.trim()?{executorSub:executorSub.trim()}:{}),
        ...(project.trim()?{project:project.trim()}:{}),
        ...(taskId.trim()?{taskId:taskId.trim()}:{}),
        limit:50,...(next && audit?.nextCursor!==undefined?{after:audit.nextCursor}:{}),
      });
      if (out.kind==='ok') setAudit(out.result);
      else setError(outcomeText(out,''));
    } catch {setError('审计读取失败');}
    finally {setBusy(false);}
  };
  return (
    <Panel id="ops-dual" title="双身份协同" hint="仅老板：向已入职协调者发任务或追加对话；独立审计回放保留每条指令、报告、阻塞与回复的原文。">
      <div class="button-row">
        <label class="field"><span>协调者身份 ID</span><input value={coordinatorSub} onInput={e=>{setCoordinatorSub(e.currentTarget.value);setAudit(undefined);}} /></label>
        <label class="field"><span>执行者身份 ID（审计过滤）</span><input value={executorSub} onInput={e=>{setExecutorSub(e.currentTarget.value);setAudit(undefined);}} /></label>
        <label class="field"><span>项目 ID</span><input value={project} onInput={e=>{setProject(e.currentTarget.value);setAudit(undefined);}} /></label>
        <label class="field"><span>任务 ID（已有任务 / 审计过滤）</span><input value={taskId} onInput={e=>{setTaskId(e.currentTarget.value);setAudit(undefined);}} /></label>
      </div>
      <label class="field"><span>任务标题（新建时必填）</span><input value={title} onInput={e=>setTitle(e.currentTarget.value)} /></label>
      <label class="field"><span>老板指令正文</span><textarea value={message} onInput={e=>setMessage(e.currentTarget.value)} rows={4}/></label>
      <div class="button-row">
        <button type="button" disabled={busy||!coordinatorSub.trim()||!project.trim()||!message.trim()||(!taskId.trim()&&!title.trim())} onClick={()=>void open()}>交付协调任务 / 对话</button>
        <button type="button" disabled={busy} onClick={()=>void load()}>查询审计</button>
        <button type="button" disabled={busy||audit?.nextCursor==null} onClick={()=>void load(true)}>下一页</button>
      </div>
      {error?<p class="notice err">{error}</p>:null}
      {opened!==undefined?<details open><summary>任务交付回执</summary><Pre value={opened}/></details>:null}
      {audit!==undefined?<details open><summary>审计回放（完整正文）</summary><Pre value={audit}/></details>:null}
    </Panel>
  );
}

// ---- 订阅额度：执行端写入 company_meta:quota_* 的快照 + 耗尽冷却 ----

interface QuotaWindow { id?: string; label?: string; remainingPct?: number | null; resetsAt?: string | null }
interface QuotaRow {
  id?: string;
  provider?: string;
  summary?: string;
  status?: string;
  fetched_at?: string;
  payload?: { providerId?: string; displayName?: string; planLabel?: string | null; status?: string; windows?: QuotaWindow[] };
}
interface ExhaustedRow { id?: string; state?: string; until?: number; last_error?: string; failures?: number }

const STALE_MS = 15 * 60 * 1000;

function QuotaPanel() {
  const [rows, setRows] = useState<QuotaRow[]>();
  const [exhausted, setExhausted] = useState<ExhaustedRow[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const out = await runCommand<{ quotas?: QuotaRow[]; exhausted?: ExhaustedRow[] }>('quota.list', {});
    setLoading(false);
    if (out.kind === 'ok') {
      setError(undefined);
      setRows(out.result.quotas ?? []);
      setExhausted(out.result.exhausted ?? []);
    } else {
      setError(outcomeText(out, ''));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const providerName = (row: QuotaRow) => row.payload?.displayName ?? row.payload?.providerId ?? row.provider ?? String(row.id ?? '');
  const stale = (row: QuotaRow) => !row.fetched_at || Date.now() - Date.parse(row.fetched_at) > STALE_MS;

  return (
    <Panel id="ops-quota" title="订阅额度" hint="执行端定期写入的各订阅剩余额度快照与耗尽冷却。超过 15 分钟未更新视为过期。">
      <div class="button-row">
        <button type="button" disabled={loading} onClick={() => void load()}>{loading ? '读取中…' : '刷新'}</button>
      </div>
      {error ? <p class="notice err">{error}</p> : null}
      {rows === undefined ? null : rows.length === 0 ? <Empty>还没有额度快照</Empty> : (
        <ul class="list">
          {rows.map(row => (
            <li key={String(row.id ?? row.provider)} class="row">
              <div class="row-main">
                <strong>{providerName(row)}</strong>
                {row.payload?.planLabel ? <span class="tag">{row.payload.planLabel}</span> : null}
                {row.status && row.status !== 'available' ? <span class="tag danger">{row.status}</span> : null}
                {stale(row) ? <span class="tag danger">已过期</span> : null}
              </div>
              <div class="hint">
                {(row.payload?.windows ?? []).map(w =>
                  `${w.label ?? w.id}：剩余 ${w.remainingPct ?? '—'}%${w.resetsAt ? `（${timeText(w.resetsAt)} 重置）` : ''}`).join('；') || row.summary || '无窗口数据'}
                {row.fetched_at ? ` · 取自 ${timeText(row.fetched_at)}` : ''}
              </div>
            </li>
          ))}
        </ul>
      )}
      {exhausted.length ? (
        <ul class="list">
          {exhausted.map(row => (
            <li key={String(row.id)} class="row">
              <div class="row-main">
                <strong>{String(row.id).replace(/^provider_health:/, '').replace(/[⟨⟩]/g, '')}</strong>
                <span class="tag danger">额度耗尽冷却中</span>
              </div>
              <div class="hint">
                {row.until ? `冷却至 ${timeText(new Date(row.until * 1000).toISOString())}` : '冷却中'}
                {row.last_error ? ` · 最近错误：${row.last_error.slice(0, 200)}` : ''}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}

// ---- 执行端任务队列 ----

function JobsPanel() {
  const [filter, setFilter] = useState('');
  const [jobs, setJobs] = useState<JobRow[]>();
  const [error, setError] = useState<string>();
  const [job, setJob] = useState<JobRow>();
  const [jobError, setJobError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (state: string) => {
    setLoading(true);
    const out = await runCommand<{ jobs?: JobRow[] }>('ops.job.list', { ...(state.trim() ? { state: state.trim() } : {}), limit: 50 });
    setLoading(false);
    if (out.kind === 'ok') {
      setJobs(out.result.jobs ?? []);
      setError(undefined);
    } else {
      setError(outcomeText(out, ''));
    }
  }, []);

  const open = async (id: string) => {
    setJobError(undefined);
    const out = await runCommand<{ job?: JobRow }>('ops.job.get', { id });
    if (out.kind === 'ok' && out.result.job) setJob(out.result.job);
    else setJobError(out.kind === 'ok' ? '没有找到这个任务' : outcomeText(out, ''));
  };

  useLiveRefresh(['ops_job'], async () => { await load(filter); if(job?.id) await open(job.id); });
  useEffect(() => {
    void load('');
  }, [load]);

  return (
    <Panel id="ops-jobs" title="执行端任务队列" hint="执行端提交的老板命令在这里排队与完成情况。">
      <div class="button-row">
        <label class="inline">
          <span>状态过滤（留空为全部）</span>
          <input value={filter} onInput={e => setFilter(e.currentTarget.value)} />
        </label>
        <button type="button" disabled={loading} onClick={() => void load(filter)}>查询</button>
      </div>
      {error ? <p class="notice err">读取失败：{error}</p> : null}
      {jobs && jobs.length === 0 ? <Empty>没有匹配的任务</Empty> : null}
      {jobs && jobs.length > 0 ? (
        <ul class="list compact">
          {jobs.map(j => (
            <li key={j.id} class="row">
              <div class="row-main">
                <code>{j.command}</code>
                <span class={`badge tone-${j.state === 'done' ? 'done' : j.state === 'error' ? 'blocked' : j.state === 'running' ? 'progress' : 'neutral'}`}>{j.state}</span>
                <span class="hint">{j.actorKind ?? ''} {j.actor ?? ''} · {timeText(j.createdAt)}</span>
              </div>
              {j.error ? <div class="notice err">{String(j.error)}</div> : null}
              <div class="button-row">
                <button type="button" onClick={() => void open(j.id)}>查看</button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {jobError ? <p class="notice err">{jobError}</p> : null}
      {job ? (
        <details open>
          <summary>任务 {job.id}（{job.state}）</summary>
          <Pre value={job} />
        </details>
      ) : null}
    </Panel>
  );
}

// ---- 审计 ----

function AuditPanel() {
  const [rows, setRows] = useState<AuditRow[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const out = await runCommand<{ audit?: AuditRow[] }>('audit.list', { limit: 50 });
    setLoading(false);
    if (out.kind === 'ok') {
      setRows(out.result.audit ?? []);
      setError(undefined);
    } else {
      setError(outcomeText(out, ''));
    }
  }, []);

  useLiveRefresh(['ops_audit'], load);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Panel id="ops-audit" title="审计" hint="最近的操作记录，摘要由服务端生成。" actions={<button type="button" disabled={loading} onClick={() => void load()}>刷新</button>}>
      {error ? <p class="notice err">审计读取失败：{error}</p> : null}
      {rows && rows.length === 0 ? <Empty>还没有审计记录</Empty> : null}
      {rows && rows.length > 0 ? (
        <ul class="list compact">
          {rows.map((r, index) => (
            <li key={index} class="row">
              <div class="row-main">
                <span class="hint">{timeText(r.at)}</span>
                <span>{r.actorKind ?? ''} {r.actor ?? ''}</span>
                <code>{r.command ?? ''}</code>
                <span class={r.outcome === 'ok' || r.outcome === 'success' ? 'badge tone-done' : 'badge tone-blocked'}>{r.outcome ?? ''}</span>
              </div>
              {r.summary ? <div>{r.summary}</div> : null}
              {r.reason ? <div class="hint">原因：{r.reason}</div> : null}
              {r.task ? <div class="hint">任务：{r.task}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}

// ---- 只读 SQL ----

function ReadSqlPanel() {
  const [sql, setSql] = useState('');
  const [vars, setVars] = useState('');
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<unknown>();
  const { busy, notice, run } = useAction();

  const execute = () => {
    const parsed = parseJsonObject(vars);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    if (!sql.trim()) {
      setProblem('请填写 SQL');
      return;
    }
    setProblem('');
    void run('db.read', { sql, ...(parsed.value ? { vars: parsed.value } : {}) }, '查询完成', r => setResult(r));
  };

  return (
    <Panel id="ops-read" title="只读查询" hint="只允许读取。结果原样显示，请不要粘贴敏感数据。">
      <div class="form">
        <label class="field">
          <span>SQL</span>
          <textarea rows={4} value={sql} disabled={busy} onInput={e => setSql(e.currentTarget.value)} />
        </label>
        <label class="field">
          <span>参数（JSON 对象，可空）</span>
          <textarea rows={2} value={vars} disabled={busy} onInput={e => setVars(e.currentTarget.value)} />
        </label>
        {problem ? <p class="notice err">{problem}</p> : null}
        <NoticeLine notice={notice} />
        <div class="button-row">
          <button type="button" class="primary" disabled={busy} onClick={execute}>执行查询</button>
        </div>
      </div>
      {result !== undefined ? <Pre value={result} /> : null}
    </Panel>
  );
}

// ---- idp 与一次性密钥 ----

function IdpPanel() {
  const [status, setStatus] = useState<IdpStatus>();
  const [statusError, setStatusError] = useState<string>();
  const [role, setRole] = useState<(typeof CLIENT_ROLES)[number]>('gateway');
  const [clientName, setClientName] = useState('');
  const [resetId, setResetId] = useState('');
  const [secret, setSecret] = useState<ClientSecret>();
  const { busy, notice, run } = useAction();

  const loadStatus = useCallback(async () => {
    const out = await runCommand<IdpStatus>('idp.status');
    if (out.kind === 'ok') {
      setStatus(out.result);
      setStatusError(undefined);
    } else {
      setStatusError(outcomeText(out, ''));
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  /**
   * 一次性密钥只放在组件状态里：关闭或刷新页面即消失，不写入任何浏览器存储。
   * 没有返回密钥（客户端已存在）时清掉旧显示，避免把上一个密钥留在屏幕上。
   */
  const showSecret = (clientId: string, clientSecretValue: string | undefined) => {
    setSecret(clientSecretValue ? {
      clientId,
      clientSecret: clientSecretValue,
      note: '只显示一次，请立即保存到 wrangler secret。关闭或刷新页面后不再显示，页面不会保存它。',
    } : undefined);
  };

  return (
    <Panel id="ops-idp" title="身份服务（idp）" hint="ma_hono 租户与各类客户端的状态。" actions={<button type="button" onClick={() => void loadStatus()}>刷新</button>}>
      {statusError ? <p class="notice err">读取失败：{statusError}</p> : null}
      {status ? (
        <dl class="facts">
          <dt>租户</dt>
          <dd>{status.tenantId ?? '未设置'}</dd>
          {Object.entries(status.configured ?? {}).map(([key, ok]) => (
            <div key={key} class="fact-row">
              <dt>{key}</dt>
              <dd class={ok ? 'ok-text' : 'warn-text'}>{ok ? '已配置' : '未配置'}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div class="form">
        <h4>客户端密钥</h4>
        <div class="grid-2">
          <label class="field">
            <span>客户端角色</span>
            <select value={role} disabled={busy} onChange={e => setRole(e.currentTarget.value as (typeof CLIENT_ROLES)[number])}>
              {CLIENT_ROLES.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label class="field">
            <span>客户端名称（可空）</span>
            <input value={clientName} disabled={busy} onInput={e => setClientName(e.currentTarget.value)} />
          </label>
        </div>
        <div class="button-row">
          <button
            type="button"
            disabled={busy}
            onClick={() => void run('idp.client.ensure', { role, ...(clientName.trim() ? { clientName: clientName.trim() } : {}) }, '已取得客户端', (r: { clientId: string; clientSecret?: string; created?: boolean }) => {
              showSecret(r.clientId, r.clientSecret);
              void loadStatus();
            })}
          >
            创建或取得客户端
          </button>
        </div>
        <label class="field">
          <span>客户端 ID（重置密钥用）</span>
          <input value={resetId} disabled={busy} onInput={e => setResetId(e.currentTarget.value)} />
        </label>
        <div class="button-row">
          <button
            type="button"
            class="danger"
            disabled={busy || !resetId.trim()}
            onClick={() => void run('idp.client.reset', { clientId: resetId.trim() }, '已重置密钥', (r: { clientId: string; clientSecret?: string }) => {
              showSecret(r.clientId, r.clientSecret);
              void loadStatus();
            })}
          >
            重置密钥
          </button>
        </div>
        <NoticeLine notice={notice} />
        {secret ? (
          <div class="secret-box" role="alert">
            <p><strong>客户端 {secret.clientId}</strong></p>
            <p class="warn-text">{secret.note}</p>
            <code class="secret">{secret.clientSecret}</code>
            <div class="button-row">
              <button type="button" onClick={() => setSecret(undefined)}>我已保存，清除显示</button>
            </div>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

// ---- cf.api 只读 ----

function CfApiPanel() {
  const [path, setPath] = useState('/');
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<unknown>();
  const { busy, notice, run } = useAction();

  const execute = () => {
    if (!path.startsWith('/')) {
      setProblem('路径要以 / 开头');
      return;
    }
    setProblem('');
    void run('cf.api', { method: 'GET', path }, '已读取', r => setResult(r));
  };

  return (
    <Panel id="ops-cf" title="Cloudflare 只读接口" hint="只发起 GET 请求。">
      <div class="form">
        <label class="field">
          <span>路径（以 / 开头）</span>
          <input value={path} disabled={busy} onInput={e => setPath(e.currentTarget.value)} />
        </label>
        {problem ? <p class="notice err">{problem}</p> : null}
        <NoticeLine notice={notice} />
        <div class="button-row">
          <button type="button" class="primary" disabled={busy} onClick={execute}>GET 读取</button>
        </div>
      </div>
      {result !== undefined ? <Pre value={result} /> : null}
    </Panel>
  );
}

// ---- db.write：默认折叠，执行前显示 SQL 并二次确认 ----

function DbWritePanel() {
  const [sql, setSql] = useState('');
  const [vars, setVars] = useState('');
  const [pending, setPending] = useState<{ sql: string; vars?: Record<string, unknown> }>();
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<unknown>();
  const { busy, notice, run } = useAction();

  const prepare = () => {
    const parsed = parseJsonObject(vars);
    if (!parsed.ok) {
      setProblem(parsed.error);
      return;
    }
    if (!sql.trim()) {
      setProblem('请填写 SQL');
      return;
    }
    setProblem('');
    setPending({ sql, vars: parsed.value });
  };

  const confirm = () => {
    if (!pending) return;
    void run('db.write', { sql: pending.sql, ...(pending.vars ? { vars: pending.vars } : {}) }, '写入已执行', r => {
      setResult(r);
      setPending(undefined);
    });
  };

  return (
    <details id="ops-write" class="danger-zone bottom">
      <summary>高危：直接写数据库（db.write）</summary>
      <div class="form">
        <p class="warn-text">这里的 SQL 会直接修改生产数据，没有撤销。执行前会再次显示 SQL 并要求确认。</p>
        <label class="field">
          <span>SQL</span>
          <textarea rows={4} value={sql} disabled={busy} onInput={e => setSql(e.currentTarget.value)} />
        </label>
        <label class="field">
          <span>参数（JSON 对象，可空）</span>
          <textarea rows={2} value={vars} disabled={busy} onInput={e => setVars(e.currentTarget.value)} />
        </label>
        {problem ? <p class="notice err">{problem}</p> : null}
        {pending ? (
          <div class="confirm-box">
            <p><strong>即将执行以下 SQL：</strong></p>
            <Pre value={pending.sql} />
            {pending.vars ? <Pre value={pending.vars} /> : null}
            <div class="button-row">
              <button type="button" class="danger" disabled={busy} onClick={confirm}>确认执行写入</button>
              <button type="button" disabled={busy} onClick={() => setPending(undefined)}>取消</button>
            </div>
          </div>
        ) : (
          <div class="button-row">
            <button type="button" class="danger" disabled={busy} onClick={prepare}>准备执行…</button>
          </div>
        )}
        <NoticeLine notice={notice} />
        {result !== undefined ? <Pre value={result} /> : null}
      </div>
    </details>
  );
}
