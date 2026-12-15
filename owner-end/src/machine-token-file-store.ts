/** 云端单次 cron 进程共用的机器令牌文件缓存。只放在服务管理器授予的私有状态目录。 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MachineToken, MachineTokenStore } from './idp/machine-token.ts';

function parseToken(text: string): MachineToken | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    if (typeof row.accessToken !== 'string' || row.accessToken.length === 0) return undefined;
    if (typeof row.expiresAt !== 'number' || !Number.isFinite(row.expiresAt)) return undefined;
    return { accessToken: row.accessToken, expiresAt: row.expiresAt };
  } catch {
    return undefined;
  }
}

/**
 * 单个机器客户端的原子文件缓存。key 只含 token URL 与非机密 client id，先散列再作文件名。
 * 临时文件唯一创建后 rename，配合 UMask/StateDirectory 的 0700 边界；令牌本身永不入日志。
 */
export function createFileMachineTokenStore(directory: string, key: string): MachineTokenStore {
  const name = createHash('sha256').update(key).digest('hex');
  const file = join(directory, `machine-token-${name}.json`);
  return {
    async read() {
      try {
        return parseToken(await readFile(file, 'utf8'));
      } catch {
        return undefined;
      }
    },
    async write(token) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(token)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, file);
    },
  };
}
