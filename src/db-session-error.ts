// 云端数据库会话失权的精确判据：SurrealDB 拒绝已到期/失效会话时返回的两类错误。
// 独立成零依赖叶子模块，供 database.ts、runner/health-alert.ts 与 cloud/ops-jobs.ts 共用，
// 三处判据必须逐字一致——放宽任何一处都会把普通授权错误误判为可重连。
export function dbSessionRejected(error: unknown): boolean {
  return error instanceof Error
    && /^(?:Method not allowed\.?|The session has expired(?:[.:].*)?)$/i.test(error.message.trim());
}
