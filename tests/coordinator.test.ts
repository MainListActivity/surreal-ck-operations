import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Surreal } from 'surrealdb';
import { HARD_OWNER_ONLY, matchesCommand, OWNER_API_COMMANDS } from '../src/command-guard.ts';
import {
  authenticateCoord, COORD_COMMANDS, COORD_TOKEN_PREFIX, coordInScope, coordPrincipalList, coordTokenDigest, issueCoordPrincipal,
  judgeCoord, newCoordToken, parseCoordIssue, parseCoordSub, revokeCoordPrincipal, type CoordPrincipal,
} from '../src/coordinator.ts';
import { CompanyError } from '../src/core-errors.ts';

const now = new Date('2026-12-16T00:00:00.000Z');
const DAY_MS = 86_400_000;

/** 内存替身：只实现登记记录的读写（SELECT principals / UPSERT principals），足以验证签发、撤销与凭证判定。 */
function memoryDb(): { db: Surreal; saved: () => unknown } {
  let principals: unknown[] | undefined;
  const db = {
    query: async (sql: string, vars: Record<string, unknown> = {}) => {
      if (sql.startsWith('SELECT principals')) return [[principals === undefined ? {} : { principals }]];
      if (sql.startsWith('UPSERT')) { principals = vars.principals as unknown[]; return [[]]; }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { db: db as unknown as Surreal, saved: () => principals };
}

const rawIssue = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  sub: 'coord-01', label: '协调席', projects: ['surreal_ck'], capabilities: ['read'], ...extra,
});
const issueOf = (extra: Record<string, unknown> = {}) => parseCoordIssue(rawIssue(extra));

