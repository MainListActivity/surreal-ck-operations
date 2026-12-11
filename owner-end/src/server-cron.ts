import { installPrivateLandscapeReader } from '../../src/landscape-private-node.ts';
import { execFile } from 'node:child_process';
import { DAILY_CRON, MINUTE_CRON, runScheduled } from './cron.ts';
import { sessionsOf } from './db.ts';
import { readConfig, type Env } from './env.ts';
import { readServerEnvironment } from './server-env.ts';
import type { ExecFn } from './landscape-observe.ts';
import { relayDocsAuditOf } from './knowledge/docs-runtime.ts';

/** 本机命令执行（公司服务全景核对用）：只读命令，非零退出码返回 code 而不是抛错。 */
const hostExec: ExecFn = (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = (error as { code?: unknown } | null)?.code;
    if (error && typeof code !== 'number') reject(error);
    else resolve({ code: typeof code === 'number' ? code : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

/** 仅供服务管理器单次调用，不开放定时任务 HTTP 入口。 */
export async function runServerCron(cron: string, env: Env, run: typeof runScheduled = runScheduled) {
  if (cron !== MINUTE_CRON && cron !== DAILY_CRON) throw Error('仅支持已配置的分钟和每日 cron');
  const config = readConfig(env);
  const sessions = sessionsOf(config);
  const result = await run(config, sessions, cron, { exec: hostExec, fetch });
  if (cron !== MINUTE_CRON) return result;
  const docsAudit = await relayDocsAuditOf(config, sessions);
  return docsAudit === 'disabled' ? result : { ...result, docsAudit };
}

if (import.meta.main) {
  installPrivateLandscapeReader();
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) throw Error('需要唯一的 cron 表达式参数');
    const result = await runServerCron(args[0]!, readServerEnvironment(process.env));
    console.log(JSON.stringify({ cron: args[0], result }));
    if (result.trialRetention?.failed || result.consolidated === 'failed') process.exitCode = 1;
  } catch {
    console.error('owner API cron 执行失败');
    process.exitCode = 1;
  }
  // 数据库 WebSocket 可能仍持有事件循环；单次任务结束即退出，避免占锁到 systemd 超时。
  process.exit();
}
