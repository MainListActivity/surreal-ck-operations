/** Owner-approved, fixed-window OAuth incident projection. No raw logs or caller filters. */
import { z } from 'zod';
import { CompanyError } from './core-errors.ts';

export const OAUTH_INCIDENT_ACTION = 'oauth_incident_summary';
const PROJECT = 'sck_company';
const WINDOW_MS = 30 * 60_000;
const key = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/).refine(s => Number.isFinite(Date.parse(s)));
const grantSchema = z.object({
  actorSub: key, actorSessionId: key, tenantId: key, subject: key,
  project: z.literal(PROJECT), from: iso, to: iso, issuedAt: iso, expiresAt: iso,
}).strict();
export type OAuthIncidentGrant = z.infer<typeof grantSchema>;
export interface OAuthIncidentActor {
  sub: string; sessionId?: string; tenantId?: string;
  projects: readonly string[]; roles: readonly string[]; scopeIsProductOps: boolean; enabled: boolean;
}
export interface OAuthIncidentRunner {
  read(actor: OAuthIncidentActor, project: string, now: Date, db: IncidentAuditDb): Promise<unknown>;
}
interface IncidentAuditDb {
  query(query: string, vars: Record<string, unknown>): Promise<unknown>;
}
export function parseOAuthIncidentGrant(raw: string): OAuthIncidentGrant | undefined {
  if (raw.length > 4096) return undefined;
  try {
    const result = grantSchema.safeParse(JSON.parse(raw));
    if (!result.success) return undefined;
    const g = result.data;
    const start = Date.parse(g.from), stop = Date.parse(g.to);
    const issued = Date.parse(g.issuedAt), expiry = Date.parse(g.expiresAt);
    if (!g.actorSub.startsWith('agent_') || !g.subject.startsWith('agent_') ||
      stop <= start || stop-start > WINDOW_MS || expiry <= issued || expiry-issued > WINDOW_MS ||
      stop > issued) return undefined;
    return g;
  } catch { return undefined; }
}
const fixedError = (code: 'forbidden'|'not_configured'|'upstream_error', msg: string) => new CompanyError(code, msg);
const EVENT_TYPES = [
  'oidc.authorization.failed','oidc.authorization.deferred','oidc.authorization.succeeded',
  'oidc.authorization.consent.granted','oidc.authorization.consent.denied',
  'oidc.token.exchange.succeeded',
] as const;
const REASONS = [
  'invalid_request','invalid_client','invalid_grant','invalid_scope','invalid_redirect_uri','unsupported_grant_type',
  'unsupported_response_type','unauthorized_client','access_denied','login_required',
  'consent_required','interaction_required','server_error','temporarily_unavailable',
  'too_many_requests','request_not_supported',
] as const;
const reason = z.unknown().transform((v): (typeof REASONS)[number] | null =>
  typeof v === 'string' && REASONS.some(reason => reason === v) ? v as (typeof REASONS)[number] : null);
const client = z.object({
  application_type: z.enum(['native','web']).nullable(),
  token_endpoint_auth_method: z.enum(['none','client_secret_basic','client_secret_post']).nullable(),
  registered_redirect_count: z.number().int().nonnegative().nullable(),
  redirect_kind: z.enum(['https','loopback_http','custom_scheme','other']),
});
const lifecycle = z.object({ created_at: iso, expires_at: iso.nullable(), consumed: z.boolean(),
  consumed_at: iso.nullable(), client });
