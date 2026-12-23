// A document operation never hands its input, output, exception or trace to audit.
import { CompanyError } from '../../src/core-errors.ts';
import type { AuditEntry, ActorKind } from '../../src/command-guard.ts';
import { DocsClientError } from './knowledge/docs-call.ts';

const known = new Set(['mcp.docs_search','mcp.docs_get','mcp.docs_put','docs.list_drafts','docs.publish','docs.retract']);
export function documentAuditName(command: string): string | undefined {
  if (known.has(command)) return command;
  return /^(?:mcp\.docs_|docs[._])/.test(command) ? 'docs.unknown' : undefined;
}
const messages = {
  forbidden: '文档操作未获授权', unauthorized: '文档身份无效', invalid: '文档请求无效',
  not_found: '未找到文档', conflict: '文档操作冲突', unavailable: '文档服务不可用',
} as const;
function fixedError(error: unknown): CompanyError {
  if (error instanceof DocsClientError) {
    return new DocsClientError(error.category === 'content_denied' ? 'content_denied' : 'invalid', error.field);
  }
  const code = error instanceof CompanyError && Object.hasOwn(messages, error.code)
    ? error.code as keyof typeof messages : 'unavailable';
  return new CompanyError(code, messages[code]);
}
export async function documentAudit<T>(
  command: string, actorKind: ActorKind, authenticatedSubject: string,
  sink: (row: AuditEntry) => Promise<void>, run: () => Promise<T>,
): Promise<T> {
  const name = documentAuditName(command);
  if (!name) throw new CompanyError('invalid', messages.invalid);
  const requestId = crypto.randomUUID();
  // The only identity carried through is the already authenticated subject, never a handler's actor.
  const record = async (phase: 'attempt' | 'finish', outcome: AuditEntry['outcome'], reason?: string) => {
    try { await sink({actorKind, actor: authenticatedSubject, command: phase === 'attempt' ? 'docs.intent' : name, args: {}, outcome, summary: name + ':' + requestId, ...(reason ? {reason} : {})}); }
    catch { throw new CompanyError('unavailable', '文档审计不可用'); }
  };
  // Persist the allowlisted intent before any business code. An unknown result can be
  // reconciled against the atomic mutation outbox; never retry the business call here.
  await record('attempt', 'ok');
  let result: T;
  try {
    if (name === 'docs.unknown') throw new CompanyError('invalid', messages.invalid);
    result = await run();
  } catch (error) {
    const safe = fixedError(error);
    await record('finish', safe.code === 'forbidden' || safe.code === 'unauthorized' ? 'denied' : 'error', safe.code);
    throw safe;
  }
  await record('finish', 'ok');
  return result;
}
