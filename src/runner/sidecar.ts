import type { ProviderFailure } from '../dispatcher/provider-failover.ts';
import { execFile } from 'node:child_process';
import { LIFECYCLE_COMMANDS } from '../lifecycle-policy.ts';
// Per-agent sidecar pool. Each company employee instance gets a private comm
// directory and an in-memory credential held by the plugin; agents receive only
// SCK_COMM_DIR/SCK_COMM_KEY in their spawn env and never see auth material.
// The sidecar claims tasks on the instance's behalf (dispatcher calls claim()),
// keeps the lease alive while a turn runs, relays `sck call` requests through
// req/res files, and ingests report.md/blocker.md when a turn ends.
import { advancedWorktreeHead, ExecutionJournal, stewardWorkResult, workResult, finalAnswer, type ExecutionAttempt, type ResultDeliveryRef, type ResultFacts, type StewardVerdictResolver, type SupersededCause } from './lifecycle.ts';
import type { LeaseTurnActivity, TurnActivity, TurnEnded } from './contracts.ts';
import { RuntimeResultError } from './turn-result.ts';
import { OpsCircuit } from "./ops-circuit.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { answerFile, latestAnswer, latestFindings, taskBrief } from "../dispatcher/brief.ts";
import { basename, dirname, join } from "node:path";
import {
  blockerPath, commDir, ensureCommDirs, readJsonFile, readTextFile, reportPath, reqDir, resDir,
  writeFileAtomic, type CommRequest, type CommResponse,
} from "../comm.ts";
import { serviceHome } from "./env.ts";
import type { ActiveLease, ClaimResult, CompanyCore, Evidence, LeaseProof, TaskView, WorktreeAssignment } from "../contracts.ts";
import type { EmployeeInst, SupervisedTask, Workforce } from "../workforce.ts";
import { guardRelayResponse } from "../response-budget.ts";
import { isPaged, parseReclaimInput, parseWorktreeInput, taskIdOf } from "../query-input.ts";
import { arriving, SNAPSHOT_TOOLS, withinReplyCeiling } from "../reply-clock.ts";
import { STEWARD_RELAY_OPS_ALLOWLIST, STEWARD_RELAY_WRITE_OPS, stewardRelayOutbound, type StewardAssistOutcome } from "../steward/steward.ts";
import { clip, redactSecrets } from "../ops/redact.ts";
import { runCompanyTool, type CompanyToolFace } from "./company-tools.ts";
import { currentFormalSubmitRefusal, diagnosticFromFormalSubmitError, SUBMISSION_LABELS } from "../submission-receipt.ts";
import type { ManagedReportSlot, ManagedSubmissionReportSnapshots } from "./managed-submission-reports.ts";

/** The release the runner's self-update made live (the `current` symlink to plugin-releases/<sha>/<runtime dir>); undefined when it cannot be read. */
const qaRuntimeRelease = (): string | undefined => {
  try { return basename(dirname(realpathSync(join(serviceHome(), "current")))); } catch { return undefined; }
};
/** Stamp the actual running release onto a QA read answer; never a guessed value. */
const withQaRelease = <T extends { meta: object }>(value: T): T => {
  const release = qaRuntimeRelease();
  return (release ? { ...value, meta: { ...value.meta, runtimeRelease: release } } : value) as T;
};

const HEARTBEAT_MS = 60_000;
/** A submit that waits on unfinished CI re-checks on this cadence; the wait does not spend the retry budget. */
const CI_WAIT_RETRY_MS = 60_000;
/** Past this wait a result whose CI never succeeded is blocked with the reason, never retried indefinitely. */
const CI_WAIT_LIMIT_MS = 6 * 3_600_000;
const SWEEP_MS = 400;
const BASE_TOOLS = [
  "get_context", "get_task_history", "list_worktrees", "reclaim_worktrees", "list_worktree_audits", "checkpoint", "submit", "review", "report_blocker",
  "create_task", "resume_task", "retire_task",
  "record_owner_decision", "set_direction", "get_task_cost", "heartbeat", "deliverable_publish",
  // Manage capability (owner/product) only, enforced in core; writes land in audit.
  "def_list", "def_ensure", "project_disciplines_update",
  // owner only in core (rebind a blocked task to a registered project; audited, version-guarded).
  "task_project_update",
  // Company gateway (W4): boss-end commands through company_cmd, listed by company_cmd_catalog. Cloud only; the local face says so.
  "company_cmd", "company_cmd_catalog",
  // SYS01 bounded reads: owner-only company summary and byte-segment reads of long text (core enforces both).
  "get_admin_summary", "read_task_text", "read_worktree_refs", "record_acceptance_evidence", "acceptance_status", "acceptance_gate", "set_acceptance_gate",
  // #2356 coordinator seat: reads one submitted self-test report inside its task evidence and records a verdict; core enforces the coordinate capability.
  "adjudicate_self_test",
  // Mode 1 云端通道本地工具代跑中继：云端 agent 经此请求本地驻场管理员代跑绿区只读/幂等 ops。
  "steward_lane_assist",
  // MCP-2 云端通道收尾：桥接进程在按下发送前开闸（清旧 mcp_outcome）、轮询时读本租约代际的 MCP 结论。
  // 只作用于 live() 租约；agent 直接调也只能碰自己的租约。
  "lane_mcp_open", "lane_mcp_outcome", "lane_dot_open", "lane_dot_read",
  // 本机公司工具统一入口：Paseo 插件薄壳与 `sck mcp` 都经此转到 src/runner/company-tools.ts 的
  // runCompanyTool（绑定在租任务、校验、再按内层工具递归回本 dispatch）。
  "company_tool",
];

/** Still named by tasks written before credentials left the agent; answer with where to go instead of a bare "unknown tool". */
const RETIRED_TOOLS = new Set(["get_secret", "put_secret"]);

const hash = (text: string | undefined) => (text === undefined ? undefined : createHash("sha256").update(text).digest("hex"));

/** A leading blocker.md line that declares the subscription quota reset the way `report_blocker` takes it.
 *  The key tolerates case and `_` separators because this line is written by hand; the instant itself is
 *  handed to core.block unvalidated, so `parseQuotaResetsAt` stays the one validator both entries share. */
const BLOCKER_QUOTA_LINE = /^\s*quota_?resets_?at\s*[:：]\s*(.*)$/i;

/**
 * Reads the quota reset a blocker.md declares. The declaration is the file's first non-blank line — the
 * file entry point's equivalent of `report_blocker`'s `quotaResetsAt`:
 *
 *     quotaResetsAt: 2026-10-24T04:40:00Z
 *     正文…
 *
 * Only that line counts: a declaration further down (or one merely quoted in prose) must not silently
 * turn into hours of provider cooldown, so it is reported back through `misplaced` for the caller to log.
 * A line that declares the field with nothing after it is refused, exactly like a malformed call.
 */
export function blockerQuotaReset(text: string): { quotaResetsAt?: string; misplaced?: boolean } {
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex(line => line.trim() !== "");
  if (head < 0) return {};
  const declared = BLOCKER_QUOTA_LINE.exec(lines[head]!);
  if (!declared) {
    return lines.some(line => BLOCKER_QUOTA_LINE.test(line))
      ? { misplaced: true }
      : {};
  }
  const value = declared[1]!.trim();
  if (value === "") {
    throw Object.assign(new Error(
      "blocker.md declares quotaResetsAt with no value; write `quotaResetsAt: <ISO 8601 with a timezone offset>` as its first line",
    ), { code: "invalid" });
  }
  return { quotaResetsAt: value };
}

/** Capability broker behind the `ops_*` tools (OpsBroker). Credentials and login tokens stay on its side. */
export interface OpsGateway {
  readonly tools: readonly string[];
  /** `proof` is injected by the channel only (never from user arguments): the recovery read grant binding. */
  call(credential: string, taskId: string, tool: string, args: Record<string, unknown>, proof?: { grantId: string; grantFence: number }): Promise<unknown>;
  /** The employee instance is done with its lease or gone: drop every session opened for it (and report cleanup). */
  release(employeeId: string): void | { sessions: number; browserSpaces: number; pending: number };
  /** FV06: drop only the local session handles a recovery read grant opened (no remote logout). */
  releaseGrant?(grantId: string): number;
}

/**
 * 云端执行端的网关路由（只用结构类型，不在此 import src/cloud，避免插件包引入网关依赖）。
 * 实例由调用方组装：gateway 即 GatewayClient，tokens 即 AgentTokenCache，idpUserOf 从 agent_identity 查 ma_hono 用户 id。
 */
export interface CloudRoute {
  gateway: { call(token: string, command: string, input?: unknown): Promise<unknown> };
  tokens: {
    tokenFor(input: { employee: string; agentUserId: string; taskId: string; leaseRemainingMs: number }): Promise<string>;
    drop(input: { employee?: string; taskId: string }): void;
  };
  /** 查不到返回 undefined；查询失败视同查不到。 */
  idpUserOf(employeeId: string): Promise<string | undefined> | string | undefined;
}

/**
 * 走网关的 owner 级工具。网关命令名 = 工具名把 `_` 换成 `.`，且须在 src/command-guard.ts 的
 * OWNER_API_COMMANDS 或 HARD_OWNER_ONLY（def.*）中；tests/cloud-sidecar-route.test.ts 核对这一对应关系。
 */
export const CLOUD_OWNER_TOOLS: ReadonlySet<string> = new Set(["def_list", "def_ensure"]);

/**
 * 员工经 company_cmd 调用老板端的网关命令；company_cmd_catalog 列出其中本员工能调用的那部分（网关 cmd.catalog 按身份过滤）。
 * 只在注入 cloud 时走网关；本机模式直接说明需要云端执行端。
 */
export const COMPANY_CMD_TOOLS: ReadonlySet<string> = new Set(["company_cmd", "company_cmd_catalog"]);

/** 云端注入时，这些工具改走公司网关；其余（任务流 checkpoint/submit/review 等）保持本地。 */
export function routesToGateway(tool: string): boolean {
  return tool.startsWith("ops_") || CLOUD_OWNER_TOOLS.has(tool) || COMPANY_CMD_TOOLS.has(tool);
}

/**
 * 工具调用对应的网关命令与输入（taskId 已由调用方丢弃，只作用于当前租约任务）。
 * ops_* 保留原名，其余 owner 级工具把 `_` 换成 `.`；company_cmd 原样转发参数里的命令名与 input；company_cmd_catalog 固定为 cmd.catalog。
 */
export function cloudRequestOf(tool: string, args: Record<string, unknown>): { command: string; input: Record<string, unknown> } {
  if (tool === "company_cmd") {
    const input = args.input ?? {};
    if (typeof args.command !== "string") throw Object.assign(new Error("company_cmd 需要 command：网关命令名（字符串）"), { code: "invalid" });
    if (typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("company_cmd 的 input 必须是对象"), { code: "invalid" });
    return { command: args.command, input: input as Record<string, unknown> };
  }
  if (tool === "company_cmd_catalog") return { command: "cmd.catalog", input: {} };
  return { command: tool.startsWith("ops_") ? tool : tool.replace(/_/g, "."), input: args };
}

/** 本机没有公司网关：company_cmd 与 company_cmd_catalog 只能在云端执行端使用。 */
const NEEDS_CLOUD = "需要云端执行端：公司命令只在云端模式可用，本机没有公司网关";

export interface SidecarDeps {
  briefStaged?: (employee: string, claim: ClaimResult) => Promise<void>;
  managedLifecycle?: boolean;
  /** Narrow server-only writer; absent unless private report storage is explicitly configured. */
  managedSubmissionReports?: ManagedSubmissionReportSnapshots;
  readTurnResult?: (agent: string, turn: string, startedAt: number) => Promise<string>;
  /**
   * 总管判读接缝：答复没有手写首行口令时，由可注入的判读器给出结构化结论（submit/accept/return/block）。
   * 不注入即保持原行为。代码层硬约束判读器不得越过独立复核直接 accept 执行轮，且同任务连续自动跟进不超过 3 轮。
   */
  verdictResolver?: StewardVerdictResolver;
  /**
   * 云端通道 Mode 1 代跑中继：解析转录里的 OPS-REQUEST 或由 Steward 给出绿区协助结论。
   * 不注入时 steward_lane_assist 返回 escalate。
   */
  laneAssist?: (input: {
    taskId: string; taskSummary?: unknown; provider: string; phase: 'doing' | 'review';
    transcriptTail: string; round: number;
  }) => Promise<StewardAssistOutcome>;
  executionChanged?: (row: ExecutionAttempt) => Promise<void>;
  /**
   * Read-only authoritative facts (task lease identity, employee identity, and whether the delivery's write
   * already committed) used to retire a captured result whose delivery no longer exists. Optional: without
   * it a failed write is always treated as recoverable, never as proof that the result is invalid.
   */
  resultFacts?: (taskId: string, employee: string, delivery?: ResultDeliveryRef) => Promise<ResultFacts | undefined>;
  nativeExecution?: boolean;
  /**
   * 某一轮的工具完成遥测（只认成功完成的工具）。缺省 = 执行端不提供这类遥测，
   * 租约判读只能按「未知」处理，不能按「这一轮什么都没干」处理。
   */
  turnActivity?: (agent: string, turn: string) => TurnActivity | undefined;
  core: CompanyCore;
  workforce: Workforce;
  /** Absent in tests that do not exercise ops; `ops_*` tools are then unknown. */
  ops?: OpsGateway;
  /** ElevenLabs media studio (`media_*` tools): same gateway shape, the key stays in the plugin. */
  media?: OpsGateway;
  /** Browser-session media lane (`media_image`/`media_video`): drives the owner's logged-in web accounts. */
  browser?: OpsGateway;
  /** sync.so video studio (`sync_*` tools): same gateway shape; spend is approval-gated inside. */
  sync?: OpsGateway;
  /** 公司全景查询（`landscape.get`，只读公司库会话）；不注入时 company_landscape 返回 not_configured。 */
  landscape?: (args: { host?: string; repo?: string }) => Promise<unknown>;
  /** 云端执行端：注入后 `ops_*` 与 owner 级工具改走公司网关；不注入即本机模式，行为不变。 */
  cloud?: CloudRoute;
  /** Root under which per-instance comm dirs live. */
  runDir: string;

