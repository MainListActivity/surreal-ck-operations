import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateOutcome } from '../node-updater.ts';

// 15 分钟一次，容许普通会话跨过八个检查间隔。不跟随候选版本重置，否则频繁发版永远报不出来。
const LIMIT = 2 * 60 * 60_000;
type State = { since: number; openedAt?: number; sent?: boolean; recoveredAt?: number };
type Alert = { nodeId: string; phase: 'update'; category: 'deferred'; openedAt: number; recoveredAt?: number };

/** 每个节点的自更新循环串行调用。状态文件只含时间与投递标志；错误文本、版本、会话均不入库。 */
export async function observeUpdateDelay(
  home: string, nodeId: string, kind: UpdateOutcome['kind'] | 'unverified', now: number, publish: (event: Alert) => Promise<void>,
): Promise<void> {
  // switched 只说明切了软链，新进程确认成功前不能报恢复，也不能拖住退出。
  if (kind === 'switched') return;
  const dir = join(home, 'updater');
  const file = join(dir, 'delay-' + createHash('sha256').update(nodeId).digest('hex') + '.json');
  let state: State;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(state.since) ||
        [state.openedAt, state.recoveredAt].some(at => at !== undefined && !Number.isSafeInteger(at))) {
      throw new Error('invalid delay clock');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (kind !== 'deferred') return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    state = { since: now };
    save();
    return;
  }
  function save() {
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  }

  if (kind !== 'deferred' && state.openedAt === undefined) {
    // 未发警前，失败/拒绝/无发行/运行版本未核实打断可连续证明的暂缓观察期。
    unlinkSync(file);
    return;
  }
  // 失败或无发行不能作为已发告警的恢复证据。
  if (kind !== 'deferred' && kind !== 'current') return;
  if (state.openedAt === undefined) {
    if (now - state.since < LIMIT) return;
    state.openedAt = now;
    save();
  }
  if (kind === 'current' && state.recoveredAt === undefined) {
    state.recoveredAt = now;
    save();
  }
  const event: Alert = { nodeId, phase: 'update', category: 'deferred', openedAt: state.openedAt };
  if (!state.sent) {
    await publish(event);
    state.sent = true;
    save();
  }
  if (state.recoveredAt !== undefined) {
    await publish({ ...event, recoveredAt: state.recoveredAt });
    if (kind === 'current') unlinkSync(file);
    else { state = { since: now }; save(); }
  }
}
