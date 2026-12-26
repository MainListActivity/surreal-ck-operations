// 云端数据库会话失权的精确判据与受控恢复助手：SurrealDB 拒绝已到期/失效会话时返回的两类错误。
// 独立成零依赖叶子模块，供 database.ts、runner/health-alert.ts、runner/drain-projection.ts 与
// cloud/ops-jobs.ts 共用——各处判据必须逐字一致，放宽任何一处都会把普通授权错误误判为可重连。

export function dbSessionRejected(error: unknown): boolean {
  return error instanceof Error
    && /^(?:Method not allowed\.?|The session has expired(?:[.:].*)?)$/i.test(error.message.trim());
}

/**
 * 受控恢复钩子：由 CompanyDatabase 注入。收到一次失权错误后，它完成共享的单飞重连
 * （authenticate → use → 作用域核对），并返回一个栅栏：栅栏必须落在同一个已验证会话上，
 * 否则重发不得进行。返回 undefined 表示「不是会话失权」或「旧作用域仍然有效」——
 * 这两种情况下原始拒绝必须原样上抛。
 */
export type SessionRecovery = (error: unknown) => Promise<(() => void) | undefined>;

/** 把恢复过程的失败挂到原始失权错误上：抛出仍是原始的会话失权，cause 里保留恢复失败原因。 */
export function withCause(error: unknown, cause: unknown): unknown {
  if (error instanceof Error && cause !== undefined && (error as Error & { cause?: unknown }).cause === undefined) {
    try { (error as Error & { cause?: unknown }).cause = cause; } catch { /* 只读错误对象：保持原样 */ }
  }
  return error;
}

/**
 * 对一次失权错误发起受控恢复。返回栅栏；不可恢复时返回 undefined。
 * 恢复过程自身失败（重连不通、作用域核对不过）时抛出**原始**失权错误，
 * 并把恢复失败挂为 cause——「会话失权」这个事实不能被重连错误顶掉。
 */
export async function recoverSession(
  recover: SessionRecovery | undefined,
  error: unknown,
): Promise<(() => void) | undefined> {
  if (!recover) return undefined;
  let fence: (() => void) | undefined;
  try {
    fence = await recover(error);
  } catch (recoveryError) {
    throw withCause(error, recoveryError);
  }
  return fence;
}

/**
 * 受控恢复后重发一次操作。只允许重发**幂等**的读或状态写：
 * 固定 SELECT、条件状态写（`WHERE state='running' AND runner=$runner`）之类。
 * 调用方负责保证重发安全；真实运维副作用（opsCall/hostExec/runnerOnly）绝不走这里。
 */
export async function retryAfterSessionRecovery<T>(
  operation: () => Promise<T>,
  recover: SessionRecovery | undefined,
  error: unknown,
): Promise<T> {
  const fence = await recoverSession(recover, error);
  if (!fence) throw error;
  try {
    fence();
  } catch (fenceError) {
    // 栅栏换代竞态：会话在恢复后又换了，重发不得落在未验证的会话上。
    throw withCause(fenceError, error);
  }
  return await operation();
}

/**
 * 加入共享单飞恢复，但不重放调用方的操作。
 * 给带真实副作用的入口（stop / 派单 / 升级评估里的非幂等写）用：首次失权触发
 * authenticate→use→probe，调用方有界等待共享结果；恢复成功后返回 true，由下一轮
 * 计时器在已验证会话上重跑。非会话错误返回 false；恢复失败抛出原始失权（cause 挂重连原因）。
 */
export async function joinSessionRecovery(
  recover: SessionRecovery | undefined,
  error: unknown,
): Promise<boolean> {
  if (!dbSessionRejected(error)) return false;
  const fence = await recoverSession(recover, error);
  if (!fence) throw error;
  try {
    fence();
  } catch (fenceError) {
    throw withCause(fenceError, error);
  }
  return true;
}
