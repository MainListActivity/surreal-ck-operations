/**
 * v0.13.157 报告引用（reportUrl/reportSha）纯函数：成对校验、精确 github.com/blob/40 位 SHA、
 * 固定任务目录 reports/<project>/<YYYY-MM>/<taskId>/report.md、批准清单 fail-closed、旧交卷兼容。
 */
import { describe, expect, test } from 'bun:test';
import { RecordId, type Surreal } from 'surrealdb';
import {
  REPORT_REFERENCE_VERSION,
  approvedReportReposOf,
  boundReportReferenceOf,
  parseReportReference,
  reportEvidenceOf,
  reportMonthOf,
  reportReferenceAbsent,
  reportReferenceViewOf,
  resolveReportReference,
} from '../src/mcp-report-reference.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'ffffffffffffffffffffffffffffffffffffffff';
const CTX = {
  project: 'ops',
  taskId: 'task-1',
  allowedRepos: ['Acme/Private-Reports'],
};
const url = (sha: string, project = 'ops', month = '2026-12', task = 'task-1', repo = 'Acme/Private-Reports') =>
  `https://github.com/${repo}/blob/${sha}/reports/${project}/${month}/${task}/report.md`;

describe('mcp-report-reference 纯函数', () => {
  test('版本号固定，合法引用规范化并保留批准清单的仓大小写', () => {
    expect(REPORT_REFERENCE_VERSION).toBe(1);
    const parsed = parseReportReference({ reportUrl: url(SHA), reportSha: SHA }, CTX);
    expect(parsed.provided).toBe(true);
    if (!parsed.provided) return;
    expect(parsed.value.url).toBe(`https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md`);
    expect(parsed.value.sha).toBe(SHA);
    expect(parsed.value.repository).toBe('Acme/Private-Reports');
  });

  test('两个字段都没给/都给空串 = 旧式交卷，兼容且不要求仓配置', () => {
    expect(parseReportReference({}, CTX).provided).toBe(false);
    expect(parseReportReference({ reportUrl: '', reportSha: '' }, CTX).provided).toBe(false);
    expect(reportReferenceAbsent({})).toBe(true);
    expect(reportReferenceAbsent({ reportUrl: null, reportSha: null })).toBe(true);
    expect(reportReferenceAbsent({ reportUrl: 'x', reportSha: null })).toBe(false);
  });

  test('只给一个字段直接拒绝；SHA 非 40 位小写直接拒绝', () => {
    expect(() => parseReportReference({ reportUrl: url(SHA) }, CTX)).toThrow(/成对/);
    expect(() => parseReportReference({ reportSha: SHA }, CTX)).toThrow(/成对/);
    expect(() => parseReportReference({ reportUrl: url(SHA.toUpperCase()), reportSha: SHA.toUpperCase() }, CTX))
      .toThrow(/40 位/);
    expect(() => parseReportReference({ reportUrl: url(SHA.slice(0, 39)), reportSha: SHA.slice(0, 39) }, CTX))
      .toThrow(/40 位/);
  });

  test('协议/主机/userinfo/query/fragment/重定向形态一律拒绝', () => {
    for (const bad of [
      `http://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md`,
      `https://www.github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md`,
      `https://github.com.evil.test/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md`,
      `https://user:pw@github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md?x=1`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md#frag`,
      `https://github.com/Acme/Private-Reports/tree/${SHA}/reports/ops/2026-12/task-1/report.md`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/report.md/extra`,
    ]) {
      expect(() => parseReportReference({ reportUrl: bad, reportSha: SHA }, CTX)).toThrow();
    }
  });

  test('路径段穿越/编码混淆/非 ASCII/空白拒绝', () => {
    for (const bad of [
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/..%2f..%2ftask-1/report.md`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/../report.md`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/..%5Creport.md`,
      `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/tás​k/report.md`,
    ]) {
      expect(() => parseReportReference({ reportUrl: bad, reportSha: SHA }, CTX)).toThrow();
    }
    expect(() => parseReportReference({ reportUrl: ` ${url(SHA)} `, reportSha: SHA }, CTX)).toThrow(/空白/);
  });

  test('项目段/任务段/文件名不符即拒绝（他人项目任务、分支页都不接受）', () => {
    expect(() => parseReportReference({ reportUrl: url(SHA, 'other'), reportSha: SHA }, CTX)).toThrow(/项目段/);
    expect(() => parseReportReference({ reportUrl: url(SHA, 'ops', '2026-12', 'task-2'), reportSha: SHA }, CTX))
      .toThrow(/任务段/);
    expect(() => parseReportReference({
      reportUrl: `https://github.com/Acme/Private-Reports/blob/${SHA}/reports/ops/2026-12/task-1/other.md`,
      reportSha: SHA,
    }, CTX)).toThrow(/report\.md/);
    // 非法月份（13 月）不算合法月份
    expect(() => parseReportReference({ reportUrl: url(SHA, 'ops', '2026-13'), reportSha: SHA }, CTX)).toThrow(/月份/);
  });

  test('URL 内 SHA 与 reportSha 必须一致', () => {
    expect(() => parseReportReference({ reportUrl: url(OTHER_SHA), reportSha: SHA }, CTX)).toThrow(/不一致/);
  });

  test('外仓与未获批准仓拒绝；批准清单为空时 resolve 明确 not_configured', async () => {
    const db = fakeDb([]).db;
    await expect(resolveReportReference(db, { reportUrl: url(SHA), reportSha: SHA }, CTX))
      .rejects.toMatchObject({ code: 'not_configured' });
    await expect(resolveReportReference(db, {}, CTX)).resolves.toEqual({ provided: false });
    await expect(resolveReportReference(db, { reportUrl: '', reportSha: '' }, CTX))
      .resolves.toEqual({ provided: false });
    const foreign = await resolveReportReference(fakeDb([{ projects: { ops: ['someone/else'] } }]).db,
      { reportUrl: url(SHA, 'ops', '2026-12', 'task-1', 'someone/else'), reportSha: SHA },
      { project: 'ops', taskId: 'task-1' });
    expect(foreign.provided).toBe(true);

    const outside = fakeDb([{ projects: { ops: ['Acme/Private-Reports'] } }]).db;
    await expect(resolveReportReference(outside, { reportUrl: url(SHA, 'ops', '2026-12', 'task-1', 'evil/other'), reportSha: SHA },
      { project: 'ops', taskId: 'task-1' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('approvedReportReposOf 只取既有映射并按批准清单写法去重', async () => {
    const repos = await approvedReportReposOf(fakeDb([{
      projects: { ops: ['Acme/Private-Reports', 'acme/private-reports'], other: ['x/y'] },
    }]).db, 'ops');
    expect(repos).toEqual(['Acme/Private-Reports']);
    expect(await approvedReportReposOf(fakeDb([{ projects: {} }]).db, 'ops')).toEqual([]);
  });

  test('reportMonthOf 用 UTC，避免本地时区把引用推到相邻月', () => {
    expect(reportMonthOf(new Date(Date.UTC(2026, 0, 1, 0, 0, 0)))).toBe('2026-01');
    expect(reportMonthOf(new Date(Date.UTC(2026, 11, 31, 23, 59, 59)))).toBe('2026-12');
  });

  test('证据形状收紧：多余键/缺 sha/非 40 位一律丢弃', () => {
    expect(reportEvidenceOf({ url: url(SHA), sha: SHA })).toEqual({ url: url(SHA), sha: SHA });
    expect(reportEvidenceOf({ url: url(SHA), sha: SHA, token: 'x' })).toBeUndefined();
    expect(reportEvidenceOf({ url: url(SHA) })).toBeUndefined();
    expect(reportEvidenceOf({ sha: SHA })).toBeUndefined();
    expect(reportEvidenceOf('x')).toBeUndefined();
  });

  test('boundReportReferenceOf 只认本租约代际（员工×delivery×fence）', () => {
    const binding = { employee: 'e1', delivery: 'd1', fence: 2 };
    expect(boundReportReferenceOf({ employee: 'e1', delivery: 'd1', fence: 2, report: { url: url(SHA), sha: SHA } }, binding))
      .toEqual({ url: url(SHA), sha: SHA });
    expect(boundReportReferenceOf({ employee: 'e2', delivery: 'd1', fence: 2, report: { url: url(SHA), sha: SHA } }, binding))
      .toBeUndefined();
    expect(boundReportReferenceOf({ employee: 'e1', delivery: 'd0', fence: 2, report: { url: url(SHA), sha: SHA } }, binding))
      .toBeUndefined();
    expect(boundReportReferenceOf({ employee: 'e1', delivery: 'd1', fence: 0, report: { url: url(SHA), sha: SHA } }, binding))
      .toBeUndefined();
    expect(boundReportReferenceOf(undefined, binding)).toBeUndefined();
  });

  test('reportReferenceViewOf 投影前剥密钥字段并拒绝非报告 URL', () => {
    expect(reportReferenceViewOf({ url: url(SHA), sha: SHA, authorization: 'Bearer x' }))
      .toEqual({ url: url(SHA), sha: SHA });
    expect(reportReferenceViewOf({ url: url(SHA), sha: SHA })).toEqual({ url: url(SHA), sha: SHA });
    expect(reportReferenceViewOf({ url: `https://evil.test/x`, sha: SHA })).toBeNull();
    expect(reportReferenceViewOf({ url: url(SHA), sha: 'abc' })).toBeNull();
    expect(reportReferenceViewOf(null)).toBeNull();
  });
});

function fakeDb(rows: Record<string, unknown>[]) {
  const calls: Array<{ sql: string; vars: Record<string, unknown> }> = [];
  const db = {
    async query(sql: string, vars: Record<string, unknown> = {}) {
      calls.push({ sql, vars });
      return [rows];
    },
    async select() {
      return rows[0];
    },
  } as unknown as Surreal;
  return { db, calls };
}

describe('mcp-report-reference 记录归属', () => {
  test('不需要新表：复用既有 company_meta:github_repo_map', () => {
    const { db, calls } = fakeDb([{ projects: {} }]);
    void approvedReportReposOf(db, 'ops').then(() => {
      expect(calls[0]?.sql).toContain('$record');
      expect(String((calls[0]?.vars.record as RecordId | undefined)?.id)).toBe('github_repo_map');
    });
  });
});
