import { expect, test } from 'bun:test';
import { NotAllowedError, ThrownError } from 'surrealdb';
import { isAuthFailure, isSessionExpired, ownerAdmissionError } from '../src/ui/source.ts';

// 形状取自生产库的真实回复：{"code":-32000,"kind":"NotAllowed","details":{"kind":"Auth","details":{"kind":"SessionExpired"}}}
const notAllowed = (kind: string) =>
  new (NotAllowedError as unknown as new (r: unknown) => Error)({
    code: -32000, kind: 'NotAllowed', message: 'x', details: { kind: 'Auth', details: { kind } },
  });

test('会话过期可识别且不算登录失效；令牌过期与无效凭证才回登录页；权限类文字不误判', () => {
  expect(isSessionExpired(notAllowed('SessionExpired'))).toBe(true);
  expect(isAuthFailure(notAllowed('SessionExpired'))).toBe(false);
  expect(isAuthFailure(notAllowed('TokenExpired'))).toBe(true);
  expect(isAuthFailure(notAllowed('InvalidAuth'))).toBe(true);
  expect(isAuthFailure(new Error('permission denied: token expired'))).toBe(false);
  expect(isSessionExpired(new Error('The session has expired'))).toBe(false);
});

test('055 建连拒绝：只接受 fork 的两条明确 THROW，既不误报网络也不误清本人登录', () => {
  const thrown = (message: string) => new ThrownError({ kind: 'Thrown', message });
  const denial = 'An error occurred: 老板身份不在部署名单内';
  const denied = ownerAdmissionError(thrown(denial));
  expect(denied?.code).toBe('forbidden');
  expect(denied?.message).toContain('未获老板端授权');
  expect(isAuthFailure(denied)).toBe(false);
  expect(ownerAdmissionError(thrown('An error occurred: 令牌签发方不属于公司库'))?.message).toContain('签发方');
  expect(ownerAdmissionError(new Error(denial))).toBeUndefined();
  expect(ownerAdmissionError(thrown(denial + '：额外信息'))).toBeUndefined();
  expect(ownerAdmissionError(thrown('An error occurred: 表权限拒绝'))).toBeUndefined();
  expect(ownerAdmissionError(notAllowed('TokenExpired'))).toBeUndefined();
});
