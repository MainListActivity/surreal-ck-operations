import { beforeAll, expect, test } from 'bun:test';
import { generateKeyPair, SignJWT } from 'jose';
import { readConfig, type Env } from '../src/env.ts';
import { checkDocsServiceToken, docsRuntimeOf, DOCS_AUDIENCE } from '../src/knowledge/docs-runtime.ts';

const now = new Date('2026-01-01T00:00:00Z');
const iat = now.getTime() / 1000;
const client = 'synthetic-client';
const toggle = {
  DOCS_ENABLED: 'true',
  DOCS_PRINCIPAL_GRANTS: JSON.stringify([{sub: 'synthetic-subject',provider:'fixture'}]),
  DOCS_DB_NAMESPACE: 'synth_docs', DOCS_DB_DATABASE: 'texts', DOCS_DB_ACCESS: 'docs_record',
  DOCS_CLIENT_ID: client, DOCS_CLIENT_SECRET: 'synthetic-not-a-secret',
};
const env: Env = {
  ASSETS: { fetch: async () => new Response() }, IDP_ISSUER: 'https://idp.example.invalid/tenant',
  IDP_JWKS_URL: 'https://idp.example.invalid/jwks', CONSOLE_CLIENT_ID: 'fixture-console',
  COMPANY_DB_URL: 'wss://data.example.invalid', COMPANY_NS:'fixture_company', COMPANY_DB:'control',
};
let key: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => { key = await generateKeyPair('ES256'); });
const token = (patch: Record<string,unknown> = {}) => new SignJWT({
  ns: 'synth_docs', db:'texts', ac:'docs_record', client_id:client, scope:'',
  iss: env.IDP_ISSUER, aud: DOCS_AUDIENCE, iat, exp:iat+60, sub: client, ...patch,
}).setProtectedHeader({ alg: 'ES256' }).sign(key.privateKey);

test('document tools remain dark without full isolated credential configuration', () => {
  expect(docsRuntimeOf(readConfig(env))).toBeUndefined();
  expect(docsRuntimeOf(readConfig({...env,...toggle,DOCS_ENABLED:'false'}))).toBeUndefined();
  expect(docsRuntimeOf(readConfig({...env,...toggle,DOCS_DB_NAMESPACE:env.COMPANY_NS}))).toBeUndefined();
  expect(docsRuntimeOf(readConfig({...env,...toggle,GATEWAY_CLIENT_ID:client}))).toBeUndefined();
  expect(docsRuntimeOf(readConfig({...env,...toggle,DOCS_CLIENT_SECRET:''}))).toBeUndefined();
  expect(docsRuntimeOf(readConfig({...env,...toggle}))).toBeDefined();
});

test('dedicated service token pins signed issuer, audience, route, subject and expiry', async () => {
  const cfg = readConfig({...env,...toggle});
  expect(await checkDocsServiceToken(await token(),cfg,async()=>key.publicKey,now)).toBe((iat+60)*1000);
  for (const patch of [
    { exp:iat+61 }, { exp:iat-1 }, { exp:iat+10,iat:iat-50 }, { exp:iat+90,iat:iat+30 },
    { aud:[DOCS_AUDIENCE,'another'] }, { aud:'company' }, { ns:'customer' }, { db:'other' },
    { ac:'viewer' }, { sub:'other' }, { client_id:'other' }, { role:'Owner' }, { ID:'user:other' },
    { scope:'company.work' }, { iss:'https://idp.example.invalid/other' },
  ]) {
    expect(checkDocsServiceToken(await token(patch),cfg,async()=>key.publicKey,now)).rejects.toThrow('docs_identity_rejected');
  }
});
