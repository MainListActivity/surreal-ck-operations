import { MCP_CANONICAL_PATH, MCP_PATH_ALIASES } from '../../src/mcp-scopes.ts';

const METADATA_ROOT = '/.well-known/oauth-protected-resource';
const supported = new Set([METADATA_ROOT, `${METADATA_ROOT}${MCP_CANONICAL_PATH}`,
  ...Object.keys(MCP_PATH_ALIASES).map(path => `${METADATA_ROOT}${path}`)]);

export function isWellKnownPath(path: string): boolean {
  return path === '/.well-known' || path.startsWith('/.well-known/');
}

export function isResourceMetadataPath(path: string): boolean {
  return supported.has(path);
}

export function missingWellKnown(): Response {
  return Response.json({ error: 'Not Found' }, {
    status: 404, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}
