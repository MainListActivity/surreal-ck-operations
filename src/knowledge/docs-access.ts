import type { McpPrincipal } from '../mcp-principals.ts';
import { MCP_PRINCIPAL_PROVIDER, MCP_PRINCIPAL_SUB } from '../mcp-principals.ts';
import { CompanyError } from '../core-errors.ts';

export interface DocsGrant {
  readonly sub: string;
  readonly provider: string;
}

const deny = (): never => {
  throw new CompanyError('forbidden', '文档工具未授权');
};

/** Deployment opt-in; malformed, missing, duplicate or wildcard settings never open access. */
export function readDocsGrants(enabled: unknown, raw: unknown): readonly DocsGrant[] {
  if (enabled !== 'true' || typeof raw !== 'string' || raw.length > 8192) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 32) return [];
  const seen = new Set<string>();
  const grants: DocsGrant[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    if (Object.keys(entry).length !== 2 || !('sub' in entry) || !('provider' in entry)) return [];
    const { sub, provider } = entry;
    if (typeof sub !== 'string' || !MCP_PRINCIPAL_SUB.test(sub)
      || typeof provider !== 'string' || !MCP_PRINCIPAL_PROVIDER.test(provider)
      || seen.has(sub)) return [];
    seen.add(sub);
    grants.push({ sub, provider });
  }
  return grants;
}

/** Use only after verifying the OAuth issuer/audience and looking up the live registry. */
export function requireDocsGrant(
  grants: readonly DocsGrant[],
  verifiedSub: string,
  principal: McpPrincipal,
): DocsGrant {
  if (!principal.enabled || principal.sub !== verifiedSub) return deny();
  const grant = grants.find(g => g.sub === verifiedSub);
  if (!grant || principal.providers.length !== 1 || principal.providers[0] !== grant.provider) return deny();
  return grant;
}
