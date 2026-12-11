import { jwtVerify, type JWTVerifyGetKey } from 'jose';
import { Surreal } from 'surrealdb';
import { ALGORITHMS, jwksFor } from '../auth/jwt.ts';
import { fetchMachineToken } from '../idp/machine-token.ts';
import type { Config } from '../env.ts';
import { withSession, type Sessions } from '../db.ts';
import { relayDocsAuditBatch } from './docs-audit-relay.ts';
import { openDb } from '../../../src/db-connection.ts';
import { InternalDocs } from './docs-service.ts';
import { SurrealDocsRepository } from './surreal-docs.ts';
import { createDocsAdmission } from './docs-admission.ts';

export const DOCS_AUDIENCE = 'internal-docs-gateway';
const TIME_BUDGET_MS = 12_000;
const CLOCK_CUSHION_MS = 1500;

export async function checkDocsServiceToken(
  token: string, cfg: Config, keys: JWTVerifyGetKey = jwksFor(cfg.idp.jwksUrl), now = new Date(),
): Promise<number> {
  const runtime = cfg.docsRuntime;
  if (!runtime) throw Error('docs_not_configured');
  const { payload: p } = await jwtVerify(token, keys, {
    issuer: cfg.idp.issuer, audience: DOCS_AUDIENCE, algorithms: ALGORITHMS, currentDate: now,
    requiredClaims: ['exp','iat','sub'],
  }).catch(() => { throw Error('docs_identity_rejected'); });
  // No token, arbitrary OAuth claims, or verifier diagnostic ever reaches a tool response.
  if (p.aud !== DOCS_AUDIENCE || p.sub !== runtime.client.clientId || p.client_id !== runtime.client.clientId
    || p.ns !== runtime.namespace || p.db !== runtime.database || p.ac !== runtime.access
    || p.id !== undefined || p.ID !== undefined || p.role !== undefined || p.rl !== undefined
    || (p.scope !== '' && p.scope !== undefined) || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp)
    || p.iat! * 1000 > now.getTime() + CLOCK_CUSHION_MS || p.exp! - p.iat! !== 60
    || p.exp! * 1000 - now.getTime() < TIME_BUDGET_MS + CLOCK_CUSHION_MS
  ) throw Error('docs_identity_rejected');
  return p.exp! * 1000;
}

async function connectDedicated(cfg: Config): Promise<Surreal> {
  const runtime = cfg.docsRuntime;
  if (!runtime) throw Error('docs_not_configured');
  const { accessToken } = await fetchMachineToken({
    tokenUrl: cfg.idp.tokenUrl,
    ...runtime.client,
    fetch: ((input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) =>
      fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(4500) })) as typeof fetch,
  }).catch(() => { throw Error('docs_identity_unavailable'); });
  const expiry = await checkDocsServiceToken(accessToken, cfg);
  const socket = new Surreal({ streaming: false });
  const remaining = Math.min(TIME_BUDGET_MS, expiry - Date.now() - CLOCK_CUSHION_MS);
  if (remaining < 1000) throw Error('docs_identity_rejected');
  // Hard deadline on this one-operation connection, also during begin/commit. Zero reconnect or refresh.
  const timer = setTimeout(() => { void socket.close().catch(() => undefined); }, remaining);
  const unrefable = timer as unknown as { unref?: () => void };
  unrefable.unref?.();
  try {
    await openDb(socket, {
      url: cfg.db.url, namespace: runtime.namespace, database: runtime.database,
      auth: { kind: 'token', getToken: async () => accessToken },
    }, { reconnect: false });
    return socket;
  } catch {
    clearTimeout(timer);
    await socket.close().catch(() => undefined);
    throw Error('docs_storage_unavailable');
  }
}

/** Incomplete configuration or no explicit private grants keeps all document tools off. */
function docsStoreOf(cfg: Config): SurrealDocsRepository | undefined {
  if (cfg.devRoot || !cfg.docsRuntime || !cfg.docsGrants?.length) return undefined;
  return new SurrealDocsRepository(() => connectDedicated(cfg));
}

export function docsRuntimeOf(cfg: Config): InternalDocs | undefined {
  const store = docsStoreOf(cfg);
  if (!store || !cfg.docsRuntime) return undefined;
  return new InternalDocs(store, {
    enabled: () => true,
    admit: createDocsAdmission(cfg.docsRuntime.admission),
  });
}

/** Local cron relay. Outbox/retry material never leaves these two databases. */
export async function relayDocsAuditOf(cfg: Config, sessions: Sessions): Promise<'disabled'|'ok'|'failed'> {
  const store=docsStoreOf(cfg);
  if (!store) return 'disabled';
  try {
    await withSession(await sessions.automation(), db => relayDocsAuditBatch(db, store, 2));
    return 'ok';
  } catch { return 'failed'; }
}
