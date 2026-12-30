import { redactText } from './ops/redact.ts';

/** A display-only boundary for historical free text and account labels. Never persist the
 * rendered text or log it. Service-generated R2 GET links are injected AFTER this step. */
export function dualDisplayText(text: string): string {
  return redactText(text
    .replace(/https?:\/\/[^\s<>"'()\[\]]+/gi, url =>
      /\/api\/agent-login(?:[/?#]|$)|[?&](?:code|token|access_token|refresh_token|id_token|login_grant|ticket|x-amz-[\w-]+)=|^https?:\/\/[^/]*@/i.test(url)
        ? '[redacted]' : url)
    .replace(/(\b["']?login_?url["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[redacted]'));
}
