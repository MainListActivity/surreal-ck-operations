import { createHash } from 'node:crypto';
import type { DocsConfig, Ledger } from './docs-service.ts';

const digest = /^[0-9a-f]{64}$/;
const normalize = (s: string) => s.normalize('NFKC').replace(/\r\n?/g, '\n').trim();

/** Operator builds a local content manifest from reviewed low-sensitivity sources; never emit this in logs. */
export function reviewedDocumentDigest(ledger: Ledger, title: string, body: string): string {
  return createHash('sha256').update(JSON.stringify([ledger, normalize(title), normalize(body)]), 'utf8').digest('hex');
}

/** Independent source gate in addition to the service's credential/PII scan. No external transfers.
 * Missing, malformed, duplicate, or wildcard configuration closes all writes. Authority is not
 * derived from any caller-supplied "source" flag. A digest is never returned to callers or audit.
 */
export function createDocsAdmission(rawAllowlist: unknown): NonNullable<DocsConfig['admit']> {
  let permitted: ReadonlySet<string> = new Set();
  if (typeof rawAllowlist === 'string' && rawAllowlist.length <= 18000) {
    try {
      const values: unknown = JSON.parse(rawAllowlist);
      if (Array.isArray(values) && values.length > 0 && values.length <= 256 &&
          values.every(s => typeof s === 'string' && digest.test(s)) && new Set(values).size === values.length) {
        permitted = new Set(values);
      }
    } catch { /* leave closed */ }
  }
  return async ({ ledger, title, body }) => {
    if (ledger !== 'decision' && ledger !== 'dispatch') return 'deny';
    return permitted.has(reviewedDocumentDigest(ledger, title, body)) ? 'allow' : 'deny';
  };
}
