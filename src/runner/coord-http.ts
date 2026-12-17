/**
 * 协调身份的接口与宿主命令（#2357）。
 * - /api/coord/<command>：只认协调凭证（sckc_ 前缀，库里只存摘要）。老板令牌、员工凭证与老板端登录在这里都不被接受；
 *   协调身份也够不到 /api/owner/*（那里只认老板令牌）。
 * - coord.principal.issue|list|revoke：老板在宿主上签发、列出、撤销协调身份（owner-http 的宿主命令，老板令牌鉴权）。
 *   签发一次完成：令牌写入 private/coord/<sub>.token（0600），库里只存摘要，结果只返回路径。
 */
import { audit } from '../command-guard.ts';
import { authenticateCoord, coordPrincipalList, issueCoordPrincipal, parseCoordIssue, parseCoordSub, revokeCoordPrincipal } from '../coordinator.ts';
import { coordinatorApi } from '../coordinator-api.ts';
import { CompanyError } from '../core-errors.ts';
import { hostIO } from '../host-io.ts';
import type { Company } from './company.ts';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

/** 错误码到 HTTP 状态；未知码按 500。 */
const STATUS: Readonly<Record<string, number>> = { unauthorized: 401, forbidden: 403, not_found: 404, invalid: 400, conflict: 409, not_configured: 501 };

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const withoutCommand = (input: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'command'));

export interface CoordHttpOptions {
  company: () => Promise<Company>;
}

export function createCoordHttp(opts: CoordHttpOptions): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/coord/')) return json({ error: 'not found' }, 404);
    if (req.method !== 'POST') return json({ error: 'method not allowed', code: 'invalid' }, 405);
    const token = /^Bearer\s+(\S+)$/i.exec((req.headers.get('authorization') ?? '').trim())?.[1];
    if (!token) return json({ error: 'coordinator credential required', code: 'unauthorized' }, 401);
    let body: unknown;
    try { body = await req.json(); } catch { return json({ error: 'bad input', code: 'invalid' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad input', code: 'invalid' }, 400);
    const input = body as Record<string, unknown>;
    const suffix = url.pathname.slice('/api/coord/'.length);
    if (suffix !== '' && suffix !== input.command) return json({ error: 'command mismatch', code: 'invalid' }, 400);
    try {
      const c = await opts.company();
      const now = new Date();
      const auth = await authenticateCoord(c.db.db, token, now);
      if (!auth.ok) {
        // 撤销与过期的凭证能对应到主体：记一条 denied 审计；未知凭证不记，不让任意请求灌满审计表。
        if (auth.sub) {
          await audit(c.db.db, { actorKind: 'automation', actor: `coordinator:${auth.sub}`, command: textOf(input.command) ?? '', args: withoutCommand(input), outcome: 'denied', reason: auth.reason }).catch(() => undefined);
        }
        return json({ error: auth.reason, code: 'unauthorized' }, 401);
      }
      return json(await coordinatorApi(c.db.db, input, auth.principal, now, { reclaimWorktree: c.reclaimWorktree, selfTestReader: c.selfTestReader }));
    } catch (error) {
      const code = error instanceof CompanyError ? error.code : 'error';
      const message = error instanceof Error ? error.message : String(error);
      return json({ error: message.slice(0, 500), code }, STATUS[code] ?? 500);
    }
  };
}

/** 老板宿主命令 coord.principal.*；其他命令返回 handled:false，交给后续处理。令牌明文只写文件，不进入结果或审计。 */
export async function coordPrincipalHostCommand(home: string, c: Company, input: Record<string, unknown>, via: string): Promise<{ handled: true; value: unknown } | { handled: false }> {
  const command = textOf(input.command) ?? '';
  if (!command.startsWith('coord.principal.')) return { handled: false };
  const db = c.db.db;
  const who = `owner:${via || 'web'}`;
  const now = new Date();
  const { fs, path } = hostIO();
  const dir = path.join(home, 'private', 'coord');
  const fileOf = (sub: string): string => path.join(dir, `${sub}.token`);
  const args = withoutCommand(input);
  switch (command) {
    case 'coord.principal.issue': {
      const issue = parseCoordIssue(input);
      const { principal, token } = await issueCoordPrincipal(db, issue, { now, issuedBy: who });
      const file = fileOf(issue.sub);
      try {
        fs.mkdirp(dir, 0o700);
        try { fs.chmod(dir, 0o700); } catch { /* best effort */ }
        fs.createText(file, `${token}\n`, 0o600);
        try { fs.chmod(file, 0o600); } catch { /* best effort */ }
      } catch (error) {
        // 令牌文件写不出，就撤销刚登记的主体，不留下没有凭证文件的有效记录。
        await revokeCoordPrincipal(db, issue.sub, now).catch(() => undefined);
        throw error;
      }
      await audit(db, { actorKind: 'owner', actor: who, command, args, outcome: 'ok', result: { sub: principal.sub, expiresAt: principal.expires_at }, summary: `签发协调身份 ${principal.sub}` });
      return { handled: true, value: { ...principal, tokenFile: file } };
    }
    case 'coord.principal.revoke': {
      const sub = parseCoordSub(input.sub);
      const principal = await revokeCoordPrincipal(db, sub, now);
      try { fs.removeTree(fileOf(sub)); } catch { /* 记录已撤销，令牌已经不能用 */ }
      await audit(db, { actorKind: 'owner', actor: who, command, args, outcome: 'ok', result: { sub, enabled: principal.enabled }, summary: `撤销协调身份 ${sub}` });
      return { handled: true, value: principal };
    }
    case 'coord.principal.list': {
      const principals = await coordPrincipalList(db);
      await audit(db, { actorKind: 'owner', actor: who, command, args, outcome: 'ok', result: { count: principals.length }, summary: '查看协调身份登记' });
      return { handled: true, value: { principals } };
    }
    default:
      return { handled: false };
  }
}
