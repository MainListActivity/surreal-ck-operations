// 执行端 drain 投影：把本节点的排空状态幂等持久化到既有 company_meta 行。
// 拆成独立模块是为了能在隔离测试里真实调用这条链路——会话失权时经受控恢复重发，
// 而恢复只能重发**幂等**的读与写：固定 SELECT 与同一主键整行覆盖的 UPSERT。
import type { Surreal } from 'surrealdb';
import { retryAfterSessionRecovery, type SessionRecovery } from '../db-session-error.ts';

/** 投影内容：与 company_meta 的 runner_drain 行一一对应。 */
export interface DrainProjectionState {
  drain: boolean;
  reason: string;
  blockedSessions: string[];
  blockedTasks: string[];
  version: string;
  sha: string;
}

export interface DrainProjectionDeps {
  /** 查询面（CompanyDatabase.db 转发到当前会话）。 */
  db: Surreal;
  nodeId: string;
  runner: string;
  /** 写路径受控恢复（CompanyDatabase.writeScopeRecovery）；未注入时不做恢复。 */
  scopeRecovery?: SessionRecovery;
  /** 读路径受控恢复（CompanyDatabase.runnerScopeRecovery）；未注入时不做恢复。 */
  readRecovery?: SessionRecovery;
}

/** 同一主键整行覆盖的 UPSERT：重复写只是同一行内容被覆盖，不产生第二行。 */
export const DRAIN_PROJECTION_SQL =
  'UPSERT type::record("company_meta", $id) CONTENT { kind: "runner_drain", node: $node, runner: $runner, drain: $drain, reason: $reason, blocked_sessions: $sessions, blocked_tasks: $tasks, version: $version, sha: $sha, at: time::now() };';

/** drain 记录的记录 id：一个节点一行。 */
export function drainProjectionId(nodeId: string): string {
  return `drain:${nodeId}`;
}

/** 投影指纹：内容没变就不必重写（at 时间戳不变）。 */
export function drainProjectionFingerprint(state: DrainProjectionState): string {
  return JSON.stringify({
    drain: state.drain, reason: state.reason,
    blockedSessions: state.blockedSessions, blockedTasks: state.blockedTasks,
    version: state.version, sha: state.sha,
  });
}

/**
 * 幂等地写入 drain 投影。会话失权时经受控恢复在同一验证会话上重发一次；
 * UPSERT 本身是同主键整行覆盖，重发不会产生第二行，也不会写坏内容。
 * 不可恢复的失权、非会话错误都按原样抛出（恢复失败的原因挂在 cause 上）。
 */
export async function writeDrainProjection(deps: DrainProjectionDeps, state: DrainProjectionState): Promise<void> {
  const upsert = () => deps.db.query(DRAIN_PROJECTION_SQL, {
    id: drainProjectionId(deps.nodeId), node: deps.nodeId, runner: deps.runner,
    drain: state.drain, reason: state.reason,
    sessions: state.blockedSessions, tasks: state.blockedTasks,
    version: state.version, sha: state.sha,
  });
  await upsert().catch(error => retryAfterSessionRecovery(upsert, deps.scopeRecovery, error));
}

/**
 * 受控读一次固定查询：失权时经受控恢复在同一验证会话上重读一次。
 * 只用于固定读（同一段 SQL、同一组参数）；会话失权之外的错误原样抛出。
 */
export async function readDrainProjection<T>(
  read: () => Promise<T>,
  deps: Pick<DrainProjectionDeps, 'readRecovery'>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    return await retryAfterSessionRecovery(read, deps.readRecovery, error);
  }
}
