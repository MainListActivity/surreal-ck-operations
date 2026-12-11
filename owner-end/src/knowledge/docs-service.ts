import { createHash, randomUUID } from 'node:crypto';
import { queryWindows } from './query-windows.ts';

export type Ledger = 'decision' | 'dispatch';
export type Failure = 'unavailable' | 'forbidden' | 'invalid' | 'content_denied' | 'not_found' | 'conflict';
export class DocsError extends Error {
  readonly code: Failure;
  constructor(code: Failure) { super(code); this.name = 'DocsError'; this.code = code; }
}
const fail = (code: Failure): never => { throw new DocsError(code); };
export interface MachinePrincipal { subject: string; registered: boolean; allowed: boolean }
export interface ReviewPrincipal { subject: string; isOwner: boolean }
export interface Draft {
  draftId: string; docId: string; baseVersion: number; ledger: Ledger; title: string; body: string;
  createdBy: string; status: 'draft' | 'published' | 'obsolete';
}
export interface Version { docId: string; version: number; draftId: string; title: string; body: string; ledger: Ledger }
export interface Hit { docId: string; version: number; title: string; ledger: Ledger }
export interface DraftMeta { draftId: string; docId: string; baseVersion: number; title: string; ledger: Ledger }
export type AuditOp = 'put' | 'publish' | 'retract';
export interface AuditEvent { op: AuditOp; actor: string; docId: string; version: number; draftId?: string }
export interface DocsTransaction {
  // The adapter guarantees serializable reads/conditional writes, unique (actor,requestKey), atomic outbox.
  // Retraction increments headVersion and clears the publication pointer; never reset headVersion to zero.
  head(docId: string): Promise<{ version: number; publishedDraft: string | null } | null>;
  receipt(actor: string, requestKey: string): Promise<{ digest: string; draftId: string; docId: string } | null>;
  draft(id: string): Promise<Draft | null>;
  createDraft(d: Draft): Promise<void>;
  recordReceipt(actor: string, requestKey: string, digest: string, draftId: string, docId: string): Promise<void>;
  publish(draftId: string, docId: string, expectedVersion: number): Promise<boolean>;
  retract(docId: string, expectedVersion: number): Promise<boolean>;
  appendOutbox(row: AuditEvent): Promise<void>;
}
export interface DocsRepository {
  // Never use a general-purpose SQL / workspace connection. See D66 gated adapter handoff.
  transaction<T>(fn: (tx: DocsTransaction) => Promise<T>): Promise<T>;
  // Filter by current published pointer before BM25 ranking. Never search old/retracted/draft bodies.
  searchPublished(terms: readonly string[], limit: number): Promise<Hit[]>;
  getPublished(docId: string): Promise<Version | null>;
  listDrafts(limit: number): Promise<DraftMeta[]>;
  getDraft(draftId: string): Promise<Draft | null>;
}
export interface DocsConfig {
  // Absent flag, absent scanner or exception must deny; caller cannot send these in tool input.
  enabled?: () => boolean;
  // Mandatory server-side admission by vetted low-sensitivity source/policy; no outbound provider.
  // Never log payload, never persist a quarantine copy. Recognizers alone cannot certify unmarked customer data.
  admit?: (input: Readonly<{actor: string; ledger: Ledger; title: string; body: string}>) => Promise<'allow' | 'deny'>;
}
type Data = Record<string, unknown>;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fields = (x: unknown, allowed: string[]): Data => {
  if (x === null || typeof x !== 'object' || Array.isArray(x)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(x))
      || Object.keys(x).some(k => !allowed.includes(k))) return fail('invalid');
  return x as Data;
};
const uuid = (x: unknown): string => typeof x === 'string' && ID.test(x) ? x : fail('invalid');
const version = (x: unknown): number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x < Number.MAX_SAFE_INTEGER ? x : fail('invalid');
const limitOf = (x: unknown, max: number) => x === undefined ? max : typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= max ? x : fail('invalid');
const textOf = (x: unknown, bytes: number): string => {
  if (typeof x !== 'string' || Buffer.byteLength(x) > bytes || x.trim().length === 0 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(x)) return fail('invalid');
  return x.normalize('NFKC').replace(/\r\n?/g, '\n').trim();
};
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
function checkText(...parts: string[]) { if (parts.some(v => unsafe.some(pattern => pattern.test(v)))) fail('content_denied'); }
const sha = (x: string) => createHash('sha256').update(x,'utf8').digest('hex');
const hit = (x:Hit):Hit => ({docId:x.docId,version:x.version,title:x.title,ledger:x.ledger});
const draftMeta = (x:DraftMeta):DraftMeta => ({draftId:x.draftId,docId:x.docId,baseVersion:x.baseVersion,title:x.title,ledger:x.ledger});
export class InternalDocs {
  private readonly repo: DocsRepository;
  private readonly config: DocsConfig;
  constructor(repo: DocsRepository, config: DocsConfig = {}) { this.repo = repo; this.config = config; }
  private async safe<T>(op: () => Promise<T>): Promise<T> {
    try { return await op(); } catch (e) { if (e instanceof DocsError) throw e; return fail('unavailable'); }
  }
  search(p: MachinePrincipal, raw: unknown) { return this.safe(() => this.searchImpl(p,raw)); }
  get(p: MachinePrincipal, raw: unknown) { return this.safe(() => this.getImpl(p,raw)); }
  put(p: MachinePrincipal, raw: unknown) { return this.safe(() => this.putImpl(p,raw)); }
  listDrafts(p: ReviewPrincipal, raw: unknown) { return this.safe(() => this.listDraftsImpl(p,raw)); }
  publish(p: ReviewPrincipal, raw: unknown) { return this.safe(() => this.publishImpl(p,raw)); }
  retract(p: ReviewPrincipal, raw: unknown) { return this.safe(() => this.retractImpl(p,raw)); }
  private gate() { if (this.config.enabled?.() !== true) fail('forbidden'); }
  private machine(p: MachinePrincipal) { this.gate(); if (p?.registered !== true || p.allowed !== true || !p.subject) fail('forbidden'); }
  private owner(p: ReviewPrincipal) { this.gate(); if (p?.isOwner !== true || !p.subject) fail('forbidden'); }
  private async searchImpl(p: MachinePrincipal, raw: unknown) {
    this.machine(p); const a=fields(raw,['query','limit']); const q=textOf(a.query,512);
    const n = limitOf(a.limit, 5);
    checkText(q);
    let terms: string[];
    try { terms = queryWindows(q); } catch { return fail('invalid'); }
    return { hits: (await this.repo.searchPublished(terms, n)).slice(0, n).map(hit) };
  }
  private async getImpl(p: MachinePrincipal, raw: unknown) {
    this.machine(p); const a=fields(raw,['docId']); const row=await this.repo.getPublished(uuid(a.docId));
    if (!row) return fail('not_found'); return {...hit(row),body:row.body};
  }
  private async putImpl(p: MachinePrincipal, raw: unknown) {
    this.machine(p); const a=fields(raw,['docId','baseVersion','ledger','title','body','requestKey']);
    const id=a.docId===undefined ? null : uuid(a.docId); const base=version(a.baseVersion);
    if (!id && base!==0) return fail('invalid');
    const ledger=a.ledger; if (ledger!=='decision' && ledger!=='dispatch') return fail('invalid');
    const key=uuid(a.requestKey), title=textOf(a.title,240), body=textOf(a.body,65536);
    if (/[\r\n\t]/.test(title)) return fail('invalid'); checkText(title,body);
    if (!this.config.admit) return fail('unavailable');
    let admission; try { admission=await this.config.admit({actor:p.subject,ledger,title,body}); } catch { return fail('unavailable'); }
    if (admission!=='allow') return fail('content_denied');
    const digest=sha(JSON.stringify([id,base,ledger,title,body]));
    return this.repo.transaction(async tx=>{
      const old=await tx.receipt(p.subject,key);
      if (old) { if (old.digest!==digest) return fail('conflict'); return {docId:old.docId,draftId:old.draftId}; }
      const docId=id??randomUUID(), draftId=randomUUID(); const current=await tx.head(docId);
      if ((id && !current) || base!==(current?.version??0)) return fail('conflict');
      await tx.createDraft({docId,draftId,baseVersion:base,createdBy:p.subject,ledger,title,body,status:'draft'});
      await tx.recordReceipt(p.subject,key,digest,draftId,docId);
      await tx.appendOutbox({op:'put',actor:p.subject,docId,draftId,version:base});
      return {docId,draftId};
    });
  }
  private async listDraftsImpl(p: ReviewPrincipal, raw: unknown) {
    this.owner(p); const a=fields(raw,['draftId','limit']); if (a.draftId!==undefined) {
      if (a.limit!==undefined) return fail('invalid'); const d=await this.repo.getDraft(uuid(a.draftId));
      if (!d || d.status!=='draft') return fail('not_found'); return {draft:{...draftMeta(d),body:d.body}};
    }
    const n=limitOf(a.limit,30); return {drafts:(await this.repo.listDrafts(n)).slice(0,n).map(draftMeta)};
  }
  private async publishImpl(p: ReviewPrincipal, raw: unknown) {
    this.owner(p); const a=fields(raw,['draftId','baseVersion']);const draftId=uuid(a.draftId), base=version(a.baseVersion);
    return this.repo.transaction(async tx=>{
      const d=await tx.draft(draftId); if(!d)return fail('not_found'); if(d.baseVersion!==base)return fail('conflict');
      const h=await tx.head(d.docId);
      if(d.status==='published' && h?.publishedDraft===draftId && h.version===base+1) return {docId:d.docId,version:h.version};
      if(d.status!=='draft' || (h?.version??0)!==base || !await tx.publish(draftId,d.docId,base))return fail('conflict');
      await tx.appendOutbox({op:'publish',actor:p.subject,docId:d.docId,draftId,version:base+1}); return {docId:d.docId, version:base+1};
    });
  }
  private async retractImpl(p: ReviewPrincipal, raw: unknown) {
    this.owner(p); const a=fields(raw,['docId','version']); const docId=uuid(a.docId), v=version(a.version);
    if (!v) return fail('invalid');
    return this.repo.transaction(async tx=>{
      const h=await tx.head(docId); if(!h)return fail('not_found');
      if (!h.publishedDraft && h.version===v+1) return {docId,version:h.version};
      if (!h.publishedDraft || h.version!==v || !await tx.retract(docId,v)) return fail('conflict');
      await tx.appendOutbox({op:'retract',actor:p.subject,docId,version:v+1}); return {docId,version:v+1};
    });
  }
}
