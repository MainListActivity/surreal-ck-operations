import { describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileMachineTokenStore } from '../src/machine-token-file-store.ts';

describe('machine token file store', () => {
  test('按 key 隔离写入并读回，文件权限为 0600', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'machine-token-store-'));
    const first = createFileMachineTokenStore(dir, 'https://idp.example/token\nclient-a');
    const second = createFileMachineTokenStore(dir, 'https://idp.example/token\nclient-b');

    await first.write({ accessToken: 'token-a', expiresAt: 2000 });
    await second.write({ accessToken: 'token-b', expiresAt: 3000 });

    expect(await first.read()).toEqual({ accessToken: 'token-a', expiresAt: 2000 });
    expect(await second.read()).toEqual({ accessToken: 'token-b', expiresAt: 3000 });
    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).toMatch(/^machine-token-[a-f0-9]{64}\.json$/u);
      expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
    }
  });

  test('缺失或损坏文件按无缓存处理', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'machine-token-store-'));
    const store = createFileMachineTokenStore(dir, 'broken');
    expect(await store.read()).toBeUndefined();

    await store.write({ accessToken: 'usable', expiresAt: 2000 });
    const [file] = await readdir(dir);
    await writeFile(join(dir, file!), '{broken', 'utf8');
    expect(await store.read()).toBeUndefined();
  });
});
