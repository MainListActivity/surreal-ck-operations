import { CompanyError } from './core-errors.ts';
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

export function dailySafeProse(v:unknown,field:string,limit:number):string {
  // Raw HTML stays inert Markdown text in the shared safe renderer. Reject credentials
  // BEFORE persistence even inside code fences, relative URLs, or an encoded query.
  if(typeof v!=='string'||!v.trim()||v.length>limit||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v))throw new CompanyError('invalid',field+' 无效');
  let check=v;
  for(let depth=0;depth<3;depth++){
    if(dualDisplayText(check)!==check||/(?:\/api\/agent-login\b|[?&](?:code|access_token|id_token|refresh_token|client_secret|token|ticket|x-amz-[\w-]+)=)/i.test(check))throw new CompanyError('invalid',field+' 无效');
    const decoded=check.replace(/%([a-f0-9]{2})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16))).replace(/&(?:amp|#38|#x26);/gi,'&');
    if(decoded===check)break;check=decoded;
  }
  return v;
}
