import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CoordinationEvent, CoordinationLease, CoordinationObservation, CoordinationResolution, CoordinationScope, CoordinationSeat, CoordinationSnapshot, CoordinationStage } from '../../../../src/coordination.ts';
import { outcomeText, runCommand } from '../api.ts';
import { Empty, Loading, PageHeader, Panel, Pre, timeText } from '../common.tsx';
import { hrefOf } from '../model.ts';
import { useLiveRefresh } from '../realtime.ts';

/** 与服务端投影的计数顺序一致；只用类型导入，避免把服务端模块打进老板端包。 */
const STAGE_ORDER: readonly CoordinationStage[] = ['blocked', 'review', 'doing', 'unaccepted', 'waiting', 'unknown', 'accepted'];
export const STAGE_LABEL: Record<CoordinationStage, string> = {
  accepted: '独立验收通过', unaccepted: '已提交未独立验收（不计为完成）', doing: '执行中', review: '待复核', blocked: '阻塞', waiting: '待执行', unknown: '状态未知',
};
export const REASON_LABEL: Record<string, string> = {
  missing_tool: '缺工具', unclear_context: '上下文不清', verified_model_limit: '经核验的模型能力不足', unknown: '未知',
};
const LEASE_LABEL: Record<CoordinationLease, string> = { active: '有效', expired: '已过期', none: '无（未被领取）', unknown: '未知' };
/** 员工流转记录的中文名；运行时活动是机器观测，单独显示。 */
const FLOW_LABEL: Record<string, string> = {
  claim: '领取', checkpoint: '检查点', submit: '提交', submit_check_failed: '提交检查未通过', block: '阻塞',
  released: '释放租约', return: '退回', coordination_unblock: '协调解阻',
};
const scopeText = (scope: CoordinationScope): string => scope.kind === 'owner'
  ? (scope.projects === 'all' ? '全部项目（老板视图，只读）' : `所选项目 ${scope.projects.join('、')}（老板视图，只读）`)
  : `项目 ${scope.projects.join('、') || '无'}；任务 ${scope.tasks.join('、') || '无'}；岗位 ${scope.roles.join('、')}`;
/** 运行时观测只显示状态与计数，不显示推理内容、工具输出或待办文字。 */
const observedText = (observed: CoordinationObservation | undefined): string => {
  if (!observed) return '无观测字段';
  const parts = [`状态 ${observed.state}`];
  if (observed.toolsCompleted !== undefined) parts.push(`已完成工具调用 ${observed.toolsCompleted} 次`);
  if (observed.tool) parts.push(`最近工具 ${observed.tool}`);
  if (observed.checklist) parts.push(`待办 ${observed.checklist.done}/${observed.checklist.total}`);
  return parts.join('；');
};
/** 时间为空即未知，不显示成空白。 */
const whenOf = (value: string | null | undefined): string => timeText(value) || '时间未知';
const progressText = (event: CoordinationEvent): string => event.action === 'agent_activity'
  ? `运行时活动 · ${event.actor} · ${whenOf(event.at)}（${observedText(event.observed)}；机器观测，不代表完成）`
  : `${FLOW_LABEL[event.action] ?? event.action} · ${event.actor} · ${whenOf(event.at)}${event.version !== undefined ? `（版本 ${event.version}）` : ''}`;

