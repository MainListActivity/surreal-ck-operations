import { expect, test } from 'bun:test';
import { BACKEND_OWNER_COMMANDS } from '../src/command-routing.ts';
import { runOwnerCommandOn } from '../src/commands.ts';
import { auditSummary } from '../src/audit.ts';
import { COMMAND_CATALOG } from '../src/command-catalog.ts';
import { isReadOnlyCommand as isReadOnly } from '../src/command-effects.ts';
import { IDENTITY_COMMANDS } from '../src/idp-commands.ts';
import { TRANSLATE_COMMANDS } from '../src/messages.ts';
import { fakeDb } from './_support.ts';

test('服务端执行清单覆盖 dispatch 里所有读配置或调外部服务的命令组', () => {
  for (const command of [...IDENTITY_COMMANDS, 'guard.list', ...TRANSLATE_COMMANDS,
    'cf.api', 'mcp.agent.onboard', 'mcp.agent.update', 'mcp.agent.set_enabled', 'mcp.coordination.cancel', 'mcp.agent.audit', 'mcp.coordination.open', 'mcp.coordination.audit', 'mcp.coordination.list', 'mcp.session.list', 'mcp.session.revoke', 'message.edit', 'message.edit_rendered', 'message.release', 'message.send']) {
    expect(BACKEND_OWNER_COMMANDS.has(command)).toBe(true);
  }
});

test('纯数据库策略与守卫命令不走服务端，在无配置页面直连模式可执行', async () => {
  for (const command of ['agent.list', 'agent.policy.list', 'agent.policy.set', 'guard.protect', 'guard.unprotect', 'guard.set', 'message.draft']) {
    expect(BACKEND_OWNER_COMMANDS.has(command)).toBe(false);
  }
  const { db } = fakeDb();
  await expect(runOwnerCommandOn({}, db, 'owner-user', 'agent.policy.list', {})).resolves.toEqual({ policies: [] });
});

test('服务端执行清单里的每条命令都在命令目录里（没有写错的名字）', () => {
  const catalog = new Set(COMMAND_CATALOG.map((spec) => spec.command));
  for (const command of BACKEND_OWNER_COMMANDS) expect(catalog.has(command)).toBe(true);
});

test('没有服务端配置时（页面直连），服务端命令明确拒绝且不触库', async () => {
  const { db, calls } = fakeDb();
  for (const command of BACKEND_OWNER_COMMANDS) {
    await expect(runOwnerCommandOn({}, db, 'owner-user', command, {})).rejects.toMatchObject({ code: 'unavailable' });
  }
  expect(calls).toHaveLength(0);
});


test('云 Agent 权限更新只走老板端有风险写命令，审计查询只读；摘要不保留未知输入或委派正文', () => {
  const update = COMMAND_CATALOG.find(spec => spec.command === 'mcp.agent.update');
  expect(update).toBeDefined();
  expect(isReadOnly('mcp.agent.update')).toBe(false);
  expect(isReadOnly('mcp.agent.audit')).toBe(true);
  const summary = auditSummary('mcp.agent.update', { sub: 'synthetic-target', expectedRevision: 7,
    executorDelegation: { unexpected: 'sensitive-synthetic-test' }, loginUrl: 'secret-url-test', extra: 'unsafe-test' });
  expect(summary).toContain('synthetic-target');
  expect(summary).toContain('7');
  expect(summary).not.toContain('secret-url-test');
  expect(summary).not.toContain('unsafe-test');
  expect(summary).not.toContain('sensitive-synthetic-test');
});