describe('协调身份：签发输入', () => {
  test('主体名必须是小写字母开头的 3 到 40 位名字', () => {
    expect(parseCoordSub('coord-01')).toBe('coord-01');
    for (const bad of ['Coord', 'ab', '1coord', 'coord_01', 'x'.repeat(41), '', 42, undefined]) {
      expect(() => parseCoordSub(bad), String(bad)).toThrow(CompanyError);
    }
  });

  test('范围与能力必须显式给出：没有范围或没有能力都拒绝，默认拒绝', () => {
    expect(() => parseCoordIssue({ sub: 'coord-01', capabilities: ['read'] })).toThrow(/scope/);
    expect(() => parseCoordIssue({ sub: 'coord-01', projects: ['surreal_ck'] })).toThrow(/capabilities/);
    expect(() => parseCoordIssue({ sub: 'coord-01', projects: ['surreal_ck'], capabilities: [] })).toThrow(/capabilities/);
  });

  test('岗位、能力与项目名只接受已知取值；重复项去重；有效期默认 30 天、上限 90 天', () => {
    expect(() => parseCoordIssue(rawIssue({ roles: ['not-a-role'] }))).toThrow(CompanyError);
    expect(() => parseCoordIssue(rawIssue({ capabilities: ['approve'] }))).toThrow(CompanyError);
    expect(() => parseCoordIssue(rawIssue({ projects: ['bad name'] }))).toThrow(CompanyError);
    expect(() => parseCoordIssue(rawIssue({ label: 'x'.repeat(81) }))).toThrow(CompanyError);
    expect(parseCoordIssue(rawIssue({ projects: ['surreal_ck', 'surreal_ck'] })).scope.projects).toEqual(['surreal_ck']);
    expect(parseCoordIssue(rawIssue({ roles: ['engineering'] })).scope.roles).toEqual(['engineering']);
    expect(parseCoordIssue(rawIssue()).ttlDays).toBe(30);
    expect(parseCoordIssue(rawIssue({ ttlDays: 90 })).ttlDays).toBe(90);
    expect(() => parseCoordIssue(rawIssue({ ttlDays: 91 }))).toThrow(CompanyError);
    expect(() => parseCoordIssue(rawIssue({ ttlDays: 0 }))).toThrow(CompanyError);
  });

  test('令牌：sckc_ 加 64 位十六进制；每次新值不同；库里的摘要是 SHA-256，且不含明文', async () => {
    const a = newCoordToken();
    const b = newCoordToken();
    expect(COORD_TOKEN_PREFIX).toBe('sckc_');
    expect(a).toMatch(/^sckc_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    const digest = await coordTokenDigest(a);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(createHash('sha256').update(a).digest('hex'));
    expect(digest).not.toContain(a);
  });
});

describe('协调身份：能力与白名单', () => {
  const principal = (capabilities: CoordPrincipal['capabilities']): CoordPrincipal => ({
    sub: 'coord-01', label: '', scope: { projects: ['surreal_ck'], tasks: [], roles: [] }, capabilities,
    issued_at: now.toISOString(), expires_at: now.toISOString(), issued_by: 'owner:test', enabled: true,
  });

  test('老板专属、员工与未知命令不在白名单内，即使持有全部能力', () => {
    const all = principal(['read', 'dispatch', 'return', 'unblock', 'takeover', 'adjudicate']);
    for (const command of ['decide', 'approve', 'reject', 'reply', 'progress', 'guard.set', 'mcp.principal.set', 'coord.principal.issue', 'task.create', 'task.void', 'submit', 'accept', 'adjudicate_self_test', 'nope']) {
      expect(judgeCoord(all, command).allow, command).toBe(false);
    }
  });

  test('读命令需要 read；写动作各需要与动作同名的能力；whoami 不需要能力', () => {
    expect(judgeCoord(principal([]), 'coord.whoami').allow).toBe(true);
    expect(judgeCoord(principal([]), 'coord.progress').allow).toBe(false);
    expect(judgeCoord(principal(['read']), 'coord.task').allow).toBe(true);
    expect(judgeCoord(principal(['read']), 'coord.dispatch').allow).toBe(false);
    expect(judgeCoord(principal(['dispatch']), 'coord.dispatch').allow).toBe(true);
    expect(judgeCoord(principal(['dispatch']), 'coord.takeover').allow).toBe(false);
    expect(judgeCoord(principal(['takeover']), 'coord.takeover').allow).toBe(true);
  });

  test('读与裁决分开：只读身份不裁决，裁决身份不因此获得读', () => {
    expect(judgeCoord(principal(['read']), 'coord.adjudicate').allow).toBe(false);
    expect(judgeCoord(principal(['read']), 'coord.adjudicate')).toMatchObject({ allow: false, reason: expect.stringContaining('adjudicate') });
    expect(judgeCoord(principal(['adjudicate']), 'coord.adjudicate').allow).toBe(true);
    expect(judgeCoord(principal(['adjudicate']), 'coord.progress').allow).toBe(false);
    expect(judgeCoord(principal(['adjudicate']), 'coord.task').allow).toBe(false);
  });

  test('白名单与老板命令互不相交：协调身份的命令名不落在老板接口或老板专属清单内', () => {
    for (const command of Object.keys(COORD_COMMANDS)) {
      expect(command.startsWith('coord.'), command).toBe(true);
      expect(OWNER_API_COMMANDS, command).not.toContain(command);
      expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, command)), command).toBe(false);
    }
  });
});

describe('协调身份：任务范围', () => {
  test('点名的任务、授权的项目、授权岗位内的执行或复核岗位在范围内；其余不在', () => {
    const scope = { projects: ['surreal_ck'], tasks: ['t-9'], roles: ['qa'] };
    expect(coordInScope(scope, { id: 't-9', project: 'other' })).toBe(true);
    expect(coordInScope(scope, { id: 't-1', project: 'surreal_ck' })).toBe(true);
    expect(coordInScope(scope, { id: 't-2', project: 'other', executorRole: 'engineering', reviewerRole: 'qa' })).toBe(true);
    expect(coordInScope(scope, { id: 't-3', project: 'other', executorRole: 'engineering', reviewerRole: 'owner' })).toBe(false);
    expect(coordInScope({ projects: [], tasks: [], roles: [] }, { id: 't-1', project: 'surreal_ck' })).toBe(false);
  });
});

