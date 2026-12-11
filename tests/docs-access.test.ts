import { expect, test } from 'bun:test';
import { readDocsGrants, requireDocsGrant } from '../src/knowledge/docs-access.ts';

const a = { sub: 'example-sub-a', provider: 'fixture-provider' };
const principal = { sub: a.sub, providers: [a.provider], label: '', enabled: true };
const grants = readDocsGrants('true', JSON.stringify([a]));

test('docs access defaults closed; malformed and wildcard configuration does not open it', () => {
  for (const input of [undefined, '{}', '*', JSON.stringify([{ ...a, sub: '*' }]), JSON.stringify([a, a])]) {
    expect(readDocsGrants('true', input)).toEqual([]);
  }
  expect(readDocsGrants(undefined, JSON.stringify([a]))).toEqual([]);
  expect(() => requireDocsGrant([], a.sub, principal)).toThrow('文档工具未授权');
});
test('docs needs a live exact registered identity, not merely a provider', () => {
  expect(requireDocsGrant(grants, a.sub, principal)).toEqual(a);
  const b = 'example-sub-b';
  expect(() => requireDocsGrant(grants, b, { ...principal, sub: b })).toThrow('文档工具未授权');
  expect(() => requireDocsGrant(grants, a.sub, { ...principal, enabled: false })).toThrow('文档工具未授权');
  expect(() => requireDocsGrant(grants, a.sub, { ...principal, providers: [a.provider, 'another-provider'] })).toThrow('文档工具未授权');
  expect(() => requireDocsGrant(grants, a.sub, { ...principal, providers: ['another-provider'] })).toThrow('文档工具未授权');
});
