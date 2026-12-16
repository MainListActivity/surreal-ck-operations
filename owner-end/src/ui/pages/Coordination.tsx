import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CoordinationResolution, CoordinationSeat, CoordinationSnapshot, CoordinationStage } from '../../../../src/coordination.ts';
import { outcomeText, runCommand } from '../api.ts';
import { Empty, Loading, PageHeader, Panel, Pre, timeText } from '../common.tsx';
import { hrefOf } from '../model.ts';
import { useLiveRefresh } from '../realtime.ts';

export const STAGE_LABEL: Record<CoordinationStage, string> = {
  accepted: '独立验收通过', doing: '执行中', review: '待复核', blocked: '阻塞', waiting: '待执行', unknown: '未知／缺验收事实',
};
export const REASON_LABEL: Record<string, string> = {
  missing_tool: '缺工具', unclear_context: '上下文不清', verified_model_limit: '经核验的模型能力不足', unknown: '未知',
};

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
    {snapshot ? <Panel title="总体实际进度" hint={`快照：${timeText(snapshot.at)}。已验收占比是任务数量比例，不是员工工作完成度。`}>
      <p>任务总数：{snapshot.total}；已验收占比：{snapshot.acceptedRatio === null ? '未知' : `${(snapshot.acceptedRatio * 100).toFixed(1)}%`}</p>
      <div class="button-row">{Object.entries(snapshot.counts).map(([stage, count]) =>
        <span class="tag" key={stage}>{STAGE_LABEL[stage as CoordinationStage]}：{count}</span>)}</div>
    </Panel> : null}
    <Panel title="当前负责会话与交接" hint="协调席接管只更新席位修订，不中断在途员工。正式协调身份在授权范围内通过公司工具自主交接，不借用老板登录。">
      {!seats.length ? <Empty>尚无协调席登记；未知不等于无人工作。</Empty> : <ul class="list">{seats.map(s =>
        <li class="row" key={`${s.subject}:${s.seat}`}>
          <strong>{s.seat} · 修订 {s.revision}</strong>
          <p>主体：{s.subject}；会话：{s.session}；时间：{timeText(String(s.at))}</p>
          <Pre value={s.handoff} />
        </li>)}</ul>}
    </Panel>
    <Panel title="员工当前任务进度" hint="不生成任务完成百分比。租约失效或无进展记录时明确显示未知。">
      {snapshot?.tasks.length === 0 ? <Empty>没有任务记录。</Empty> : null}
      <ul class="list">{snapshot?.tasks.map(t => <li class="row" key={t.id}>
        <a href={hrefOf('tasks', t.id)}>{t.title || t.id}</a> <span class="tag">{STAGE_LABEL[t.stage]}</span>
        <p>有效负责人：{t.holder ?? '未知'}；租约：{t.lease === 'active' ? '有效' : t.lease === 'expired' ? '已过期' : '未知'}；任务完成度：未知</p>
        <p>员工活动：{t.activity ? `${t.activity.action} · ${timeText(t.activity.at)}` : '未知'}</p>
        <p>模型自报：{t.selfReport ? `${t.selfReport.action} · ${t.selfReport.text ?? '无正文'}` : '未知'}</p>
        <p>验收事实：{t.acceptance ? `${t.acceptance.actor} · ${timeText(t.acceptance.at)}` : '未取得独立验收事实'}</p>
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
        <p>操作人：{r.subject}；会话：{r.session}；时间：{timeText(String(r.at))}</p>
        <p>状态：{r.beforeState} v{r.beforeVersion} → {r.afterState} v{r.afterVersion}</p>
        <p>原因：{r.explanation}</p><p>本次具体补充：</p><Pre value={r.supplement} />
        <p>引用：{r.references.join('；') || '无'}</p>
      </li>)}</ul>
    </Panel> : null}
  </div>;
}