const upstream = z.object({
  observed_at: iso, events: z.array(z.object({at:iso,event_type:z.enum(EVENT_TYPES),reason})).max(100),
  consent_challenges: z.array(lifecycle).max(100),
  authorization_codes: z.array(lifecycle).max(100),
  client_level_token_failures: z.object({subject_attribution:z.literal(false),
    events:z.array(z.object({reason,count:z.number().int().nonnegative()})).max(100),truncated:z.boolean()}),
  anonymous_requests:z.literal('not_attributable'),
  truncated:z.object({events:z.boolean(),consent_challenges:z.boolean(),authorization_codes:z.boolean()}),
});
/** Never retain arbitrary IdP response fields or raw error text. */
export function projectIdpOAuthIncident(raw: unknown): unknown {
  const r = upstream.safeParse(raw);
  if (!r.success) throw fixedError('upstream_error', 'OAuth incident summary payload invalid');
  return r.data;
}
// Historical ops_audit rows carry an optional task pointer, not a stable
// event-time project. Task reassignment is possible. Joining the current task
// would misattribute historical or cross-project events, so suppress counts.
const operationsEvidence = () => ({toolAudit:'not_available',
  projectAttribution:'not_available',transportIngress:'unknown'});
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    throw fixedError('upstream_error','OAuth incident summary response invalid');
  const stream=response.body.getReader();
  const chunks: Uint8Array[] = []; let size=0;
  try {
    for (;;) {
      const piece=await stream.read(); if (piece.done) break;
      size+=piece.value.length;
      if (size>128*1024) { await stream.cancel(); throw fixedError('upstream_error','OAuth incident summary exceeds limit'); }
      chunks.push(piece.value);
    }
  } finally { stream.releaseLock(); }
  const bytes=new Uint8Array(size); let offset=0;
  for (const chunk of chunks) {bytes.set(chunk, offset); offset+=chunk.length;}
  return JSON.parse(new TextDecoder().decode(bytes));
}
/** Factory only called by the server host. Dedicated short-lived IdP credential is never sent to MCP caller. */
export function createOAuthIncidentRunner(grant: OAuthIncidentGrant, credential: string,
  fetcher: typeof fetch = fetch): OAuthIncidentRunner {
  return {async read(actor, project, now, _db) {
    const at = now.getTime();
    const start = performance.now();
    const allowed = actor.enabled && actor.scopeIsProductOps && actor.roles.length>0 &&
      actor.projects.includes(PROJECT) && project===PROJECT && grant.project===PROJECT &&
      actor.sub===grant.actorSub && actor.sessionId===grant.actorSessionId && actor.tenantId===grant.tenantId &&
      at>=Date.parse(grant.issuedAt) && at<Date.parse(grant.expiresAt);
    if (!allowed) throw fixedError('forbidden','OAuth incident permit is absent, expired or mismatched');
    if (!credential || credential.length>8192 || /[\r\n]/.test(credential))
      throw fixedError('not_configured','OAuth incident credential is not configured');
    let idp:unknown;
    try {
      const response=await fetcher('https://o.maplayer.top/admin/tenants/'+encodeURIComponent(grant.tenantId)+'/oauth-incident',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(5_000),
        headers:{authorization:'Bearer '+credential,'content-type':'application/json',accept:'application/json'},
        body:JSON.stringify({project:PROJECT,subject:grant.subject,from:grant.from,to:grant.to,limit:100}),
      });
      if (response.status===401 || response.status===403)
        throw fixedError('forbidden','OAuth incident IdP permit unavailable');
      if (!response.ok) throw fixedError('upstream_error','OAuth incident IdP projection unavailable');
      idp=projectIdpOAuthIncident(await boundedJson(response));
    } catch (err) {
      if (err instanceof CompanyError) throw err;
      throw fixedError('upstream_error','OAuth incident IdP projection unavailable');
    }
    if (at+performance.now()-start>=Date.parse(grant.expiresAt))
      throw fixedError('forbidden','OAuth incident permit expired');
    const operations=operationsEvidence();
    if (at+performance.now()-start>=Date.parse(grant.expiresAt))
      throw fixedError('forbidden','OAuth incident permit expired');
    return {project:PROJECT,action:OAUTH_INCIDENT_ACTION,status:'ok',summary:{idp,operations}};
  }};
}
