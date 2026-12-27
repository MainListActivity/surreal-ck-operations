/**
 * 回归：页面构建不得因 github-app-access 的 node:crypto RSA 导入失败。
 * Quality 跑 `pnpm build`（build:ui）；根 bunfig preload 不能掩盖本失败。
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('build:ui 在引入 github-app-access 后仍成功（crypto shim 含 createPrivateKey/createSign）', async () => {
  const root = join(import.meta.dir, '..');
  const child = Bun.spawn([process.execPath, '--no-env-file', 'scripts/build-ui.ts'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    console.error(stdout);
    console.error(stderr);
  }
  expect(code).toBe(0);
  expect(stderr + stdout).not.toContain('createPrivateKey');
  expect(stderr + stdout).not.toContain('No matching export');
}, 120_000);
