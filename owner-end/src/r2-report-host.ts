// Node/VPS startup only. Never imported into browser or Worker graph.
import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { createR2ReportStore, type ReportStore } from '../../src/r2-report-store.ts';

const R2_FILE = '/opt/sck-owner/secrets/r2-reports.env';
const KEYS = new Set(['R2_REPORTS_ENDPOINT','R2_REPORTS_BUCKET','R2_REPORTS_ACCESS_KEY_ID','R2_REPORTS_SECRET_ACCESS_KEY','R2_REPORTS_MAX_BYTES']);
/** No shell sourcing/interpolation; unknown fields and unsafe file metadata fail closed. */
export function parseReportsEnv(text: string): Record<string,string> {
  const env: Record<string,string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m || !KEYS.has(m[1]!) || Object.hasOwn(env,m[1]!)) throw Error('R2 报告配置无效');
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1,-1);
    if (!v || /[\x00-\x20\x7f]/.test(v)) throw Error('R2 报告配置无效');
    env[m[1]!] = v;
  }
  return env;
}
export function readReportStore(path=R2_FILE): ReportStore | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.geteuid?.() || stat.size > 8192) return undefined;
    return createR2ReportStore(parseReportsEnv(readFileSync(fd,'utf8')));
  } catch { return undefined; } finally { if (fd!==undefined) closeSync(fd); }
}