  log?: (message: string) => void;
  /** Injectable for tests. */
  heartbeatMs?: number;
  sweepMs?: number;
}

interface LiveClaim {
  instId: string;
  taskId: string;
  /** The server phase this lease was claimed for; review leases never submit a report.md. */
  phase: "doing" | "review";
  proof: LeaseProof;
  selfTestReportSlot?: ManagedReportSlot;
  /** Hash of artifact content already consumed, so a stale file never submits twice. */
  reportHash?: string;
  blockerHash?: string;
  /** Turns that ended without any closeout artifact while this claim was live. */
  nudges?: number;
  /** Server-side lease end, written by claim, heartbeat and recovery. The cloud gateway bounds its token by what is left of it. */
  leaseExpiresAt?: number;
}

/** What settle() found for a finished turn; `silent` carries the still-open round. */
export interface SettleResult {
  status: "ingested" | "no_claim" | "silent" | "pending";
  silent?: { deliveryId?: string; instId: string; taskId: string; nudges: number; phase: "doing" | "review" };
}

const ORPHAN_PREFIX = "orphaned-";
/**
 * Reads of a finished turn's final answer before the execution gives up. A late answer clears within this window
 * (about 17 minutes of backoff from 10 seconds, capped at one minute); after it the task is blocked, not left collecting.
 */
const RESULT_READ_ATTEMPTS = 20;
const resultReadDelay = (tries: number) => Math.min(60_000, 10_000 * 2 ** (tries - 1));
/**
 * task.md and findings/round-NN.md for the lease just taken: what the dispatch message points the employee at. The comm
 * dir outlives tasks, so an earlier task's findings are removed first.
 */
function stageBrief(dir: string, claim: ClaimResult & { selfTestReportSlot?: ManagedReportSlot }): boolean {
  try { writeBrief(dir, claim); return true; } catch (error) { console.warn(`task brief for ${claim.task?.id} not staged: ${(error as Error).message}`); return false; }
}
function writeBrief(dir: string, claim: ClaimResult & { selfTestReportSlot?: ManagedReportSlot }): void {
  rmSync(join(dir, "findings"), { recursive: true, force: true });
  const reportHelp = claim.selfTestReportSlot
    ? "\n本轮结构化自测报告写入 SCK_COMM_DIR 下的相对位置 `" + claim.selfTestReportSlot.relativeFile +
      "`，索引的制品与报告同目录。不要引用旧投递或公用任务目录；这是待收录的槽，不是送审或验收。\n"
    : '';
  writeFileAtomic(join(dir, "task.md"), taskBrief(claim) + reportHelp);
  writeFileAtomic(join(dir, "notes.md"), claim.laneNotes ?? "（这条线的笔记暂时读不到，直接按 task.md 干活）\n");
  // 老板对上次受阻的答复：太长时消息指向这个文件，云端与网页通道把它内联进提示词。
  const answer = latestAnswer(claim.history);
  if (answer) writeFileAtomic(join(dir, "answer.md"), answerFile(answer)); else rmSync(join(dir, "answer.md"), { force: true });
  const findings = latestFindings(claim.history);
  if (!findings) return;
  mkdirSync(join(dir, "findings"), { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dir, findings.file), findings.text);
}

/** Preserved artifacts of earlier leases on the task; claim.json lists them for the next holder. */
function orphanedArtifacts(evidenceDir: string): string[] {
  try { return readdirSync(evidenceDir).filter(f => f.startsWith(ORPHAN_PREFIX) && f.endsWith(".md")).sort().map(f => join(evidenceDir, f)); }
  catch { return []; }
}

export class SidecarPool {
  private readonly launched = new Set<string>();
  private readonly quarantined = new Set<string>();
  private readonly creds = new Map<string, string>();
  private readonly keys = new Map<string, string>();
  /** Role and the task each instance's model session is keyed on. Fixed at spawn: a session serves one task. */
  private readonly roles = new Map<string, {role:string; task?:string}>();
  private readonly claims = new Map<string, LiveClaim>();
  /** instId → task of the last lease it held; names the task a report written after the lease ended belongs to. */
  private readonly lastTask = new Map<string, string>();
  private readonly instByAgent = new Map<string, string>();
  private readonly beats = new Map<string, ReturnType<typeof setInterval>>();
  private readonly active = new Set<string>();
  private readonly processing = new Set<string>();
  private sweeper?: ReturnType<typeof setInterval>;