/** 老板专属可观测面。协调员工使用正式公司工具，不因打开此页获得老板权限。 */
export function CoordinationPage() {
  const [snapshot, setSnapshot] = useState<CoordinationSnapshot>();
  const [seats, setSeats] = useState<CoordinationSeat[]>([]);
  const [error, setError] = useState('');
  const [task, setTask] = useState('');
  const [resolutions, setResolutions] = useState<CoordinationResolution[]>();
  const [resolutionError, setResolutionError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const [progress, seatRows] = await Promise.all([
      runCommand<CoordinationSnapshot>('coordination.snapshot'),
      runCommand<{ seats: CoordinationSeat[] }>('coordination.seats.list'),
    ]);
    if (progress.kind === 'ok') { setSnapshot(progress.result); setError(''); }
    else setError(outcomeText(progress, ''));
    if (seatRows.kind === 'ok') setSeats(seatRows.result.seats);
    else setError(outcomeText(seatRows, ''));
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  useLiveRefresh(['task', 'audit', 'company_meta', 'agent_activity'], refresh);
  useEffect(() => {
    const id = ++request.current;
    setResolutions(undefined);
    setResolutionError('');
    if (!task) return;
    void runCommand<{ resolutions: CoordinationResolution[] }>('coordination.resolutions.list', { taskId: task }).then(out => {
      if (request.current !== id) return;
      if (out.kind === 'ok') setResolutions(out.result.resolutions);
      else setResolutionError(outcomeText(out, ''));
    });
    return () => { request.current++; };
  }, [task, snapshot?.at]);

  return <div class="page">
    <PageHeader title="协调席" description="以任务、有效租约与独立验收为准；活动和模型自报不代表完成。" />
    {error ? <p role="alert" class="notice err">{error}（旧快照不代表当前状态）</p> : null}
    {!snapshot && !error ? <Loading label="正在读取协调事实…" rows={3} /> : null}
    {snapshot ? <Panel title="总体实际进度" hint={`快照：${timeText(snapshot.at)}；范围：${scopeText(snapshot.scope)}。没有完成百分比：只有独立验收事实计为完成。`}>
      <p>非作废任务：{snapshot.total}</p>
      <div class="button-row">{STAGE_ORDER.map(stage =>
        <span class="tag" key={stage}>{STAGE_LABEL[stage]}：{snapshot.counts[stage]}</span>)}</div>
    </Panel> : null}
    <Panel title="当前负责会话与交接" hint="接管只更新席位修订，不中断在途员工；席位按签发主体隔离。协调身份在授权范围内通过公司工具自主交接，不借用老板登录。">
      {!seats.length ? <Empty>尚无协调席登记；未知不等于无人工作。</Empty> : <ul class="list">{seats.map(s =>
        <li class="row" key={`${s.subject}:${s.seat}`}>
          <strong>{s.seat} · 修订 {s.revision}</strong>
          <p>签发主体：{s.subject}；会话：{s.session}；时间：{whenOf(s.at)}</p>
          <Pre value={s.handoff} />
        </li>)}</ul>}
    </Panel>
    <Panel title="员工当前任务进度" hint="最近进展取流转记录与当前负责人运行时活动中最新的一条；活动与模型自报不代表完成，没有记录的项显示未知，不推算百分比。">
      {snapshot?.tasks.length === 0 ? <Empty>没有任务记录。</Empty> : null}
      <ul class="list">{snapshot?.tasks.map(t => <li class="row" key={t.id}>
        <a href={hrefOf('tasks', t.id)}>{t.title || t.id}</a> <span class="tag">{STAGE_LABEL[t.stage]}</span>
        <p>负责人：{t.holder ?? '无有效租约'}；租约：{LEASE_LABEL[t.lease]}{t.leaseUntil ? `（到 ${whenOf(t.leaseUntil)}）` : ''}</p>
        <p>最近进展：{t.progress ? progressText(t.progress) : '未知（没有流转记录，也没有当前负责人的运行时活动）'}</p>
        <p>员工活动：{t.activity
          ? `${whenOf(t.activity.at)} · ${observedText(t.activity.observed)}（机器观测，不代表完成）`
          : '未知（当前负责人没有运行时活动记录）'}</p>
        <p>调度时钟：{t.progressAt ? whenOf(t.progressAt) : '未知'}（只在领取与检查点时更新，不代表员工当前是否在工作）</p>
        <p>模型自报：{t.selfReport
          ? `${t.selfReport.current ? '本版本' : `版本 ${t.selfReport.version ?? '未知'}（非当前版本）`} · ${t.selfReport.text ?? '无正文'}（未经验收，不代表完成）`
          : '无自报记录'}</p>
        <p>独立验收：{t.acceptance
          ? `${t.acceptance.actor} · ${whenOf(t.acceptance.at)}`
          : t.stage === 'unaccepted' ? '已提交但没有独立验收事实，不计为完成' : '未取得独立验收事实'}</p>
        <button type="button" onClick={() => setTask(t.id)}>只读解阻复盘</button>
      </li>)}</ul>
    </Panel>
    {task ? <Panel title={`实际解阻复盘 · ${snapshot?.tasks.find(t => t.id === task)?.title || task}`}
      hint="只展示成功状态转移时持久保存的事实；完工任务也不可在这里修改。">
      {resolutionError ? <p role="alert" class="notice err">{resolutionError}</p> : null}
      {!resolutions && !resolutionError ? <Loading label="正在读取解阻记录…" rows={2} /> : null}
      {resolutions?.length === 0 ? <Empty>没有实际解阻记录，不能据模型推断补写。</Empty> : null}
      <ul class="list">{resolutions?.map(r => <li class="row" key={r.digest}>
        <strong>{REASON_LABEL[r.reason] ?? '未知'}</strong>
        <p>操作人：{r.subject}；会话：{r.session}；时间：{whenOf(r.at)}</p>
        <p>状态：{r.beforeState} v{r.beforeVersion} → {r.afterState} v{r.afterVersion}</p>
        <p>原因：{r.explanation}</p><p>本次具体补充：</p><Pre value={r.supplement} />
        <p>引用：{r.references.join('；') || '无'}</p>
      </li>)}</ul>
    </Panel> : null}
  </div>;
}
