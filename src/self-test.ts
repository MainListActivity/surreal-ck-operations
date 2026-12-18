// Self-test adjudication for the coordinator seat (#2356). The executor runs the change in a real browser or client
// and writes self-test-report.json into its task evidence directory. The coordinator reads that report and the files
// it cites, then reaches one of three verdicts:
//   forward    complete and consistent. The task goes on to the independent reviewer; nothing is accepted here.
//   supplement evidence is missing, unindexed or unverifiable, or a stop came without evidence. The task goes back to
//              the executor to add it.
//   rework     the report contradicts itself or its evidence, cites a file outside the task's evidence directory, or
//              the goal was not reached. The task goes back for rework.
// A conflict is only a verifiable fact: a digest that does not match its file, a step both passed and unfinished, a
// summary that does not add up, a path that leaves the task directory. Suspicion without such a fact is no finding,
// and no reason says evidence was forged. The coordinator states the mismatch and leaves judgement to review.
// This module is pure: it reads no files and imports only node:crypto and types. Reading and hashing the evidence is in
// self-test-files.ts; the runner passes that reader into core.ts, so nothing on the Worker path touches the file system.
import { createHash } from 'node:crypto';
import type { SelfTestReason, SelfTestVerdict } from './contracts.ts';

export const SELF_TEST_REPORT_FILE = 'self-test-report.json';
export const SELF_TEST_REPORT_SCHEMA = 'self-test-report/v1';
/** The report is a bounded structured document; a larger file is refused before it is parsed. */
export const SELF_TEST_REPORT_MAX_BYTES = 256 * 1024;
const MIN_ROLLBACK_CHARS = 10;
const DETAIL_CHARS = 240;

export interface SelfTestStep {
  id: string;
  acId: string;
  operation: string;
  expected: string;
  actual: string;
  result: 'pass' | 'fail' | 'not_run';
  evidence: string[];
}
export interface SelfTestUnfinished {
  stepId: string;
  acId: string;
  reason: string;
  evidence: string[];
}
/** The executor's report, as the schema in self-test-files.ts admits it. */
export interface SelfTestReport {
  schema: typeof SELF_TEST_REPORT_SCHEMA;
  taskId: string;
  targetSha: string;
  targetVersion: string;
  environment: { name: string; client: 'browser' | 'desktop' | 'cli'; entry: string };
  startedAt: string;
  finishedAt: string;
  steps: SelfTestStep[];
  unfinished: SelfTestUnfinished[];
  evidence: Array<{ path: string; sha256: string; capturedAt: string }>;
  summary: { total: number; passed: number; failed: number; notRun: number };
  rollback: string;
}

export type EvidenceState = 'verified' | 'missing' | 'out_of_scope' | 'hash_mismatch';
export interface EvidenceFact { path: string; declaredSha256: string; state: EvidenceState; actualSha256: string | null }
/** What the coordinator could establish about one report, read only from the task's evidence directory. */
export type ReportFacts =
  | { status: 'missing' }
  | { status: 'invalid'; detail: string; rawSha256: string | null }
  | { status: 'parsed'; rawSha256: string; report: SelfTestReport; evidence: ReadonlyMap<string, EvidenceFact> };

/**
 * An implement-leg runtime artifact AC opts into executor report coverage with verify=executor-self-test.
 * This is read only from the task declaration, never from the report. Legacy ids, optional ACs, CI,
 * independent sign-offs and obligations of a different leg do not become executor tests.
 */
export function requiredExecutorSelfTestIds(criteria: unknown, taskKind: unknown): string[] {
  if (taskKind !== 'task' || !Array.isArray(criteria)) return [];
  const ids = new Set<string>();
  for (const item of criteria) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id === 'string' && c.id.length > 0 && c.required === true && c.kind === 'machine'
        && c.layer === 'runtime' && c.evidence === 'artifact' && c.verify === 'executor-self-test'
        && (c.legs === undefined || (Array.isArray(c.legs) && c.legs.includes('implement')))) ids.add(c.id);
  }
  return [...ids];
}

export interface AdjudicationInput {
  taskId: string;
  /** The head the task was submitted with; the report must name this sha. */
  head: string | undefined;
  /** The task's acceptance criteria ids. When any are declared, every step and unfinished item must cite one of them. */
  criteria: readonly string[];
  /** Explicitly required executor checks; an absent declaration preserves the historic path. */
  requiredReportIds?: readonly string[];
  facts: ReportFacts;
}
export interface Adjudication { verdict: SelfTestVerdict; reasons: SelfTestReason[] }