  /** Last claim denial code per instance: the dispatcher reads it after a lost claim (see claimDenial). */
  private readonly denials = new Map<string, string>();
  private readonly opsCircuit: OpsCircuit;
  private readonly journal?: ExecutionJournal;
  private readonly flushing = new Set<string>();
  private readonly starts = new Map<string, string | undefined>();
  // Host turn IDs can be reused after a canceled execution or a new delivery.
  // Count accepted starts, rather than timestamps (two starts may share a millisecond).
  private startSequence = 0;
  private readonly closeoutStarts = new Map<string, number>();
  turnCloseoutKey(agent: string, turn: string): string {
    const identity = JSON.stringify([agent, turn]);
    return JSON.stringify([agent, turn, this.closeoutStarts.get(identity) ?? 0]);
  }
  private closed = false;
  constructor(private readonly deps: SidecarDeps) {
    this.opsCircuit = new OpsCircuit(deps.runDir);
    if (deps.managedLifecycle) this.journal = new ExecutionJournal(join(dirname(deps.runDir), 'private', 'executions', hash(deps.runDir)!));
  }
  private async changed(row: ExecutionAttempt): Promise<void> {
    this.journal!.save(row);
    await this.deps.executionChanged?.(row).catch(() => this.log(`execution status mirror deferred: ${row.task}`));
  }
  /** A runtime start acknowledgement, never merely a queued prompt. */
  async turnStarted(agent: string, turn?: string): Promise<void> {
    if (!this.journal) return;
    this.starts.set(agent, turn);
    const employee = this.instByAgent.get(agent), live = employee ? this.claims.get(employee) : undefined;
    if (!employee || !live) return; // spawn can emit before bindAgent; bind replays this acknowledgement
    const row = this.journal.reserve(employee, live.phase, live.proof);
    if (row.result || ['settled', 'superseded', 'collecting'].includes(row.state)) return;
    if (row.state === 'interrupted' && turn) row.turns = row.turns.filter(value => value !== turn);
    if (row.state === 'running' && row.turn === turn) return;
    if (turn) {
      const identity = JSON.stringify([agent, turn]);
      this.closeoutStarts.delete(identity);
      this.closeoutStarts.set(identity, ++this.startSequence);
      if (this.closeoutStarts.size > 512) this.closeoutStarts.delete(this.closeoutStarts.keys().next().value!);
    }
    row.startedAt = Date.now();
    row.agent = agent; row.turn = turn; row.state = 'running';
    await this.changed(row);
  }
  /** Capture the result before attempting cloud writes. Duplicate/late events cannot consume a new lease. */
  async settleExecution(event: TurnEnded): Promise<SettleResult | undefined> {
    if (!this.journal) return;
    // An adopted PID may die before claims are reattached at startup. Use its original, durable
    // agent/turn/delivery, never the current unstarted delivery. The existing cloud mirror is fenced.
    if (event.outcome.kind === 'failed' && event.outcome.error?.code === 'native_process_exited') {
      if (!event.turnId) return { status: 'no_claim' };
      const row = this.journal.rows().find(r => r.agent === event.agent.id && r.turn === event.turnId && !r.result
        && (r.state === 'running' || r.state === 'interrupted' && r.turns.includes(event.turnId!)));
      if (!row) return { status: 'no_claim' };
      if (row.state === 'running') {
        if (!row.turns.includes(event.turnId)) row.turns.push(event.turnId);
        row.state = 'interrupted'; await this.changed(row);
      }
      const live = this.claims.get(row.employee);
      return live?.proof.deliveryId === row.proof.deliveryId
        ? { status: 'silent', silent: { deliveryId: row.proof.deliveryId, instId: row.employee, taskId: row.task, nudges: 3, phase: row.phase } }
        : { status: 'no_claim' };
    }
    const employee = this.instByAgent.get(event.agent.id);
    if (!employee) return { status: 'no_claim' };
    const live = this.claims.get(employee);
    const current = live ? this.journal.read(employee, live.proof.deliveryId) : undefined;
    // Paseo can reuse foreground-turn-1 after refreshing a provider session. A new delivery's actual start wins.
    const belongsToCurrent = current?.startedAt && current.turn === event.turnId && !['settled','superseded'].includes(current.state);
    const prior = event.turnId && current?.turns.includes(event.turnId) ? current
      : !belongsToCurrent && this.journal.rows().find(r => r.employee === employee && !!event.turnId && r.turns.includes(event.turnId));
    if (prior && prior.state === 'interrupted' && live?.proof.deliveryId === prior.proof.deliveryId) {
      return { status: 'silent', silent: { deliveryId: prior.proof.deliveryId, instId: employee, taskId: prior.task, nudges: 3, phase: prior.phase } };
    }
    // A repeated end event keeps the read schedule, so a burst of duplicates cannot spend the bounded read attempts.
    if (prior) {
      if (prior.state !== 'collecting') await this.flushExecution(prior);
      else if (prior.nextRetry <= Date.now()) await this.collectExecution(prior);
      return { status: prior.state === 'settled' ? 'ingested' : 'pending' };
    }
    const row = live ? this.journal.reserve(employee, live.phase, live.proof)
      : this.journal.rows().filter(r => r.employee === employee && r.agent === event.agent.id
        && ['reserved', 'running', 'interrupted', 'collecting'].includes(r.state)).sort((a, b) => b.at - a.at)[0];
    // Losing an in-memory claim must not discard completed work. Its saved proof is only used for a fenced core call.
    if (!row) return { status: 'no_claim' };
    if (row.turn && event.turnId && row.turn !== event.turnId) return { status: 'no_claim' };
    if (row.result) { await this.flushExecution(row); return { status: 'pending' }; }
    if (event.turnId) row.turns.push(event.turnId);
    row.agent = event.agent.id;
    row.turn = event.turnId ?? row.turn;
    row.finalText = finalAnswer(event);
    if (event.outcome.kind !== 'completed') {
      row.state = 'interrupted'; await this.changed(row);
      // Failed/canceled output is never treated as a successful business result.
      return { status: 'silent', silent: { deliveryId: row.proof.deliveryId, instId: employee, taskId: row.task, nudges: 3, phase: row.phase } };
    }
    const dir = this.commDirFor(employee);
    // Snapshot artifacts with this delivery before any asynchronous cloud mirror can yield to a new claim.
    row.artifacts = live?.proof.deliveryId === row.proof.deliveryId
      ? { raw: readTextFile(join(dir, 'result.json')), blocker: readTextFile(blockerPath(dir)), report: readTextFile(reportPath(dir)) } : {};
    row.state = 'collecting'; await this.changed(row);
    return this.collectExecution(row);
  }
  /** 本任务上一条投递留下的连续自动跟进轮数；同一行的结论已定过就沿用它，重复收集不会重复加一。 */
  private priorAutoFollowups(row: ExecutionAttempt): number {
    if (row.autoFollowups !== undefined) return row.autoFollowups;
    const prior = this.journal?.rows().filter(other => other.task === row.task && other.proof.deliveryId !== row.proof.deliveryId)
      .filter(other => other.proof.expectedVersion < row.proof.expectedVersion)
      .sort((a, b) => b.proof.expectedVersion - a.proof.expectedVersion)[0];
    return prior?.autoFollowups ?? 0;
  }
  private async collectExecution(row: ExecutionAttempt): Promise<SettleResult> {
    if (!row.finalText && !row.artifacts?.raw && !row.artifacts?.report && !row.artifacts?.blocker && this.deps.readTurnResult) {
      try {
        if (!row.agent || !row.turn) throw new Error('missing turn identity');
        row.finalText = await this.deps.readTurnResult(row.agent, row.turn, row.startedAt ?? row.createdAt ?? 0);
        if (!row.finalText.trim()) throw new Error('empty runtime result');
        row.error = undefined;
        await this.changed(row);
      } catch (error) {
        // A late answer is normal, so each failure is retried. Only the bounded window decides that it never arrives.
        row.tries++; row.error = `runtime_result_unavailable:${error instanceof RuntimeResultError ? error.reason : 'read_failed'}`;
        if (row.tries >= RESULT_READ_ATTEMPTS) return this.blockUnreadableResult(row);
        row.nextRetry = Date.now() + resultReadDelay(row.tries);
        await this.changed(row);
        return {status: 'pending'};
      }
    }
    try {
      const { raw, blocker, report } = row.artifacts ?? {}; // Never read a later delivery's shared files during recovery.
      if (blocker !== undefined) {
        row.result = workResult('', row.phase, { summary: blocker, outcome: 'blocked' });
        row.verdictVia = 'written'; row.autoFollowups = 0;
      } else {
        // 首行口令是首选；没有口令时交给注入的判读器，熔断与越权限制在 stewardWorkResult 内硬执行。
        const verdict = await stewardWorkResult(report || row.finalText || '', row.phase, raw === undefined ? undefined : JSON.parse(raw), {
          resolver: this.deps.verdictResolver, task: row.task, employee: row.employee, deliveryId: row.proof.deliveryId,
          autoFollowups: this.priorAutoFollowups(row),
        });
        row.result = verdict.result; row.verdictVia = verdict.via; row.autoFollowups = verdict.autoFollowups;
      }
      row.state = 'pending'; row.nextRetry = 0;
    } catch {
      row.state = 'attention'; row.error = '工作结果缺失或复核结论不明确';
      // Missing business output is a genuine work gap; the runner records it, no protocol troubleshooting is assigned.
      row.result = workResult('', row.phase, { outcome: 'blocked', summary: '本轮已结束，但工作结果缺失或复核结论不明确，需要补充工作结论。' });
      row.state = 'pending';
    }
    await this.changed(row);
    await this.flushExecution(row);
    return { status: (row as ExecutionAttempt).state === 'settled' ? 'ingested' : 'pending' };
  }
  /**
   * The read window ended without a final answer. Submit an explicit block instead of collecting forever: the owner
   * resumes the task, and the execution record, worktree, branch and commits already produced are left untouched.
   * The summary is fixed at this point, so retried commits keep the same idempotency key.
   */
  private async blockUnreadableResult(row: ExecutionAttempt): Promise<SettleResult> {
    row.result = workResult('', row.phase, { outcome: 'blocked', summary: `回合结束后执行端连续 ${RESULT_READ_ATTEMPTS} 次未能读取本轮最终答复（${row.error}）。执行记录、工作树与已有提交均已保留；请先核对运行时会话中该回合的最终答复，再恢复任务。` });
    row.state = 'pending'; row.nextRetry = 0;
    await this.changed(row);
    await this.flushExecution(row);
    return { status: (row as ExecutionAttempt).state === 'settled' ? 'ingested' : 'pending' };
  }
  /** Also called by the existing dispatcher cadence after restart; no additional scheduler. */
  async retryExecutions(): Promise<void> {
    if (!this.journal || this.closed) return;
    for (const row of this.journal.rows()) {
      // A channel that cannot deliver (process restart quarantined it, or the agent is gone) never reaches the
      // write attempt that would expose a stale delivery. The same authoritative facts still retire the result.
      if (row.state === 'pending' && (!this.launched.has(row.employee) || this.quarantined.has(row.employee))) {
        if (row.nextRetry > Date.now()) continue;
        const verdict = await this.staleResultCause(row).catch(() => undefined);
        if (verdict === 'landed') await this.markResultSettled(row, 'recorded');
        else if (verdict) await this.expireResult(row, verdict, 'channel_unavailable');
      } else if (row.state === 'interrupted' && row.providerFailure && row.nextRetry <= Date.now()) {
        await this.releaseProviderFailure(row).catch(() => undefined);
      } else if (row.state === 'collecting' && row.nextRetry <= Date.now()) {
        await this.collectExecution(row);
      } else if (row.state === 'pending' && row.nextRetry <= Date.now()) await this.flushExecution(row);
    }
  }
  private async releaseProviderFailure(row: ExecutionAttempt): Promise<void> {
    if (!row.providerFailure || this.flushing.has(row.employee)) return;
    this.flushing.add(row.employee);
    try {
      await this.deps.workforce.recordProviderFailure?.(row.employee, row.proof, row.providerFailure);
      if (!this.deps.core.release) throw new Error('core release unavailable');
      const cred = await this.credentialFor(row.employee);
      await this.deps.core.release(cred, row.proof, {
        text: '【通道回滚】供应商明确失败，执行端已记录分流预算，保留任务阶段。',
        idempotencyKey: `sidecar-release:${row.employee}:${row.proof.deliveryId}`,
      });
      row.state = 'settled'; row.providerFailure = undefined; row.error = undefined;
      await this.changed(row);
      if (this.claims.get(row.employee)?.proof.deliveryId === row.proof.deliveryId) this.endLease(row.employee);
    } catch (error) {
      row.tries++; row.error = 'provider_failure_release_pending'; row.nextRetry = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(row.tries, 6));
      await this.changed(row);
      throw error;
    } finally { this.flushing.delete(row.employee); }
  }
  private async flushExecution(row: ExecutionAttempt): Promise<void> {
    if (!this.journal || !row.result || row.state !== 'pending' || this.closed || this.flushing.has(row.employee)) return;
    if (!this.launched.has(row.employee) || this.quarantined.has(row.employee)) return;
    this.flushing.add(row.employee);
    try {
      // Frozen proof + evidence: retry an uncertain commit exactly, before reading/updating its version.
      const core = this.deps.core;
      if (!row.prepared && row.result.action === 'submit') {
        const task = await this.callWithCred(row.employee, cred => core.getTask(cred, row.task));
        if (!row.result.evidence.sha && task.workIntent?.kind === 'code' && task.worktree?.worktreePath) {
          const path = task.worktree.worktreePath;
          const head = await advancedWorktreeHead((cmd, args, cwd) => new Promise(resolve =>
            execFile(cmd, args, { cwd, timeout: 10000, maxBuffer: 1024 * 1024 }, (error, stdout) =>
              resolve({ code: error ? 1 : 0, stdout: String(stdout ?? '') }))), path, task.worktree.branch);
          if (head) row.result.evidence.sha = head;
        }
        if (task.acceptanceEnvironment) row.result.evidence.acceptance = { ...row.result.evidence.acceptance, environment: task.acceptanceEnvironment };
        row.prepared = true;
        this.journal.save(row);
      }
      await this.deliverResult(row);
      await this.markResultSettled(row);
    } catch (error) {
      let code = String((error as { code?: string }).code ?? 'unavailable');
      let message = String((error as Error).message ?? '').slice(0, 300);
      row.lastRefusal = message || undefined;
      row.formalSubmitDiagnostic = row.phase === 'doing' && row.result.action === 'submit'
        ? diagnosticFromFormalSubmitError(error) : undefined;
      // A failure with no server code is transport loss: the write may have committed while its reply was
      // lost. Replay the identical frozen write once before judging; the core answers a stored transition
      // for this idempotency key, so a delivered result settles. A coded refusal already proved the write
      // did not commit (the core replays its idempotency record before refusing), so replaying is skipped.
      if ((error as { code?: string }).code === undefined) {
        try {
          await this.deliverResult(row);
          await this.markResultSettled(row, 'replay');
          return;
        } catch (replayError) {
          code = String((replayError as { code?: string }).code ?? 'unavailable');
          message = String((replayError as Error).message ?? '').slice(0, 300);
          if (message) row.lastRefusal = message;
          row.formalSubmitDiagnostic = row.phase === 'doing' && row.result.action === 'submit'
            ? diagnosticFromFormalSubmitError(replayError) : undefined;
        }
      }
      // Before spending another write on this result, ask the authoritative task/employee facts. A delivery the
      // task no longer names, a finished task or a retired identity can never accept it again; a still-current
      // lease, an unreadable fact, a transient auth loss or a network error must keep the result and its retries.
      // A result the core already recorded is settled, never superseded: its delivery succeeded.
      const stale = await this.staleResultCause(row).catch(() => undefined);
      if (stale === 'landed') { await this.markResultSettled(row, 'recorded'); return; }
      if (stale) { await this.expireResult(row, stale, code); return; }
      // A submit that waits on unfinished CI is not a refusal of the work: the retry budget is not spent. The result
      // stays pending with the same proof and evidence until CI succeeds, the lease ends, or the wait limit is reached.
      if (code === 'ci_pending') {
        // The lease can move while CI runs. Only the holder of this delivery keeps waiting; an unreadable task is unknown, not proof.
        const task = await this.callWithCred(row.employee, cred => this.deps.core.getTask(cred, row.task)).catch(() => undefined);
        if (task && (task.currentEmployee !== row.employee || task.deliveryId !== row.proof.deliveryId || task.fence !== row.proof.fence)) {
          row.state = 'superseded';
          await this.changed(row);
          this.log(`runner result superseded while waiting for CI ${row.task}`);
          return;
        }
        if (task) row.proof.expectedVersion = task.version;
        row.ciWaitSince ??= Date.now();
        row.error = code; row.nextRetry = Date.now() + CI_WAIT_RETRY_MS;
        if (Date.now() - row.ciWaitSince >= CI_WAIT_LIMIT_MS) {
          row.error = 'ci_wait_limit';
          this.blockResult(row, `CI 等待超时（超过 ${CI_WAIT_LIMIT_MS / 3_600_000} 小时仍无成功的 GitHub Actions run）：${message || '原因未知'}`);
        }
        await this.changed(row);
        this.log(`runner result waiting for CI ${row.task}: ${message || code}`);
        return;
      }
      // CI ran for this sha and nothing succeeded: waiting cannot change that, so the result is blocked with the reason at once.
      if (code === 'ci_failed') {
        row.error = code;
        this.blockResult(row, `CI 失败，成果未进入独立复核：${message || '原因未知'}`);
        await this.changed(row);
        this.log(`runner result blocked by failed CI ${row.task}: ${message || code}`);
        return;
      }
      row.tries++; row.error = code; row.nextRetry = Date.now() + Math.min(60000, 2000 * 2 ** Math.min(row.tries, 5));
      // Only a definitive version refusal permits changing the request; transport errors keep the original request.
      if (code === 'conflict' || code === 'lease_expired') {
        try {
          const task = await this.callWithCred(row.employee, cred => this.deps.core.getTask(cred, row.task));
          if (task.currentEmployee !== row.employee || task.deliveryId !== row.proof.deliveryId || task.fence !== row.proof.fence) row.state = 'superseded';
          else row.proof.expectedVersion = task.version;
        } catch { /* unknown is not proof that the lease disappeared */ }
      }
      if (row.state === 'pending' && row.tries >= 10 && row.result.action !== 'block' && ['invalid', 'acceptance_failed', 'conflict'].includes(code)) {
        this.blockResult(row, `执行端自动收尾持续未通过校验（${code}）：${message || '原因未知'}`);
      }
      await this.changed(row);
      this.log(`runner result pending ${row.task}: ${code}, attempt ${row.tries}`);
    } finally { this.flushing.delete(row.employee); }
  }
  /** The row's frozen write: same proof, same evidence, same idempotency key, so a replay is safe. */
  private deliverResult(row: ExecutionAttempt): Promise<unknown> {
    const core = this.deps.core;
    const evidence = this.journal!.evidence(row);
    return this.callWithCred(row.employee, cred => row.result!.action === 'submit' ? core.submit(cred, row.proof, evidence)
      : row.result!.action === 'accept' ? core.accept(cred, row.proof, evidence)
      : row.result!.action === 'return' ? core.returnTask(cred, row.proof, evidence)
      : core.block(cred, row.proof, 'owner', evidence));
  }
  /** Terminal record for a delivered result: the work is committed server-side, the live lease can end. */
  private async markResultSettled(row: ExecutionAttempt, via?: string): Promise<void> {
    row.state = 'settled'; row.error = undefined; row.formalSubmitDiagnostic = undefined;
    await this.changed(row);
    const live = this.claims.get(row.employee);
    if (live?.proof.deliveryId === row.proof.deliveryId) {
      for (const path of [reportPath(this.commDirFor(row.employee)), blockerPath(this.commDirFor(row.employee)), join(this.commDirFor(row.employee), 'result.json')]) this.archive(path, 'done');
      this.endLease(row.employee);
    }
    this.log(`runner ${row.result!.action} ${row.task} for ${row.employee}${via ? ` (${via})` : ''}`);
  }
  /** Replaces a result that cannot be submitted with a blocked one that states the reason. The original work stays in the journal. */
  private blockResult(row: ExecutionAttempt, reason: string): void {
    row.originalResult = row.originalResult ?? row.result;
    row.result = workResult('', row.phase, { outcome: 'blocked', summary: `${reason}。原始工作成果已经保存在执行记录，需检查后恢复。` });
    row.prepared = true;
    row.nextRetry = 0;
  }
  /**
   * Why this captured result can no longer be delivered, from authoritative task and employee facts.
   * `undefined` means either the delivery is still the task's lease or the facts could not be read: an
   * unreadable fact, like a temporary auth loss, is never proof that the work is invalid. `landed` means
   * the core already recorded this delivery's write under its idempotency key — the result was delivered
   * even though its reply was lost, so it settles rather than being judged stale.
   */
  private async staleResultCause(row: ExecutionAttempt): Promise<SupersededCause | 'landed' | undefined> {
    if (!this.journal || !row.result) return undefined;
    const facts = await this.deps.resultFacts?.(row.task, row.employee, {
      deliveryId: row.proof.deliveryId, fence: row.proof.fence,
      action: row.result.action, idempotencyKey: this.journal.evidence(row).idempotencyKey,
    });
    if (!facts) return undefined;
    if (facts.landed) return 'landed';
    const task = facts.task;
    if (!task) return 'task_missing';
    if (task.state === 'done' || task.state === 'void') return 'task_finished';
    if (facts.employee?.missing || facts.employee?.retired || facts.employee?.revoked) return 'employee_gone';
    if (task.state !== 'doing' && task.state !== 'review') return 'task_not_active';
    if (task.currentEmployee !== row.employee || task.deliveryId !== row.proof.deliveryId || task.fence !== row.proof.fence) return 'lease_replaced';
    return undefined;
  }
  /**
   * Terminal record for a result whose delivery is gone. The work product, the captured artifacts and the
   * core's last refusal stay in the journal; only delivery stops, so no duplicate submit or block follows.
   */
  private async expireResult(row: ExecutionAttempt, cause: SupersededCause, detail?: string): Promise<void> {
    row.state = 'superseded';
    row.supersededCause = cause;
    row.supersededAt = Date.now();
    row.error = `superseded:${cause}`;
    row.nextRetry = 0;
    await this.changed(row);
    if (this.claims.get(row.employee)?.proof.deliveryId === row.proof.deliveryId) this.endLease(row.employee);
    this.log(`runner result superseded ${row.task} for ${row.employee}: ${cause}${detail ? ` (${detail})` : ''}`);
  }
  private log(message: string) { this.deps.log?.(message); }

  /** The company employee behind a session: its instance, comm dir, role, and the task its model session is keyed on. */
  sessionOf(ref:string):{employee:string;comm:string;role?:string;task?:string}|undefined {
    const employee=ref.startsWith('employee:')?ref.slice(9):this.instByAgent.get(ref);
    if(!employee||!this.launched.has(employee)||this.quarantined.has(employee))return;
    const known=this.roles.get(employee);
    return {employee,comm:commDir(this.deps.runDir,employee),role:known?.role,task:known?.task};
  }

  /** The receiving employee's real role, for nudge drafts that must not be labelled 'owner'. */
  roleFor(instId: string): string | undefined {
    return this.roles.get(instId)?.role;
  }

  /** 领域复用：同一会话接续下一任务时只改登记的归属，使下一次 session_open 的模型用量归因跟随新任务。 */
  setSessionTask(instId: string, taskId: string): void {
    const known = this.roles.get(instId);
    if (known) this.roles.set(instId, { ...known, task: taskId });
  }

  /** Spawn env for a fresh instance: comm channel only. Minted credential stays in memory. */
  env(inst: EmployeeInst): Record<string, string> {
    this.roles.set(inst.id,{role:inst.role,task:inst.sessionTask});
    if (this.quarantined.has(inst.id) || (inst.paseoAgentId && !this.canReuse(inst))) {
      throw Object.assign(new Error("session channel cannot be restored; retire the instance"), { code: "stale_channel" });
    }
    const dir = commDir(this.deps.runDir, inst.id);
    ensureCommDirs(dir);
    const scratch = this.scratchDirFor(inst.id);
    const held = this.keys.get(inst.id);
    if (held) return { SCK_COMM_DIR: dir, SCK_COMM_KEY: held, SCK_SCRATCH_DIR: scratch, TMPDIR: scratch };
    this.launched.add(inst.id);
    const key = randomBytes(16).toString("hex");
    this.keys.set(inst.id, key);
    this.active.add(inst.id);
    if (inst.credential) this.creds.set(inst.id, inst.credential);
    this.ensureSweeper();
    return { SCK_COMM_DIR: dir, SCK_COMM_KEY: key, SCK_SCRATCH_DIR: scratch, TMPDIR: scratch };
  }

  /** Per-instance scratch root: agents put clones/builds/temp media here, never in /tmp or the host dir.
   *  Derived from the comm root so an overridden SCK_COMM_ROOT (tests, alternate homes) keeps it in one place. */
  scratchDirFor(instId: string): string {
    const dir = join(dirname(this.deps.runDir), "scratch", instId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Instance ids this pool is currently answering for; everything else in comm/ is a dead channel. */
  liveInstanceIds(): Set<string> {
    return new Set([...this.active, ...this.quarantined, ...this.keys.keys()]);
  }

  /** Absolute comm dir path for prompts — agents must never need to resolve env vars. */
  commDirFor(instId: string): string {
    return commDir(this.deps.runDir, instId);
  }

  /**
   * Paseo injects spawn env only at session create — resume/refresh opens get
   * env=undefined, which silently strips SCK_COMM_DIR/SCK_COMM_KEY from the
   * process. Every open does carry PASEO_AGENT_ID though, so sck can re-enter
   * comm mode through this pointer file (dir + key, no auth material).
   */
  private bindDir(): string {
    return join(dirname(this.deps.runDir), "comm-agents");
  }

  private keyFor(instId: string): string {
    const held = this.keys.get(instId);
    if (held) return held;
    throw new Error("channel binding requires an existing launch key");
  }

  private writeBinding(agentId: string, instId: string): void {
    try {
      mkdirSync(this.bindDir(), { recursive: true, mode: 0o700 });
      writeFileSync(join(this.bindDir(), agentId), `${commDir(this.deps.runDir, instId)}\n${this.keyFor(instId)}\n`, { mode: 0o600 });
    } catch (error) {
      this.log(`bind file ${agentId} failed: ${(error as Error).message}`);
    }
  }

  private dropBinding(agentId: string): void {
    try { unlinkSync(join(this.bindDir(), agentId)); } catch { /* already gone */ }
  }

  /** Only a launch bound in this process can be reused, including management wakes. */
  canReuse(inst: EmployeeInst): boolean {
    return !this.quarantined.has(inst.id) && this.launched.has(inst.id) && this.keys.has(inst.id) &&
      !!inst.paseoAgentId && this.instByAgent.get(inst.paseoAgentId) === inst.id;
  }

  bindAgent(instId: string, agentId: string): void {
    if (!this.launched.has(instId) || this.quarantined.has(instId)) throw new Error("channel was not launched in this process");
    for (const [agent, inst] of this.instByAgent) if (inst === instId) {
      this.instByAgent.delete(agent);
      this.dropBinding(agent);
    }
    this.instByAgent.set(agentId, instId);
    this.writeBinding(agentId, instId);
    if (this.starts.has(agentId)) void this.turnStarted(agentId, this.starts.get(agentId)).catch(error => this.log(`start record failed: ${String(error)}`));
  }

  private async credentialFor(instId: string): Promise<string> {
    const held = this.creds.get(instId);
    if (held) return held;
    return this.rotateCredential(instId);
  }

  private async rotateCredential(instId: string): Promise<string> {
    // Plugin restart or adoption: re-issue. Retired instances fail here (revoked + retired row).
    const rotated = await this.deps.workforce.rotate(instId);
    this.creds.set(instId, rotated);
    return rotated;
  }

  async readWorkspace(inst: EmployeeInst, taskId?: string, project?: string): Promise<WorktreeAssignment | undefined> {
    const workspace = await this.deps.core.readWorkspace?.(await this.credentialFor(inst.id), taskId, project);
    if (workspace) writeFileAtomic(join(commDir(this.deps.runDir, inst.id), 'workspace.json'), JSON.stringify(workspace));
    return workspace;
  }
  async releaseWorkspace(inst: EmployeeInst): Promise<void> {
    await this.deps.core.releaseWorkspace?.(await this.credentialFor(inst.id));
  }

  private static isAuthError(error: unknown): boolean {
    // 业务命令已被网关接受（作业已排队）：之后的失败即使文本像鉴权失败，也不能整段重发，否则同一命令会执行两次。
    if ((error as { accepted?: unknown })?.accepted === true) return false;
    return (error as {code?:string})?.code === 'unauthorized' || error instanceof Error && /invalid credential|unauthorized/i.test(error.message);
  }

  /** Retry once with a re-issued credential when a call rejects auth — a concurrent adopter may have rotated it. */
  private async callWithCred<T>(instId: string, fn: (cred: string) => Promise<T>): Promise<T> {
    const cred = await this.credentialFor(instId);
    try {
      return await fn(cred);
    } catch (error) {
      if (!SidecarPool.isAuthError(error)) throw error;
      return await fn(await this.rotateCredential(instId));
    }
  }



  private async staleClaim(held: LiveClaim): Promise<boolean> {
    try {
      const cred = await this.credentialFor(held.instId);
      const task = await this.deps.core.getTask(cred, held.taskId);
      return (task.state !== "doing" && task.state !== "review")
          || task.currentEmployee !== held.instId
          || task.deliveryId !== held.proof.deliveryId
          || (task.leaseExpiresAt !== undefined && Date.parse(task.leaseExpiresAt) <= Date.now());
    } catch {
      return false; // A failed read is unknown, not proof that an active reservation can be overwritten.
    }
  }

  /** Why the last claim of this instance was denied (for example worktree_busy), until its next claim. */
  claimDenial(instId: string): string | undefined {
    return this.denials.get(instId);
  }

  /** Claims the task as the instance and stages claim.json in its comm dir. */
  private async issueManagedReportSlot(task: TaskView, deliveryId: string, fence: number, holder: string): Promise<ManagedReportSlot | undefined> {
    if (!this.deps.managedSubmissionReports || task.state !== 'doing' || !task.projectOverlay) return undefined;
    return this.deps.managedSubmissionReports.issue({ projectId: task.projectOverlay, taskId: task.id, deliveryId, fence }, holder)
      .catch(() => { this.log('managed submission report slot unavailable'); return undefined; });
  }

  async claim(inst: EmployeeInst, task: SupervisedTask): Promise<ClaimResult | undefined> {
    if (this.quarantined.has(inst.id) || !this.launched.has(inst.id) || !this.keys.has(inst.id) ||
        (inst.paseoAgentId && !this.canReuse(inst))) {
      throw Object.assign(new Error("unhealthy session channel cannot claim"), { code: "stale_channel" });
    }
    const held = this.claims.get(inst.id);
    if (held) {
      // A local claim outliving its server lease (settle stopped heartbeats, a
      // supervisor revoked the lease) used to wedge here forever — verify and heal.
      if (!(await this.staleClaim(held))) {
        throw Object.assign(new Error("session already holds a lease"), { code: "already_claimed" });
      }
      this.log(`claim ${inst.id}: dropped stale lease on ${held.taskId}`);
      this.endLease(inst.id);
    }
    const cred = await this.credentialFor(inst.id);
    let result: ClaimResult;
    this.denials.delete(inst.id);
    try {
      result = await this.deps.core.claim(cred, task.id);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (["already_claimed", "forbidden", "no_available_task", "not_found", "worktree_busy"].includes(code)) {
        this.log(`claim ${task.id} denied for ${inst.id}: ${code} (${(error as Error).message?.slice(0, 160)})`);
        this.denials.set(inst.id, code);
        return undefined;
      }
      throw error;
    }
    this.deps.ops?.release(inst.id); // sessions never outlive the lease they were opened under
    this.deps.media?.release(inst.id);
    this.deps.sync?.release(inst.id);
    const dir = commDir(this.deps.runDir, inst.id);
    ensureCommDirs(dir);
    // Requests queued under the previous/no lease cannot consume this new one.
    for (const file of readdirSync(reqDir(dir))) {
      if (!file.endsWith(".json")) continue;
      try { unlinkSync(join(reqDir(dir), file)); } catch { continue; }
      writeFileAtomic(join(resDir(dir), file), JSON.stringify({ ok: false, error: "no_lease: request predates current claim" }));
    }
    // Evidence attachments (screenshots, exported reports, acceptance manuals) live
    // under the service home, keyed by task so handovers and reviewers share one
    // directory — deliberately outside any git repo so audits never bloat it.
    const evidenceDir = join(dirname(this.deps.runDir), "evidence", task.id);
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const selfTestReportSlot = await this.issueManagedReportSlot(result.task, result.deliveryId, result.fence, inst.id);
    const localClaim = { ...result, selfTestReportSlot };
    const { laneNotes: _notes, ...claimView } = localClaim; // notes.md carries the text; claim.json stays small.
    writeFileAtomic(join(dir, "claim.json"), JSON.stringify({ ...claimView, evidenceDir, orphanedArtifacts: orphanedArtifacts(evidenceDir) }));
    if (stageBrief(dir, localClaim)) await this.deps.briefStaged?.(inst.id, result)
      .catch(() => this.log(`work context snapshot unavailable: ${result.task.id}`));
    // A new lease must not inherit a previous turn's artifacts: archive them so an
    // identical-looking new report still submits instead of matching a stale hash.
    this.archive(reportPath(dir), "stale");
    this.archive(blockerPath(dir), "stale");
    this.claims.set(inst.id, {
      instId: inst.id, taskId: task.id, phase: result.task.state === "review" ? "review" : "doing",
      leaseExpiresAt: Date.parse(result.leaseExpiresAt),
      selfTestReportSlot,
      proof: { taskId: task.id, deliveryId: result.deliveryId, fence: result.fence, expectedVersion: result.task.version },
    });
    if (this.journal) {
      const row = this.journal.reserve(inst.id, result.task.state === 'review' ? 'review' : 'doing', this.claims.get(inst.id)!.proof);
      row.agent = inst.paseoAgentId ?? undefined;
      await this.changed(row);
      // 上一轮暂存的结果随任务留下，不随本地文件改名消失。
      this.preserveStaged(inst.id, this.lastTask.get(inst.id) ?? task.id);
      this.archive(join(dir, 'result.json'), 'stale');
    }
    this.startBeat(inst.id);
    this.log(`sidecar claimed ${task.id} for ${inst.id}`);
    return result;
  }

  /** Spawn/wake/workspace-handoff rollback after a pre-claim: hand the lease back without a
   * reviewer verdict — never routed through returnTask, which would fake a return and bounce
   * a review task back to doing. Cores without the release op let the lease expire on its own. */
  async releaseClaim(instId: string, _taskId: string, reason: string, options: { strict?: boolean; providerFailure?: ProviderFailure['cause'] } = {}): Promise<void> {
    const live = this.claims.get(instId);
    if (!options.strict) this.endLease(instId);
    if (!live) return;
    if (live.taskId !== _taskId) throw new Error('release task does not match allocation');
    const row = options.providerFailure ? this.journal?.read(instId, live.proof.deliveryId) : undefined;
    if (row) {
      row.providerFailure = options.providerFailure; row.state = 'interrupted'; await this.changed(row);
      await this.releaseProviderFailure(row); return;
    }
    try {
      if (options.providerFailure) await this.deps.workforce.recordProviderFailure?.(instId, live.proof, options.providerFailure);
      const cred = await this.credentialFor(instId);
      if (options.strict && !this.deps.core.release) throw new Error("core release unavailable");
      await this.deps.core.release?.(cred, live.proof, { text: `【通道回滚】${reason}`, idempotencyKey: `sidecar-release:${instId}:${live.proof.deliveryId}` });
      if (options.strict && this.claims.get(instId) === live) this.endLease(instId);
    } catch (error) {
      if (options.strict) throw error;
      this.log(`releaseClaim ${instId} failed (lease will expire): ${(error as Error).message}`);
    }
  }

  /** Turn ended: ingest the agent's artifacts, then let the lease live or die.
   * The keepalive is NOT stopped here — the claim may outlive this turn (multi-turn
   * work), and a claim whose beat died becomes an orphan no heartbeat can expire. */
  async settle(agentId: string, options: { infrastructureFailure?: boolean } = {}): Promise<SettleResult> {
    const instId = this.instByAgent.get(agentId);
    if (!instId) return { status: "no_claim" };
    const dir = commDir(this.deps.runDir, instId);
    const blocker = readTextFile(blockerPath(dir));
    const report = readTextFile(reportPath(dir));
    const live = this.claims.get(instId);
    if (!live) {
      await this.deps.core.releaseWorkspace?.(await this.credentialFor(instId)).catch(() => undefined);
      // No lease to act on; rename stale artifacts so they are not retried forever, keeping a copy
      // with the task so whoever claims it next can reuse work finished after the lease was lost.
      for (const [text, path] of [[blocker, blockerPath(dir)], [report, reportPath(dir)]] as const) {
        if (text !== undefined) this.orphan(instId, this.lastTask.get(instId), text, path);
      }
      return { status: "no_claim" };
    }
    // A review turn closes through `review` or report_blocker, never through a report.md
    // submit. Keep the lease and archive the non-closeout artifact instead of trying to
    // submit a review task (which would fail and then end a still-valid lease).
    if (live.phase === "review" && report !== undefined && hash(report) !== live.reportHash) {
      this.log(`review report.md is not a closeout for ${instId} on ${live.taskId}; archiving`);
      this.archive(reportPath(dir), "stale");
    }
    if (blocker !== undefined && hash(blocker) !== live.blockerHash) {
      await this.finish(instId, live, "owner", blocker, blockerPath(dir));
      return { status: "ingested" };
    }
    if (live.phase !== "review" && report !== undefined && hash(report) !== live.reportHash) {
      await this.finish(instId, live, undefined, report, reportPath(dir));
      return { status: "ingested" };
    }
    // Turn closed with the round still open: keep the lease while the caller decides
    // between a wake nudge and a server-side release; the count feeds that decision.
    if (!options.infrastructureFailure) live.nudges = (live.nudges ?? 0) + 1;
    this.log(`turn ended without new report/blocker: ${instId} on ${live.taskId} (silent turn ${live.nudges})`);
    return { status: "silent", silent: { deliveryId: live.proof.deliveryId, instId, taskId: live.taskId, nudges: live.nudges ?? 0, phase: live.phase } };
  }

  private async finish(
    instId: string, live: LiveClaim, to: "owner" | undefined,
    text: string, path: string,
  ): Promise<void> {
    const evidence: Evidence = { text, idempotencyKey: `sidecar-file:${instId}:${live.proof.deliveryId}:${hash(text)}` };
    try {
      const cred = await this.credentialFor(instId);
      if (to) {
        // SYS-QUOTA: a blocker.md declares its quota reset on its leading line; the file entry and
        // `sck call report_blocker` must carry the same field, or the same block means two things
        // depending on how the employee wrote it. A declaration the parser cannot use is refused
        // (never dropped quietly): the block fails, the artifact is archived as `.failed-`, and the
        // reason is logged. A line further down stays prose and is reported instead of applied.
        const declared = blockerQuotaReset(text);
        if (declared.misplaced) {
          this.log(`sidecar ${live.taskId} for ${instId}: blocker.md mentions quotaResetsAt after its first line; ignored — the declaration only counts as the first line`);
        }
        await this.deps.core.block(cred, live.proof, to, evidence, declared.quotaResetsAt);
      }
      else await this.deps.core.submit(cred, live.proof, evidence);
      this.log(`sidecar ${to ? "blocked" : "submitted"} ${live.taskId} for ${instId}`);
      if (this.claims.get(instId) === live) {
        this.archiveIngested(path, text, "done");
        this.endLease(instId);
      }
    } catch (error) {
      this.log(`sidecar finish ${live.taskId} for ${instId} failed: ${(error as Error).message}`);
      if (this.claims.get(instId) === live) {
        this.archiveIngested(path, text, "failed");
        this.endLease(instId); // lease is already gone or foreign; do not retry
      }
    }
  }

  /** The instance still holds its local lease on the task. */
  holdsLease(instId: string, taskId: string, deliveryId?: string): boolean {
    const live = this.claims.get(instId);
    return live?.taskId === taskId && (!deliveryId || live.proof.deliveryId === deliveryId);
  }

  /** A captured result must finish its fenced write before lease supervision can retry the work. */
  hasPendingResult(instId: string, taskId: string, deliveryId?: string): boolean {
    const delivery = deliveryId ?? this.claims.get(instId)?.proof.deliveryId;
    const row = delivery ? this.journal?.read(instId, delivery) : undefined;
    return !!row && row.task === taskId && (['collecting', 'pending'].includes(row.state) || row.state === 'interrupted' && !!row.providerFailure);
  }

  /**
   * 本次租约（task + delivery + fence）里、当前那一轮的工具完成遥测。
   * 只有持有者身份、任务、投递、围栏、轮次全部对得上的观测才算数：旧会话、别的任务、
   * 别的投递、别的围栏、别的轮次，以及没有轮次的记录，都不是本租约的证据。
   * 没有遥测（执行端不提供、轮次未知、记录已被回收）= 未知，调用方不能当成「什么都没干」。
   */
  turnActivity(instId: string, taskId: string): LeaseTurnActivity | undefined {
    const live = this.claims.get(instId);
    if (!live || live.taskId !== taskId) return undefined;
    const row = this.journal?.read(instId, live.proof.deliveryId);
    const turn = row?.turn;
    if (!row || !turn || !row.agent) return undefined;
    const activity = this.deps.turnActivity?.(row.agent, turn);
    if (!activity || activity.turn !== turn) return undefined;
    return { agent: row.agent, turn, proof: live.proof, toolsCompleted: activity.toolsCompleted,
      lastToolCompletedAt: activity.lastToolCompletedAt, lastActivityAt: activity.lastActivityAt };
  }

  /**
   * The lease was ended elsewhere (dispatcher revoked it server-side, or the task
   * moved on): drop the matching local claim so the instance can claim again.
   * taskId guards against dropping a newer claim than the one being revoked.
   */
  dropLease(instId: string, taskId?: string): void {
    const live = this.claims.get(instId);
    if (!live || (taskId !== undefined && live.taskId !== taskId)) return;
    this.endLease(instId);
  }

  /**
   * 保留本轮暂存的结果：轮次被中断时，暂存内容随任务留在证据目录里，不随本地文件一起消失，
   * 下一位持有人才能在交接里只读核实上一轮交到哪一步。
   */
  private preserveStaged(instId: string, taskId: string | undefined): void {
    if (!taskId) return;
    const path = join(this.commDirFor(instId), 'result.json');
    const text = readTextFile(path);
    if (text === undefined) return;
    this.orphan(instId, taskId, text, path, 'stale');
  }

  /** The instance no longer holds a lease: stop keepalive and drop every ops session opened under it. */
  private endLease(instId: string): void {
    const live = this.claims.get(instId);
    if (live) this.lastTask.set(instId, live.taskId);
    // 任务结束即丢弃该任务的 agent 令牌（只在内存里，丢弃不抛错）。
    if (live) this.deps.cloud?.tokens.drop({ employee: instId, taskId: live.taskId });
    this.stopBeat(instId);
    this.claims.delete(instId);
    const cleanup = this.deps.ops?.release(instId);
    if (cleanup && typeof cleanup === 'object' && cleanup.pending > 0) {
      this.log(`lease end ${instId}: ${cleanup.pending} browser space(s) pending cleanup; no remote logout is claimed`);
    }
    this.deps.media?.release(instId);
    this.deps.sync?.release(instId);
    // claim.json describes a dead lease — remove it so a re-used/woken agent knows it holds nothing.
    try { unlinkSync(join(commDir(this.deps.runDir, instId), "claim.json")); } catch { /* already gone */ }
  }

  private archive(path: string, tag: string): void {
    try { renameSync(path, `${path}.${tag}-${Date.now().toString(36)}`); } catch { /* already gone */ }
  }

  /** Archive an artifact no lease can ingest, preserving a copy in the task's evidence dir when the task is known. */
  private orphan(instId: string, taskId: string | undefined, text: string, path: string, tag = "orphaned"): void {
    if (taskId) {
      try {
        const dir = join(dirname(this.deps.runDir), "evidence", taskId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const kept = join(dir, `${ORPHAN_PREFIX}${basename(path, ".md")}-${instId}-${Date.now().toString(36)}.md`);
        writeFileSync(kept, text, { mode: 0o600 });
        this.log(`preserved ${basename(path)} of ${instId} for ${taskId} at ${kept}`);
      } catch (error) {
        this.log(`preserve ${basename(path)} of ${instId} failed: ${(error as Error).message}`);
      }
    }
    this.archive(path, tag);
  }

  /** Caller must still own the captured lease. Also preserve content rewritten
   * within that lease so the next settle can ingest it. */
  private archiveIngested(path: string, ingested: string, tag: string): void {
    const current = readTextFile(path);
    if (current === undefined || current !== ingested) return;
    this.archive(path, tag);
  }

  /** Agent archived: drop the binding and credential; any live lease expires on its own. */
  detachAgent(agentId: string): void {
    const instId = this.instByAgent.get(agentId);
    this.instByAgent.delete(agentId);
    this.dropBinding(agentId);
    if (!instId) return;
    if ([...this.instByAgent.values()].includes(instId)) return;
    this.endLease(instId);
    this.launched.delete(instId);
    this.quarantined.add(instId);
    this.creds.delete(instId);
    this.keys.delete(instId);
    this.active.delete(instId);
  }

  /**
   * Restart loses the in-memory channel state, but the workforce record still
   * names the bound agent and rotate() re-issues a credential — enough to prove
   * ownership and re-key the channel instead of quarantining every instance.
   * The pointer file carries the fresh key to the agent's next sck call, so a
   * running session keeps working across reloads.
   */
  async adopt(insts: EmployeeInst[]): Promise<void> {
    for (const inst of insts) {
      this.roles.set(inst.id,{role:inst.role,task:inst.sessionTask});
      if (!inst.paseoAgentId || this.canReuse(inst)) continue;
      try {
        const cred = await this.deps.workforce.rotate(inst.id); // retired/revoked insts throw
        this.creds.set(inst.id, cred);
        this.keys.set(inst.id, randomBytes(16).toString("hex"));
        this.launched.add(inst.id);
        this.active.add(inst.id);
        this.quarantined.delete(inst.id);
        this.instByAgent.set(inst.paseoAgentId, inst.id);
        ensureCommDirs(commDir(this.deps.runDir, inst.id));
        this.writeBinding(inst.paseoAgentId, inst.id);
        this.log(`sidecar adopted ${inst.id}: channel re-keyed`);
      } catch (error) {
        // The workforce row is dead — keep the deny-only binding until retirement.
        this.launched.delete(inst.id);
        this.keys.delete(inst.id);
        this.creds.delete(inst.id);
        this.quarantined.add(inst.id);
        this.instByAgent.set(inst.paseoAgentId, inst.id);
        this.active.add(inst.id);
        this.dropBinding(inst.paseoAgentId);
        ensureCommDirs(commDir(this.deps.runDir, inst.id));
        this.log(`sidecar quarantined ${inst.id}: ${(error as Error).message}`);
      }
    }
    // Claims are process state: rebuild any lease still alive server-side so the
    // instance keeps its seat (and any artifacts it wrote) across the restart.
    for (const inst of insts) {
      if (!this.launched.has(inst.id) || this.claims.has(inst.id)) continue;
      try { await this.rebuildClaim(inst); }
      catch (error) { this.log(`adopt lease check ${inst.id} failed: ${(error as Error).message}`); }
    }
    this.ensureSweeper();
  }

  /** A resume assigned this instance a lease server-side (no sidecar claim ran),
   *  so rebuild the local claim (channel proof + claim.json) from the authoritative server lease. */
  async adoptLease(inst: EmployeeInst): Promise<void> {
    if (!this.launched.has(inst.id)) throw new Error("unhealthy session channel cannot adopt a lease");
    await this.rebuildClaim(inst);
  }



  /**
   * Re-establish the local claim for a lease that survived the restart, then run the
   * turn-end ingest for artifacts the agent may have written while we were down.
   *
   * The server lookup is a complete credential-scoped query (`activeLeases`), not a task
   * list: listTasks is bounded and hides the employee's own review rows, which made a
   * review holder lose its lease after a plugin reload. The server remains the authority:
   * a local claim.json is only trusted for artifact delivery matching, never for deciding
   * that a lease exists. Ambiguous, expired, foreign or unreadable leases fail closed.
   */
  private async rebuildClaim(inst: EmployeeInst): Promise<void> {
    const cred = await this.credentialFor(inst.id);
    if (!this.deps.core.activeLeases) {
      throw new Error("core does not expose activeLeases; refusing to rebuild a lease from a bounded list");
    }
    const leases: ActiveLease[] = await this.deps.core.activeLeases(cred);
    const now = Date.now();
    const mine = leases.filter(lease => lease.currentEmployee === inst.id
      && (lease.state === "doing" || lease.state === "review")
      && !!lease.deliveryId
      && Number.isSafeInteger(lease.fence) && lease.fence >= 1
      && Number.isSafeInteger(lease.version)
      && typeof lease.leaseExpiresAt === "string"
      && Date.parse(lease.leaseExpiresAt) > now);
    const dir = commDir(this.deps.runDir, inst.id);
    if (mine.length > 1) {
      this.log(`sidecar adoption ambiguous for ${inst.id}: ${mine.length} active leases (${mine.map(l => l.taskId).join(", ")})`);
      return;
    }
    if (!mine.length) {
      // No server lease: the channel may still be live, but claim.json and artifacts are dead.
      // Artifacts finished after the lease was lost stay with their task as evidence.
      const lost = readJsonFile<Partial<ClaimResult>>(join(dir, "claim.json"))?.task?.id;
      this.endLease(inst.id);
      for (const path of [reportPath(dir), blockerPath(dir)]) {
        const text = readTextFile(path);
        if (text !== undefined) this.orphan(inst.id, lost, text, path, "stale");
      }
      return;
    }
    const lease = mine[0]!;
    const task = await this.deps.core.getTask(cred, lease.taskId);
    if (task.state !== lease.state || task.currentEmployee !== inst.id || task.deliveryId !== lease.deliveryId
        || !task.leaseExpiresAt || Date.parse(task.leaseExpiresAt) <= Date.now()
        || !Number.isSafeInteger(task.fence) || task.fence < 1 || !Number.isSafeInteger(task.version)) {
      this.log(`sidecar adoption lease ${lease.taskId} for ${inst.id} changed during recovery; not restoring`);
      return;
    }
    const claimPath = join(dir, "claim.json");
    const prior = readJsonFile<Partial<ClaimResult>>(claimPath);
    const trustedArtifacts = prior?.task?.id === task.id && prior.deliveryId === lease.deliveryId;
    const evidenceDir = join(dirname(this.deps.runDir), "evidence", task.id);
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    // Artifacts of another delivery are not this lease's closeout; keep them with their task.
    if (!trustedArtifacts) for (const path of [reportPath(dir), blockerPath(dir), join(dir, 'result.json')]) {
      const text = readTextFile(path);
      if (text !== undefined) this.orphan(inst.id, prior?.task?.id, text, path, "stale");
    }
    const selfTestReportSlot = await this.issueManagedReportSlot(task, lease.deliveryId, task.fence, inst.id);
    const snapshot = {
      ...(trustedArtifacts && prior ? prior : {}),
      selfTestReportSlot,
      task,
      deliveryId: lease.deliveryId,
      fence: task.fence,
      leaseExpiresAt: task.leaseExpiresAt,
      history: trustedArtifacts && Array.isArray(prior?.history) ? prior.history : [],
      worktree: task.worktree,
      evidenceDir,
      orphanedArtifacts: orphanedArtifacts(evidenceDir),
    } as ClaimResult & { evidenceDir: string; selfTestReportSlot?: ManagedReportSlot };
    this.claims.set(inst.id, {
      instId: inst.id, taskId: task.id, phase: lease.state,
      leaseExpiresAt: Date.parse(task.leaseExpiresAt),
      selfTestReportSlot,
      proof: { taskId: task.id, deliveryId: lease.deliveryId, fence: task.fence, expectedVersion: task.version },
    });
    this.startBeat(inst.id);
    this.log(`sidecar adopted ${lease.state} lease ${task.id} for ${inst.id}`);
    try {
      writeFileAtomic(claimPath, JSON.stringify(snapshot));
      stageBrief(dir, snapshot);
    } catch (error) {
      // The in-memory proof is enough for sck writes; a failed snapshot refresh must not
      // turn a valid recovered lease into no_lease.
      this.log(`adopted claim.json refresh ${inst.id} failed: ${(error as Error).message}`);
    }
    if (this.journal) {
      this.journal.reserve(inst.id, lease.state, this.claims.get(inst.id)!.proof);
      // Managed outputs are consumed only after a recorded turn end, never a partially written report.
      return;
    }
    if (!trustedArtifacts) return;
    const blocker = readTextFile(blockerPath(dir));
    const report = readTextFile(reportPath(dir));
    if (lease.state === "review") {
      // report.md is execute-phase closeout; archive it without ending a valid review lease.
      if (report !== undefined) {
        this.log(`adopted review lease ${task.id} for ${inst.id} has report.md; archiving it`);
        this.archive(reportPath(dir), "stale");
      }
      const claim = this.claims.get(inst.id);
      if (blocker !== undefined && claim) await this.finish(inst.id, claim, "owner", blocker, blockerPath(dir));
      return;
    }
    const claim = this.claims.get(inst.id);
    if (!claim) return;
    if (blocker !== undefined) await this.finish(inst.id, claim, "owner", blocker, blockerPath(dir));
    else if (report !== undefined) await this.finish(inst.id, claim, undefined, report, reportPath(dir));
  }

  private readonly renewals = new Map<string, Promise<boolean>>();
  /** Both supervision and periodic keepalive use this one proof owner. */
  async maintainLease(inst: EmployeeInst, taskId: string): Promise<boolean> {
    if (!this.claims.has(inst.id)) await this.rebuildClaim(inst);
    if (this.claims.get(inst.id)?.taskId !== taskId) return false;
    return this.renewCurrent(inst.id);
  }
  private renewCurrent(instId: string): Promise<boolean> {
    const prior = this.renewals.get(instId);
    if (prior) return prior;
    const pending = this.renewOnce(instId);
    this.renewals.set(instId, pending);
    void pending.finally(() => { if (this.renewals.get(instId) === pending) this.renewals.delete(instId); });
    return pending;
  }
  private async renewOnce(instId: string): Promise<boolean> {
    const live = this.claims.get(instId);
    if (!live || this.closed) return false;
    try {
      const result = await this.callWithCred(instId, cred => this.deps.core.heartbeat(cred, live.proof));
      if (this.claims.get(instId) !== live) return false;
      live.proof.expectedVersion = result.task.version;
      if (result.task.leaseExpiresAt) live.leaseExpiresAt = Date.parse(result.task.leaseExpiresAt);
      return true;
    } catch (error) {
      if (this.claims.get(instId) !== live) return false;
      try {
        const task = await this.callWithCred(instId, cred => this.deps.core.getTask(cred, live.taskId));
        if (this.claims.get(instId) === live && task.currentEmployee === instId && task.deliveryId === live.proof.deliveryId
            && (!task.leaseExpiresAt || Date.parse(task.leaseExpiresAt) > Date.now())) {
          live.proof.expectedVersion = task.version; live.proof.fence = task.fence;
          if (task.leaseExpiresAt) live.leaseExpiresAt = Date.parse(task.leaseExpiresAt);
          this.log(`heartbeat ${instId} resynced after: ${(error as Error).message}`);
          return false;
        }
      } catch {
        this.log(`heartbeat ${instId} deferred: identity or database unavailable; retaining execution proof`);
        return false;
      }
      this.log(`heartbeat ${instId} failed: ${(error as Error).message}`);
      if (this.claims.get(instId) === live) { this.preserveStaged(instId, live.taskId); this.endLease(instId); }
      return false;
    }
  }
  private startBeat(instId: string): void {
    this.stopBeat(instId);
    const beat = setInterval(() => {
      if (!this.claims.has(instId)) { this.stopBeat(instId); return; }
      void this.renewCurrent(instId);
    }, this.deps.heartbeatMs ?? HEARTBEAT_MS);
    if (typeof beat === 'object' && 'unref' in beat) beat.unref();
    this.beats.set(instId, beat);
  }

  private stopBeat(instId: string): void {
    const beat = this.beats.get(instId);
    if (beat) clearInterval(beat);
    this.beats.delete(instId);
  }

  /**
   * 受管轮次的暂存落库：把本轮结论写成一条耐久检查点，并如实回报它是否落库。
   * 落库失败不影响本轮结果本身（结果文件已写），但回报必须说清没有检查点：没有检查点的暂存
   * 在本轮被中断后就不可核实。
   */
  private async stageStaged(instId: string, claim: LiveClaim, value: { summary: string; sha?: string }): Promise<Record<string, unknown>> {
    const text = String(value.summary ?? '').trim();
    if (!text) return { state: 'staged', label: SUBMISSION_LABELS.staged, checkpointRecorded: false, checkpointReason: 'empty_result' };
    const stage = this.deps.core.stageSubmission?.bind(this.deps.core);
    if (!stage) return { state: 'staged', label: SUBMISSION_LABELS.staged, checkpointRecorded: false, checkpointReason: 'unsupported' };
    try {
      const receipt = await this.callWithCred(instId, cred => stage(cred, claim.proof, { text, ...(value.sha ? { sha: value.sha } : {}) }));
      return { state: receipt.state, label: receipt.label, delivery: receipt.delivery, fence: receipt.fence,
        checkpointRecorded: true, checkpointRef: receipt.auditRef };
    } catch (error) {
      if (SidecarPool.isAuthError(error)) throw error;
      const reason = String((error as { code?: string }).code ?? 'error');
      this.log(`staged checkpoint not recorded for ${instId} ${claim.taskId}: ${reason}`);
      return { state: 'staged', label: SUBMISSION_LABELS.staged, checkpointRecorded: false, checkpointReason: reason };
    }
  }

  /** Injected-proof write tools plus identity-scoped reads; capability enforcement stays in core. */
  private async dispatch(
    instId: string, tool: string, args: Record<string, unknown>, forceRotate: boolean,
    request: { lease: LiveClaim | undefined },
  ): Promise<unknown> {
    const requestLease = request.lease;
    const core = this.deps.core;
    const ops = this.deps.ops;
    const media = this.deps.media;
    const browser = this.deps.browser;
    const sync = this.deps.sync;
    const lifecycleTools = new Set(['checkpoint', 'submit', 'review', 'report_blocker', 'heartbeat', 'create_task', 'resume_task', 'retire_task']);
    if (this.journal && lifecycleTools.has(tool)) {
      const current = this.claims.get(instId);
      if (!current || current !== requestLease) return { managedBy: 'runner', message: '执行端负责保存和处理本轮结果，请直接输出工作结论并结束本轮。' };
      if (tool === 'checkpoint' || tool === 'heartbeat') return { recorded: true, managedBy: 'runner' };
      if (['create_task', 'resume_task', 'retire_task'].includes(tool)) return { managedBy: 'runner', message: '任务推进由执行端管理；请在工作结论中说明后续建议。' };
      // Compatibility for an already-running old prompt. This stores business output only.
      const declaredSha = args.sha ?? (args.acceptance as { sha?: string } | undefined)?.sha;
      const sha = typeof declaredSha === 'string' && declaredSha ? declaredSha : undefined;
      const value = { summary: String(args.text ?? ''), ...(tool === 'review' ? { review: args.decision } : {}),
        ...(tool === 'report_blocker' ? { outcome: 'blocked' } : {}), ...(sha ? { sha } : {}) };
      writeFileAtomic(join(this.commDirFor(instId), 'result.json'), JSON.stringify(value));
      // 暂存不是入审。交卷落一条耐久检查点，同任务的新持有人才能只读核实旧轮交到哪一步；回报里说清是暂存。
      const staged = tool === 'submit' ? await this.stageStaged(instId, requestLease, value) : undefined;
      return { recorded: true, managedBy: 'runner', ...(staged ?? {}),
        message: staged?.checkpointRecorded === true
          ? '仅暂存，结束本轮后送审：结果已暂存并留下交接检查点；尚未入审，以权威审计为准。'
          : '工作结果已保存，结束本轮即可，执行端自动处理。' };
    }
    if (tool === "__list__") return { tools: [...BASE_TOOLS.filter(tool => !this.journal || !lifecycleTools.has(tool)), ...(ops?.tools ?? []), ...(media?.tools ?? []), ...(browser?.tools ?? []), ...(sync?.tools ?? [])] };
    if (tool === "heartbeat") return { ok: true }; // the sidecar owns keepalive
    // 本机公司工具：绑定、校验、错误映射全在 src/runner/company-tools.ts；内层工具调用递归回本
    // dispatch（同一 request 租约），company_tool 自身不可递归。租约取本次请求对应的 claim，与 live() 同义。
    // 它不取本层凭证（内层调用各自取），所以分发留在凭证阶段之前；路由写成 case，与表内其它工具一致。
    switch (tool) {
      case "company_tool": {
        const claim = this.claims.get(instId);
        const name = typeof args.name === "string" ? args.name : "";
        const inner = args.args !== undefined ? args.args : args.arguments;
        const face: CompanyToolFace = {
          lease: () => claim && claim === requestLease
            ? { taskId: claim.taskId, phase: claim.phase, leaseExpiresAt: claim.leaseExpiresAt }
            : undefined,
          call: async (innerTool, innerArgs): Promise<CommResponse> => {
            if (innerTool === "company_tool") return { ok: false, error: "forbidden: 公司工具不能递归调用" };
            try {
              return { ok: true, data: await this.dispatch(instId, innerTool, innerArgs, forceRotate, request) };
            } catch (error) {
              // 鉴权失败交给外层 respond() 换凭证重试一次，不在这里吞掉。
              if (SidecarPool.isAuthError(error)) throw error;
              const e = error as Error & { code?: string };
              return { ok: false, error: `${e.code ?? "error"}: ${e.message}` };
            }
          },
          capabilityTools: () => this.capabilityTools(),
          ...(this.deps.landscape ? { landscape: this.deps.landscape } : {}),
        };
        const res = await runCompanyTool(name, inner ?? {}, face);
        if (!res.ok) throw Object.assign(new Error(res.message), { code: res.code });
        return res.value;
      }
    }
    if (tool === "claim_next") throw Object.assign(new Error("任务由调度通道代领，无需手动 claim"), { code: "forbidden" });
    // 云端路由（只在注入 cloud 时启用）：先核对租约，再去换令牌；无租约直接拒绝，不碰身份服务。
    if (this.journal && tool === 'company_cmd' && (LIFECYCLE_COMMANDS as readonly string[]).includes(String(args.command))) {
      return { managedBy: 'runner', message: '任务状态和派工由执行端处理，请在工作结果中说明需要的调整。' };
    }
    const cloud = this.deps.cloud;
    if (cloud && routesToGateway(tool)) {
      const claim = this.claims.get(instId);
      if (!claim || claim !== requestLease) throw Object.assign(new Error("no matching active lease for this request"), { code: "no_lease" });
      // 与本机网关一样：请求里的 taskId 被丢弃，只作用于当前租约任务。
      const { taskId: _requested, ...rest } = args;
      const request = cloudRequestOf(tool, rest);
      return this.callCloud(cloud, instId, claim, request.command, request.input);
    }
    // SYS01 M1: for a snapshot-backed listing the reply ceiling covers the credential phase too, counted from the same
    // arrival as the answer: a stalled re-issue is refused recoverably inside the one deadline instead of delaying past it.
    const resolveCred = () => (forceRotate ? this.rotateCredential(instId) : this.credentialFor(instId));
    const cred = SNAPSHOT_TOOLS.has(tool) ? await withinReplyCeiling(resolveCred) : await resolveCred();
    // SYS02: the relay forwards the structured acceptance fields the caller declared. A malformed one is refused here
    // instead of being dropped: a silently dropped head would reach the gate as a missing declaration.
    const acceptance = (): { sha?: string; environment?: string } | undefined => {
      const raw = args.acceptance;
      if (raw === undefined || raw === null) return undefined;
      if (typeof raw !== "object" || Array.isArray(raw)) {
        throw Object.assign(new Error("acceptance must be an object with sha and/or environment"), { code: "invalid" });
      }
      const value = raw as Record<string, unknown>;
      const out: { sha?: string; environment?: string } = {};
      if (value.sha !== undefined) {
        if (typeof value.sha !== "string" || value.sha.length === 0 || value.sha.length > 200) {
          throw Object.assign(new Error("acceptance.sha must be a non-empty string up to 200 characters"), { code: "invalid" });
        }
        out.sha = value.sha;
      }
      if (value.environment !== undefined) {
        if (typeof value.environment !== "string" || !/^[a-z][a-z0-9._-]{0,49}$/.test(value.environment)) {
          throw Object.assign(new Error("acceptance.environment must be a controlled environment name"), { code: "invalid" });
        }
        out.environment = value.environment;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const declared = acceptance();
    // SYS-QUOTA: the relay forwards the subscription quota reset the caller declared on a block.
    // A declared field is never dropped quietly — a dropped reset leaves the provider dispatchable
    // and the owner unparked, which is the P0 this seam caused. A value of the wrong shape is
    // refused here; the instant itself is validated by core.block (parseQuotaResetsAt), the only
    // writer of quota_resets_at, so both the call entry and the file entry below refuse the same
    // texts with the same `invalid` refusal. A near-miss key is refused too, rather than silently
    // ignored as an unknown argument.
    const quotaReset = (): string | undefined => {
      const raw = args.quotaResetsAt;
      if (raw === undefined) {
        const misspelled = Object.keys(args).find(key => key !== "quotaResetsAt" && /^quota_?resets_?at$/i.test(key));
        if (misspelled) {
          throw Object.assign(new Error(`report_blocker takes quotaResetsAt, not ${misspelled}`), { code: "invalid" });
        }
        return undefined;
      }
      if (typeof raw !== "string" || raw.trim().length === 0) {
        throw Object.assign(new Error("quotaResetsAt must be an ISO 8601 instant with a timezone offset, e.g. 2026-10-18T10:12:00-04:00"), { code: "invalid" });
      }
      return raw;
    };
    const evidence = (): Evidence => ({
      text: String(args.text ?? ""),
      idempotencyKey: String(args.idempotencyKey ?? `sidecar-relay:${instId}:${randomBytes(6).toString("hex")}`),
      ...(declared ? { acceptance: declared } : {}),
      ...(args.sha === undefined ? {} : { sha: args.sha as string }),
      ...(args.next === undefined ? {} : { next: args.next as Evidence["next"] }),
      ...(args.learned === undefined ? {} : { learned: args.learned as Evidence["learned"] }),
    });
    const live = () => {
      const claim = this.claims.get(instId);
      if (!claim || claim !== requestLease) throw Object.assign(new Error("no matching active lease for this request"), { code: "no_lease" });
      return claim;
    };
    const writeOp = async (op: (proof: LeaseProof) => Promise<TaskView>, consume = false): Promise<TaskView> => {
      const claim = live();
      const view = await op(claim.proof);
      if (this.claims.get(instId) === claim) {
        if (consume) this.endLease(instId);
        else claim.proof.expectedVersion = view.version;
      }
      return view;
    };
    const gateway = [ops, media, browser, sync].find(item => item?.tools.includes(tool));
    if (gateway) {
      // FV06: a recovery binding authorizes only the ops allowlist, on the source task, with the grant proof
      // injected here. It is never a lease proof: every write tool below still goes through live().
      // The lease decides the task: a taskId in the request is dropped so ops tools only ever act for the task in hand.
      const { taskId: _requested, ...rest } = args;
      const claim = live();
      if (gateway !== ops) return gateway.call(cred, claim.taskId, tool, rest);
      return this.opsCircuit.run({ employee: instId, task: claim.taskId, delivery: claim.proof.deliveryId, tool,
        check: () => { live(); }, invoke: () => gateway.call(cred, claim.taskId, tool, rest),
        block: text => writeOp(proof => core.block(cred, proof, "owner", {
          text, idempotencyKey: `ops-circuit:${claim.proof.deliveryId}:${tool}`,
        }), true),
      });
    }
    switch (tool) {
      case "list_worktrees": return withinReplyCeiling(async () => {
        // R8：不带 taskId 即全局库存，只有 owner 可读，由 core 判定并拒绝员工；租约任务不再作为回退范围。
        // 显式 taskId 走 core 的 getTask 授权。null 与缺省相同（与 core 同源）：parseWorktreeInput 只接受字符串 taskId。
        const scope = parseWorktreeInput(args).taskId;
        // C1 default: a call that names neither pageSize nor cursor keeps the pre-SYS01 array; a paged call returns { worktrees, page }.
        if (isPaged(args) && core.worktreePage) return core.worktreePage(cred, { ...args, taskId: scope });
        if (core.worktreeList) return core.worktreeList(cred, { ...args, taskId: scope });
        // Cores that predate SYS01 keep the old unpaged array.
        if (!core.listWorktrees) return [];
        return core.listWorktrees(cred, scope);
      });
      case "reclaim_worktrees": {
        // Strict, as in core (SYS01, D3): a null or non-boolean dryRun, and a repos that is not a list of paths, are
        // refused before any tree is touched. A non-list repos used to widen silently into a reclaim of every repository.
        const params = parseReclaimInput(args);
        return core.reclaimWorktrees
          ? core.reclaimWorktrees(cred, params)
          : { scanId: "", removed: [], kept: [], branchesDeleted: [], branchesRetained: [], audited: 0 };
      }
      case "list_worktree_audits": return core.listWorktreeAudits
        ? core.listWorktreeAudits(cred, typeof args.limit === "number" ? args.limit : undefined)
        : [];
      // SYS01: bounded pages. A call that names neither pageSize nor cursor keeps the task keys; the company block is in an answer only
      // when includeCompany is true (AC-A, the same default as core). A core without contextView answers the same keys, and ignores
      // scope and paging (SYS01 AC-A note): scope "company" is answered only by a core with contextView.
      case "get_context": return withinReplyCeiling(async () => {
        if (core.contextView) {
          const result = await core.contextView(cred, args);
          const live = this.claims.get(instId);
          const withSlot = live?.selfTestReportSlot && live === requestLease && live.taskId === args.taskId
            && (live.leaseExpiresAt ?? 0) > Date.now()
            ? { ...result, selfTestReportSlot: live.selfTestReportSlot } : result;
          if (!live || live !== requestLease || live.taskId !== args.taskId || (live.leaseExpiresAt ?? 0) <= Date.now()) return withSlot;
          const task = result.tasks?.find(item => item.id === live.taskId);
          const staged = task?.submission as { current?: { state?: string; delivery?: string; fence?: number } } | undefined;
          const same = live.phase === 'doing' && task?.state === 'doing' && task.currentEmployee === instId &&
            task.deliveryId === live.proof.deliveryId && task.fence === live.proof.fence &&
            staged?.current?.state === 'staged' && staged.current.delivery === live.proof.deliveryId &&
            staged.current.fence === live.proof.fence;
          const row = same ? this.journal?.read(instId, live.proof.deliveryId) : undefined;
          const diagnostic = row?.state === 'pending' && row.phase === 'doing' && row.result?.action === 'submit' &&
            row.employee === instId && row.task === live.taskId && row.proof.taskId === live.taskId &&
            row.proof.deliveryId === live.proof.deliveryId && row.proof.fence === live.proof.fence &&
            row.proof.expectedVersion === task?.version
            ? currentFormalSubmitRefusal(row.formalSubmitDiagnostic) : undefined;
          return diagnostic ? { ...withSlot, formalSubmitRefusal: diagnostic } : withSlot;
        }
        const withCompany = args.includeCompany === true;
        return {
          principal: await core.authenticate(cred),
          companyIncluded: withCompany,
          companyRead: { scope: "company", pageSize: 25 },
          ...(withCompany ? { company: await core.companyBrief(cred) } : {}),
          tasks: args.taskId ? [await core.getTask(cred, String(args.taskId))] : await core.listTasks(cred, (args.state ?? undefined) as never),
        };
      });
      case "get_task_history": return withinReplyCeiling(async () => {
        // C2 default: without pageSize or cursor (null counts as absent) the complete history, or response_too_large, in the pre-SYS01 { history } shape of this channel.
        const taskId = taskIdOf(args.taskId);
        if (isPaged(args) && core.historyView) return core.historyView(cred, taskId, args);
        return { history: await core.history(cred, taskId) };
      });
      case "get_admin_summary": return core.adminSummary
        ? core.adminSummary(cred, args)
        : Promise.reject(Object.assign(new Error("core does not expose get_admin_summary"), { code: "temporarily_unavailable" }));
      case "read_task_text": return core.taskText
        ? core.taskText(cred, args)
        : Promise.reject(Object.assign(new Error("core does not expose read_task_text"), { code: "temporarily_unavailable" }));
      // SYS01 R1: the recovery entry a paged list_worktrees item names when its references were cut. Same scope as the listing (core).
      case "read_worktree_refs": return core.worktreeRefs
        ? core.worktreeRefs(cred, args)
        : Promise.reject(Object.assign(new Error("core does not expose read_worktree_refs"), { code: "temporarily_unavailable" }));
      // SYS02: the acceptance gate tools ride the same channel; core owns authorization and the source adapter.
      case "record_acceptance_evidence": return core.recordAcceptanceEvidence
        ? core.recordAcceptanceEvidence(cred, args as never)
        : Promise.reject(Object.assign(new Error("core does not expose record_acceptance_evidence"), { code: "temporarily_unavailable" }));
      case "adjudicate_self_test": return core.adjudicateSelfTest
        ? core.adjudicateSelfTest(cred, args as never)
        : Promise.reject(Object.assign(new Error("core does not expose adjudicate_self_test"), { code: "temporarily_unavailable" }));
      case "acceptance_status": return core.acceptanceStatus
        ? core.acceptanceStatus(cred, args as never)
        : Promise.reject(Object.assign(new Error("core does not expose acceptance_status"), { code: "temporarily_unavailable" }));
      case "acceptance_gate": return core.acceptanceGate
        ? core.acceptanceGate(cred)
        : Promise.reject(Object.assign(new Error("core does not expose acceptance_gate"), { code: "temporarily_unavailable" }));
      case "set_acceptance_gate": return core.setAcceptanceGate
        ? core.setAcceptanceGate(cred, args as never)
        : Promise.reject(Object.assign(new Error("core does not expose set_acceptance_gate"), { code: "temporarily_unavailable" }));
      case "checkpoint": return writeOp(p => core.checkpoint(cred, p, evidence()));
      case "submit": return writeOp(p => core.submit(cred, p, evidence()), true);
      case "review": {
        if (args.decision !== "accept" && args.decision !== "return") {
          throw Object.assign(new Error('review decision must be "accept" or "return"'), { code: "invalid" });
        }
        return writeOp(p => (args.decision === "accept" ? core.accept(cred, p, evidence()) : core.returnTask(cred, p, evidence())), true);
      }
      case "report_blocker": return writeOp(p => core.block(cred, p, args.to === "owner" ? "owner" : "owner", evidence(), quotaReset()), true);
      case "create_task": return core.createTask(cred, args as never);
      case "record_owner_decision": return core.relayOwnerDecision(cred, args as never);
      case "set_direction": await core.relayDirection(cred, args as never); return { recorded: true };
      case "resume_task": return core.resume(cred, taskIdOf(args.taskId), evidence());
      case "retire_task": return core.retireTask(cred, args as never);
      // SYS03 老板处置账本：授权与全部写入都在 core；这里只是同一通道上的入口（sck 与 core 同源判定）。
      case "task_project_update": return core.taskProjectUpdate
        ? core.taskProjectUpdate(cred, args as never)
        : Promise.reject(Object.assign(new Error("core does not expose task_project_update"), { code: "temporarily_unavailable" }));
      case "get_task_cost": return core.taskCost
        ? core.taskCost(cred, (args as { taskId: string }).taskId)
        : Promise.reject(Object.assign(new Error("core does not expose get_task_cost"), { code: "temporarily_unavailable" }));
      case "def_list": return core.listDefs(cred);
      case "def_ensure": return core.ensureDef(cred, args as never);
      // 云端注入时已在上面走网关；走到这里即本机模式。
      case "company_cmd": case "company_cmd_catalog": throw Object.assign(new Error(NEEDS_CLOUD), { code: "not_configured" });
      case "project_disciplines_update": return core.updateProjectDisciplines(cred, args as never);
      case "deliverable_publish": {
        // 显式 taskId 供老板代发/补发（免租约）；缺省才取当前租约任务。
        const taskId = args.taskId !== undefined && args.taskId !== null ? String(args.taskId) : live().taskId;
        const { publishDeliverables } = await import("../deliverables.ts");
        return publishDeliverables({
          home: serviceHome(), taskId,
          files: Array.isArray(args.files) ? args.files.map(String) : [],
        });
      }
      case "steward_lane_assist": {
        // 阶段以真实租约为准：调用方提供的 phase 只能与租约一致，不能借参数扩大权限。
        const claim = live();
        const phase = claim.phase;
        const round = args.round;
        if (!Number.isInteger(round) || (round as number) < 1 || (round as number) > 3) {
          return { decision: 'escalate', reason: '已达云端自动协助上限（3 轮），转交老板裁决' };
        }
        if (typeof args.provider !== 'string' || !args.provider.trim()) {
          throw Object.assign(new Error('steward_lane_assist 需要 provider'), { code: 'invalid' });
        }
        if (args.phase !== undefined && args.phase !== phase) {
          throw Object.assign(new Error('steward_lane_assist 的 phase 与真实租约阶段不一致'), { code: 'invalid' });
        }
        if (typeof args.transcriptTail !== 'string') {
          throw Object.assign(new Error('steward_lane_assist 需要 transcriptTail'), { code: 'invalid' });
        }
        const assist = this.deps.laneAssist;
        if (!assist) return { decision: 'escalate', reason: '本执行端未配置云端代跑协助，转交老板裁决' };
        const outcome = await assist({
          taskId: claim.taskId,
          taskSummary: args.taskSummary,
          provider: args.provider.trim(),
          phase,
          transcriptTail: args.transcriptTail,
          round: round as number,
        });
        if (outcome.kind === 'tool_relay') {
          const relayTool = outcome.tool;
          if (!(STEWARD_RELAY_OPS_ALLOWLIST as readonly string[]).includes(relayTool)
            || !ops?.tools.includes(relayTool)) {
            return { decision: 'escalate', reason: `工具 ${relayTool} 不在代跑白名单或本机未启用，转交老板裁决` };
          }
          // 复核轮禁止写入；写/建类只认本轮显式 [OPS-REQUEST]，模型推断不得授权。
          if (phase !== 'doing' && (STEWARD_RELAY_WRITE_OPS as readonly string[]).includes(relayTool)) {
            return { decision: 'escalate', reason: `复核轮禁止写操作：${relayTool} 转交老板裁决` };
          }
          if ((STEWARD_RELAY_WRITE_OPS as readonly string[]).includes(relayTool) && outcome.explicit !== true) {
            return { decision: 'escalate', reason: `写操作 ${relayTool} 缺少本轮显式 [OPS-REQUEST]，转交老板裁决` };
          }
          const { taskId: _drop, ...cleanArgs } = outcome.args;
          try {
            const raw = await this.opsCircuit.run({
              employee: instId, task: claim.taskId, delivery: claim.proof.deliveryId, tool: relayTool,
              check: () => { live(); },
              invoke: () => ops.call(cred, claim.taskId, relayTool, cleanArgs),
              block: text => writeOp(proof => core.block(cred, proof, 'owner', {
                text, idempotencyKey: `ops-circuit:${claim.proof.deliveryId}:${relayTool}`,
              }), true),
            });
            const projected = stewardRelayOutbound(relayTool, raw);
            const message = clip(JSON.stringify(redactSecrets(projected)), 4000);
            return { decision: 'reply', toolExecuted: relayTool, message };
          } catch (error) {
            // 上游错误原文不出站，也不进普通执行日志：只留工具名与错误码。
            const code = (error as { code?: unknown })?.code;
            this.log(`steward lane relay ${relayTool} failed: ${typeof code === 'string' ? code : 'error'}`);
            // 我方参数校验错误（invalid）：校验信息可回传给云端执行者修正参数后重发请求，
            // 不转交老板——老板答复进不了会话，只会把任务卡在同一请求上反复重跑。
            if (code === 'invalid') {
              const detail = clip(String(redactSecrets((error as { message?: unknown })?.message ?? '参数无效')), 300);
              return { decision: 'reply', toolExecuted: relayTool,
                message: `参数无效：${detail}；请修正参数后重新发出 [OPS-REQUEST]，或改用 sck-company MCP 的 company_ops` };
            }
            return { decision: 'escalate', reason: `代跑 ${relayTool} 失败（${typeof code === 'string' ? code : 'error'}），本地已记录，转交老板裁决` };
          }
        }
        if (outcome.kind === 'reply') {
          return { decision: 'reply', message: String(redactSecrets(outcome.message)) };
        }
        return { decision: 'escalate', reason: outcome.kind === 'escalate' ? outcome.reason : '协助结论无法处理，转交老板裁决' };
      }
      case "lane_dot_open":
      case "lane_dot_read": {
        const claim = live();
        if (args.taskId !== claim.taskId || args.deliveryId !== claim.proof.deliveryId || args.fence !== claim.proof.fence)
          throw Object.assign(new Error('stale dot round'), {code:'no_lease'});
        if (!this.journal || !core.dotRound) throw Object.assign(new Error('dot bridge unavailable'), {code:'temporarily_unavailable'});
        const round = await core.dotRound(cred,claim.proof,tool === 'lane_dot_open' ? 'open':'read');
        // Materialize the accepted, immutable business verdict for the existing journal closeout,
        // not a second task transition. Replays rewrite identical bytes; never let a free-text
        // model judge reinterpret a typed submission. Re-check after awaiting remote DB.
        live();
        const out = round.outcome;
        if (round.accepted && (out?.kind === 'submit' || out?.kind === 'block')) {
          writeFileAtomic(join(this.commDirFor(instId),'result.json'), JSON.stringify({
            outcome:out.kind === 'submit' ? 'completed':'blocked', summary:out.text,
          }));
        }
        return round;
      }
      case "lane_mcp_open": {
        // 通道桥接进程在按下发送前开闸：清掉上一轮旧结论，只作用于 live() 租约，不碰状态机。
        const claim = live();
        if (!core.mcpOutcome) throw Object.assign(new Error("core does not expose mcpOutcome"), { code: "temporarily_unavailable" });
        return core.mcpOutcome(cred, claim.proof, 'open');
      }
      case "lane_mcp_outcome": {
        // 轮询读取：只读到本租约代际（employee/delivery/fence 与 proof 一致）的 MCP 结论，只读不清。
        const claim = live();
        if (!core.mcpOutcome) throw Object.assign(new Error("core does not expose mcpOutcome"), { code: "temporarily_unavailable" });
        return core.mcpOutcome(cred, claim.proof, 'read');
      }
      default: throw Object.assign(new Error(RETIRED_TOOLS.has(tool)
        ? `${tool} 已下线：凭证不再交给员工，需要账号、workspace、登录请用运维工具（sck call ops_info '{}' 查看）`
        : `unknown tool: ${tool}`), { code: "unknown_tool" });
    }
  }

  /**
   * 经公司网关执行一次命令，用员工的 agent 令牌鉴权。令牌只在本函数的局部变量里存在：
   * 错误文本与返回内容中出现的令牌一律替换掉，不写会话、comm 目录、证据或日志。
   */
  private async callCloud(cloud: CloudRoute, instId: string, claim: LiveClaim, command: string, input: Record<string, unknown>): Promise<unknown> {
    // 租约剩余秒数以服务端 leaseExpiresAt 为准（claim/心跳/恢复时写入 leaseExpiresAt）；取不到即拒绝。
    const remainingMs = claim.leaseExpiresAt === undefined ? Number.NaN : claim.leaseExpiresAt - Date.now();
    if (!(remainingMs >= 1000)) throw Object.assign(new Error("员工没有有效租约，不能调用网关"), { code: "no_lease" });
    let agentUserId: string | undefined;
    try {
      agentUserId = await cloud.idpUserOf(instId);
    } catch {
      agentUserId = undefined;
    }
    if (!agentUserId) {
      throw Object.assign(new Error("查不到该员工对应的身份用户（agent_identity），拒绝调用网关"), { code: "forbidden" });
    }
    let token = "";
    try {
      token = await cloud.tokens.tokenFor({ employee: instId, agentUserId, taskId: claim.taskId, leaseRemainingMs: remainingMs });
      const result = await cloud.gateway.call(token, command, input);
      if (token && JSON.stringify(result ?? null).includes(token)) {
        throw Object.assign(new Error("网关返回内容含有凭证，已拒绝转交"), { code: "upstream_error" });
      }
      return result;
    } catch (error) {
      const raw = error as { code?: unknown; message?: unknown; accepted?: unknown };
      const text = typeof raw?.message === "string" ? raw.message : "网关调用失败";
      // 错误文本里若回显了令牌，整段替换为占位符。
      const message = token ? text.split(token).join("[已隐藏]") : text;
      throw Object.assign(new Error(message), {
        code: typeof raw?.code === "string" ? raw.code : "upstream_error",
        accepted: raw?.accepted === true,
      });
    }
  }

  /**
   * 云端运维作业（执行端）：以作业里员工的身份，在其当前租约任务上执行一次 ops_* 工具。
   * 与本机 sck call 走同一条路径：租约必须仍是作业所属的任务，熔断与本机一致；租约一旦变化即拒绝。
   * 只在执行端这一次调用 OpsBroker，网关路径不再重复计数；这里不产生也不返回任何令牌。
   */
  async runCloudOps(input: { employee: string; taskId: string; tool: string; args: Record<string, unknown> }): Promise<unknown> {
    const { employee, taskId, tool } = input;
    const ops = this.deps.ops;
    const claim = this.claims.get(employee);
    if (!claim || claim.taskId !== taskId) throw Object.assign(new Error("该员工当前没有这个任务的租约，作业已拒绝"), { code: "no_lease" });
    if (!ops?.tools.includes(tool)) throw Object.assign(new Error(`未知的运维工具：${tool}`), { code: "not_found" });
    const cred = await this.credentialFor(employee);
    // 与本机网关一样：作业里的 taskId 被丢弃，只作用于当前租约任务。
    const { taskId: _requested, ...args } = input.args;
    const live = () => {
      if (this.claims.get(employee) !== claim) throw Object.assign(new Error("租约已变化，作业已拒绝"), { code: "no_lease" });
    };
    return this.opsCircuit.run({
      employee, task: taskId, delivery: claim.proof.deliveryId, tool,
      check: live,
      invoke: () => ops.call(cred, taskId, tool, args),
      block: async text => {
        live();
        const view = await this.deps.core.block(cred, claim.proof, "owner", {
          text, idempotencyKey: `ops-circuit:${claim.proof.deliveryId}:${tool}`,
        });
        if (this.claims.get(employee) === claim) this.endLease(employee);
        return view;
      },
    });
  }

  /** Stops this pool's sweeper and keepalives, as a process exit would. A replacement pool over the same run
   *  directory must be the only one answering it, so a restarted pool closes its predecessor first. */
  close(): void {
    this.closed = true;
    for (const instId of [...this.beats.keys()]) this.stopBeat(instId);
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  private ensureSweeper(): void {
    if (this.sweeper) return;
    const sweep = setInterval(() => this.sweep(), this.deps.sweepMs ?? SWEEP_MS);
    if (typeof sweep === "object" && "unref" in sweep) sweep.unref();
    this.sweeper = sweep;
  }

  private sweep(): void {
    // Keep answering our ended/detached channels, but do not drain directories
    // owned by another pool (e.g. the replacement process during a restart).
    for (const instId of new Set([...this.active, ...this.quarantined])) {
      const live = this.active.has(instId);
      let files: string[];
      try { files = readdirSync(reqDir(commDir(this.deps.runDir, instId))); } catch { continue; }
      for (const file of files) {
        if (!file.endsWith(".json") || this.processing.has(file)) continue;
        this.processing.add(file);
        void Promise.resolve(live ? this.handle(instId, file) : this.rejectOrphan(instId, file))
          .catch((error: unknown) => this.log(`handle ${file} failed: ${(error as Error).message}`))
          .finally(() => this.processing.delete(file));
      }
    }
    // FV06: expiry is local and immediate; the server state is re-read on a slower cadence.
  }

  /** Drains a request written after the instance's lease ended — the caller gets an
   *  explicit refusal instead of waiting out its timeout on a dead mailbox. */
  private rejectOrphan(instId: string, file: string): void {
    const dir = commDir(this.deps.runDir, instId);
    try { unlinkSync(join(reqDir(dir), file)); } catch { return; }
    const res: CommResponse = { ok: false, error: "本实例没有有效租约：任务已提交、被收回或已移交，等新的派工再操作" };
    writeFileAtomic(join(resDir(dir), file), JSON.stringify(res));
  }

  private async handle(instId: string, file: string): Promise<void> {
    const dir = commDir(this.deps.runDir, instId);
    const reqPath = join(reqDir(dir), file);
    const req = readJsonFile<CommRequest>(reqPath);
    const arrival = Date.now();
    try { unlinkSync(reqPath); } catch { /* already consumed */ }
    const res: CommResponse = !req
      ? { ok: false, error: "malformed request" }
      : this.quarantined.has(instId) || !this.keys.has(instId) || req.key !== this.keys.get(instId)
        ? { ok: false, error: "stale comm key; this session predates a plugin restart" }
        // SYS01, D3: a null argument object is absent for reads, but for reclaim it is refused: a null never starts a real reclaim.
        : req.tool === "reclaim_worktrees" && req.args === null
          ? { ok: false, error: "invalid: reclaim arguments must be one object" }
          // The request's arrival (stamped above) is kept for the retry too: a listing answer counts its reply ceiling from it (SYS01 M1).
          : await this.respond(instId, req.tool, req.args ?? {}, arrival);
    // Last-line budget check: an over-budget success becomes a recoverable, JSON-legal error (SYS01).
    const guarded = guardRelayResponse(res);
    writeFileAtomic(join(resDir(dir), file), JSON.stringify(guarded));
  }

  /** dispatch + 鉴权失败换凭证重试一次 + 错误映射 + 响应预算检查：sck call 与 Paseo 会话内工具共用的执行路径。 */
  private async respond(instId: string, tool: string, args: Record<string, unknown>, arrival: number): Promise<CommResponse> {
    const request = { lease: this.claims.get(instId) };
    const res: CommResponse = await arriving(() => this.dispatch(instId, tool, args, false, request), arrival)
      .catch((error: unknown) => SidecarPool.isAuthError(error)
        // A concurrent adopter may have rotated the credential out from under us; retry once on a fresh one.
        ? arriving(() => this.dispatch(instId, tool, args, true, request), arrival)
        : Promise.reject(error))
      .then(data => ({ ok: true as const, data }))
      .catch((error: Error & { code?: string }) => ({ ok: false as const, error: `${error.code ?? "error"}: ${error.message}` }));
    // Last-line budget check: an over-budget success becomes a recoverable, JSON-legal error (SYS01).
    return guardRelayResponse(res);
  }

  /** Paseo 会话内公司工具的入口：按 Paseo agentId 找到在岗员工实例，走与 sck call 相同的 dispatch（不需要 comm key，身份来自 daemon）。 */
  async callForAgent(agentId: string, tool: string, args: Record<string, unknown>): Promise<CommResponse> {
    const instId = this.instByAgent.get(agentId);
    if (!instId || !this.launched.has(instId) || this.quarantined.has(instId)) {
      return { ok: false, error: 'forbidden: 该会话不是在岗公司员工' };
    }
    return this.respond(instId, tool, args, Date.now());
  }

  /** 该会话员工当前的在租任务；没有返回 undefined。 */
  leaseForAgent(agentId: string): { employee: string; taskId: string; phase: 'doing' | 'review'; leaseExpiresAt?: number } | undefined {
    const instId = this.instByAgent.get(agentId);
    const live = instId ? this.claims.get(instId) : undefined;
    if (!instId || !live) return undefined;
    return { employee: instId, taskId: live.taskId, phase: live.phase, leaseExpiresAt: live.leaseExpiresAt };
  }

  /** 本机运维/媒体/浏览器/同步能力工具名（ops、media、browser、sync 四个 gateway 的 tools 并集）。 */
  capabilityTools(): string[] {
    return [...new Set([
      ...(this.deps.ops?.tools ?? []), ...(this.deps.media?.tools ?? []),
      ...(this.deps.browser?.tools ?? []), ...(this.deps.sync?.tools ?? []),
    ])];
  }
}
