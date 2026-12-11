import type { DocsConfig } from './docs-service.ts';

// Conservative v1: only low-sensitivity decision and dispatch notes. False positives are reviewable
// before submission by the author, without putting a rejected payload in a database, trace or log.
const unsafe = [
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/i,
  /\b(?:Bearer\s+\S+|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|github_pat_[\w]+|gh[pousr]_[\w]+|sk-[\w-]{12,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)/i,
  /(?:password|passwd|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret|private[ _-]?key|密码|密钥|令牌)\s*["']?\s*[:=：]\s*["']?\S/i,
  /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:^|\D)1[3-9]\d{9}(?:\D|$)|(?:^|\D)\d{17}[\dxX](?:\D|$))/i,
  /客户(?:名称|名单|资料|地址|账户|账号|数据|联系人)|(?:身份证|银行卡号|银行账号|住址|手机号|客户编号)\s*[:：=]|(?:高敏|机密|confidential customer|customer (?:record|profile|account)\s*[:=])/i,
  /\b(?:ssh[- ](?:rsa|ed25519)|BEGIN OPENSSH|Authorization\s*:|data:[^\s,]*;base64,|(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+)\b/i,
  /<\/?[a-z][^>]*>|!\[[^\]]*\]\(|https?:\/\/[^\s)]+[?#][^\s)]+|[a-z\d+/_=-]{56,}/i,
];
export function containsRestrictedDocsText(value: string): boolean {
  return unsafe.some(pattern => pattern.test(value));
}

/** Local, synchronous rules behind the async scanner interface. No per-document approvals,
 * network, audit diagnostics, or fallback. The caller must refuse a throwing scanner. */
export const scanDocsDraft: NonNullable<DocsConfig['admit']> = async ({ledger,title,body}) => {
  if (ledger !== 'decision' && ledger !== 'dispatch') return 'deny';
  if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || !body.trim()) return 'deny';
  return [title,body].map(s=>s.normalize('NFKC')).some(containsRestrictedDocsText) ? 'deny' : 'allow';
};