describe('协调身份：签发、撤销与凭证判定', () => {
  test('签发一次完成：库里只存摘要，明文只出现在签发结果里；对外登记不含摘要', async () => {
    const { db, saved } = memoryDb();
    const { principal, token } = await issueCoordPrincipal(db, issueOf(), { now, issuedBy: 'owner:test' });
    expect(principal).not.toHaveProperty('digest');
    expect(JSON.stringify(saved())).not.toContain(token);
    expect(JSON.stringify(await coordPrincipalList(db))).not.toContain('digest');
    expect(await authenticateCoord(db, token, now)).toMatchObject({ ok: true, principal: { sub: 'coord-01', capabilities: ['read'] } });
  });

  test('同一主体名再次签发即冲突；撤销后仍冲突（记录保留供审计）', async () => {
    const { db } = memoryDb();
    await issueCoordPrincipal(db, issueOf(), { now, issuedBy: 'owner:test' });
    await expect(issueCoordPrincipal(db, issueOf(), { now, issuedBy: 'owner:test' })).rejects.toMatchObject({ code: 'conflict' });
    await revokeCoordPrincipal(db, 'coord-01', now);
    await expect(issueCoordPrincipal(db, issueOf(), { now, issuedBy: 'owner:test' })).rejects.toMatchObject({ code: 'conflict' });
  });

  test('撤销立即生效并能对应到主体供审计；再次撤销是空操作；未登记的主体撤销即 not_found', async () => {
    const { db } = memoryDb();
    const { token } = await issueCoordPrincipal(db, issueOf(), { now, issuedBy: 'owner:test' });
    expect(await revokeCoordPrincipal(db, 'coord-01', now)).toMatchObject({ enabled: false, revoked_at: now.toISOString() });
    expect(await authenticateCoord(db, token, now)).toEqual({ ok: false, reason: '协调凭证已撤销', sub: 'coord-01' });
    expect(await revokeCoordPrincipal(db, 'coord-01', new Date(now.getTime() + 1000))).toMatchObject({ revoked_at: now.toISOString() });
    await expect(revokeCoordPrincipal(db, 'nobody-here', now)).rejects.toMatchObject({ code: 'not_found' });
  });

  test('过期的凭证拒绝并带主体；未知、员工与老板形式的令牌一律「协调凭证无效」且不带主体', async () => {
    const { db } = memoryDb();
    const { token } = await issueCoordPrincipal(db, issueOf({ ttlDays: 1 }), { now, issuedBy: 'owner:test' });
    const later = new Date(now.getTime() + DAY_MS);
    expect(await authenticateCoord(db, token, new Date(later.getTime() - 1))).toMatchObject({ ok: true });
    expect(await authenticateCoord(db, token, later)).toEqual({ ok: false, reason: '协调凭证已过期', sub: 'coord-01' });
    for (const bad of [undefined, '', 'sck_employee_credential', `sckc_${'0'.repeat(64)}`, 'sck_owner_token']) {
      expect(await authenticateCoord(db, bad, now), String(bad)).toEqual({ ok: false, reason: '协调凭证无效' });
    }
  });

  test('并发的签发与撤销互不覆盖：撤销过的主体不会因另一笔签发而重新生效', async () => {
    const { db } = memoryDb();
    const { token } = await issueCoordPrincipal(db, issueOf({ sub: 'coord-01' }), { now, issuedBy: 'owner:test' });
    await Promise.all([
      revokeCoordPrincipal(db, 'coord-01', now),
      issueCoordPrincipal(db, issueOf({ sub: 'coord-02' }), { now, issuedBy: 'owner:test' }),
    ]);
    expect(await authenticateCoord(db, token, now)).toEqual({ ok: false, reason: '协调凭证已撤销', sub: 'coord-01' });
    expect((await coordPrincipalList(db)).map((item) => [item.sub, item.enabled])).toEqual([['coord-01', false], ['coord-02', true]]);
  });
});