/** Pure: the verdict and its reasons. Reasons cite the acceptance items they bear on; an empty list cites all of them. */
export function judgeSelfTest(input: AdjudicationInput): Adjudication {
  const reasons: SelfTestReason[] = [];
  const all = [...input.criteria];
  const push = (code: string, verdict: SelfTestReason['verdict'], acIds: readonly string[], detail: string): void => {
    reasons.push({ code, verdict, acIds: [...new Set(acIds.length ? acIds : all)], detail: detail.slice(0, DETAIL_CHARS) });
  };
  const known = (acId: string): boolean => all.length === 0 || all.includes(acId);
  const facts = input.facts;

  if (facts.status === 'missing') {
    push('report_missing', 'supplement', all,
      `未找到 ${SELF_TEST_REPORT_FILE}：须提交目标版本、环境、真实入口、逐项结果、证据索引与回滚说明。`);
  } else if (facts.status === 'invalid') {
    push('report_invalid', 'supplement', all, `自测报告不符合 ${SELF_TEST_REPORT_SCHEMA}：${facts.detail}`);
  } else {
    const report = facts.report;
    if (report.taskId !== input.taskId) push('task_mismatch', 'rework', all, '报告声明的任务与送审任务不符。');
    if (input.head === undefined || report.targetSha !== input.head) {
      push('target_sha_mismatch', 'supplement', all,
        `报告目标 ${report.targetSha}，当前送审 ${input.head ?? '未绑定'}：须对当前送审版本补证。`);
    }
    if (report.environment.name.trim() === '') push('environment_missing', 'supplement', all, '未声明测试环境。');
    if (report.environment.entry.trim() === '') push('entry_missing', 'supplement', all, '未声明真实浏览器或客户端入口。');
    if (report.steps.length === 0) push('steps_missing', 'supplement', all, '报告没有逐项操作步骤。');
    if (report.rollback.trim().length < MIN_ROLLBACK_CHARS) push('rollback_missing', 'supplement', all, '缺少可独立回滚说明。');
    if (Date.parse(report.finishedAt) < Date.parse(report.startedAt)) {
      push('time_order_conflict', 'rework', all, '报告结束时间早于开始时间。');
    }
    const counted = {
      total: report.steps.length,
      passed: report.steps.filter(step => step.result === 'pass').length,
      failed: report.steps.filter(step => step.result === 'fail').length,
      notRun: report.steps.filter(step => step.result === 'not_run').length,
    };
    const declared = report.summary;
    if (counted.total !== declared.total || counted.passed !== declared.passed
      || counted.failed !== declared.failed || counted.notRun !== declared.notRun) {
      push('summary_mismatch', 'rework', all,
        `汇总声明 总数 ${declared.total}、通过 ${declared.passed}、失败 ${declared.failed}、未执行 ${declared.notRun}；逐项核得 ${counted.total}、${counted.passed}、${counted.failed}、${counted.notRun}。`);
    }
    // Every cited file must be in the index; `cited` records which acceptance items each indexed file bears on.
    const cited = new Map<string, Set<string>>();
    const cite = (path: string, acId: string, owner: string): void => {
      const acIds = cited.get(path) ?? new Set<string>();
      acIds.add(acId);
      cited.set(path, acIds);
      if (!facts.evidence.has(path)) push('evidence_unindexed', 'supplement', [acId], `${owner}引用的证据 ${path} 未列入证据索引。`);
    };
    const stepIds = report.steps.map(step => step.id);
    if (new Set(stepIds).size !== stepIds.length) {
      push('step_id_conflict', 'rework', all, '报告中有重复的步骤编号，逐项结果无法一一对应。');
    }
    for (const step of report.steps) {
      const acIds = [step.acId];
      if (!known(step.acId)) {
        push('acceptance_item_unknown', 'supplement', acIds, `步骤 ${step.id} 引用的验收条目 ${step.acId} 不在本任务验收标准内。`);
      }
      if (step.operation.trim() === '' || step.expected.trim() === '') {
        push('step_incomplete', 'supplement', acIds, `步骤 ${step.id} 缺少逐项操作或预期结果。`);
      }
      if (step.actual.trim() === '') push('actual_missing', 'supplement', acIds, `步骤 ${step.id} 缺少实际结果。`);
      for (const path of step.evidence) cite(path, step.acId, `步骤 ${step.id} `);
      const unfinished = report.unfinished.some(item => item.stepId === step.id);
      if (step.result === 'pass') {
        if (step.evidence.length === 0) push('pass_without_evidence', 'supplement', acIds, `步骤 ${step.id} 标记通过，但没有任何证据。`);
        if (unfinished) push('step_contradiction', 'rework', acIds, `步骤 ${step.id} 同时标记为通过与未完成。`);
      } else if (step.result === 'fail') {
        if (step.evidence.length === 0) push('fail_without_evidence', 'supplement', acIds, `步骤 ${step.id} 未通过且没有证据：须补齐失败现象的证据。`);
        push('goal_not_met', 'rework', acIds, `步骤 ${step.id} 未通过。`);
      } else if (step.evidence.length === 0) {
        push('stop_without_evidence', 'supplement', acIds, `步骤 ${step.id} 未执行且无证据：停工未经证据，不予接受。`);
      } else {
        push('goal_not_met', 'rework', acIds, `步骤 ${step.id} 未执行，目标未达。`);
      }
    }
    for (const item of report.unfinished) {
      const acIds = [item.acId];
      if (!known(item.acId)) {
        push('acceptance_item_unknown', 'supplement', acIds, `未完成项 ${item.stepId} 引用的验收条目 ${item.acId} 不在本任务验收标准内。`);
      }
      for (const path of item.evidence) cite(path, item.acId, `未完成项 ${item.stepId} `);
      if (item.evidence.length === 0) {
        push('stop_without_evidence', 'supplement', acIds, `未完成项 ${item.stepId} 无证据：停工未经证据，不予接受。`);
      } else {
        push('goal_not_met', 'rework', acIds, `未完成项 ${item.stepId} 仍未完成，目标未达。`);
      }
    }
    const addressed = new Set([...report.steps.map(step => step.acId), ...report.unfinished.map(item => item.acId)]);
    const missing = (input.requiredReportIds ?? []).filter(id => !addressed.has(id));
    if (missing.length) {
      push('acceptance_item_unreported', 'supplement', missing,
        '报告未覆盖列出的执行者必验项。请补逐项操作、实测结果及证据；未完成须如实说明。');
    }
    const digestsByPath = new Map<string, Set<string>>();
    for (const entry of report.evidence) {
      digestsByPath.set(entry.path, (digestsByPath.get(entry.path) ?? new Set<string>()).add(entry.sha256));
    }
    for (const [path, digests] of digestsByPath) {
      if (digests.size > 1) {
        push('evidence_index_conflict', 'rework', [...(cited.get(path) ?? [])],
          `证据 ${path} 在索引中登记了 ${digests.size} 个不同的哈希：索引自相矛盾，须补证或返工。`);
      }
    }
    for (const fact of facts.evidence.values()) {
      const acIds = [...(cited.get(fact.path) ?? [])];
      if (fact.state === 'missing') {
        push('evidence_missing', 'supplement', acIds, `证据 ${fact.path} 不存在。`);
      } else if (fact.state === 'out_of_scope') {
        push('evidence_out_of_scope', 'rework', acIds, `证据 ${fact.path} 指向任务证据目录之外。`);
      } else if (fact.state === 'hash_mismatch') {
        push('evidence_conflict', 'rework', acIds,
          `证据 ${fact.path} 的内容哈希与报告声明不一致（声明 ${fact.declaredSha256}，实际 ${fact.actualSha256 ?? '未知'}）：两者冲突，须补证或返工，此处不据以定性。`);
      }
    }
  }
  const verdict: SelfTestVerdict = reasons.some(reason => reason.verdict === 'rework') ? 'rework'
    : reasons.length > 0 ? 'supplement' : 'forward';
  return { verdict, reasons };
}

/** One adjudication per (task, submission, report bytes, head): the same question answers the same way from any session. */
export function adjudicationKey(parts: { taskId: string; submitId: string; rawSha256: string | null; head: string }): string {
  return createHash('sha256')
    .update(['self-test-adjudication/v1', parts.taskId, parts.submitId, parts.rawSha256 ?? 'missing', parts.head].join('\0'))
    .digest('hex');
}

const VERDICT_TEXT: Record<SelfTestVerdict, string> = {
  forward: '放行至独立复核（任务状态不变，接收仍由独立复核裁决）',
  supplement: '退回执行者补证',
  rework: '退回执行者返工',
};

/** The audit text the executor reads: the verdict, then one line per reason with the acceptance items it bears on. */
export function adjudicationText(verdict: SelfTestVerdict, reasons: readonly SelfTestReason[], head: string, rawSha256: string | null): string {
  const lines = [`协调裁决：${VERDICT_TEXT[verdict]}。送审 ${head}，报告 sha256 ${rawSha256 ?? '未提交'}。`];
  for (const reason of reasons) lines.push(`- [${reason.code}] ${reason.acIds.join('、') || '全部验收条目'}：${reason.detail}`);
  return lines.join('\n');
}
