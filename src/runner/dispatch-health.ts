import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serviceHome } from './env.ts';
import { runnerAlertKey, type DispatchFault } from './health-alert.ts';

type Transition = DispatchFault & { openedAt: number; recoveredAt?: number };
type State = { consecutive: number; samples: number[]; lastFault?: DispatchFault; active?: Transition; outbox: Transition[] };

function validEvent(e: Transition) {
  runnerAlertKey({ ...e, nodeId: 'check' });
  return Number.isSafeInteger(e.openedAt) && (e.recoveredAt === undefined || (Number.isSafeInteger(e.recoveredAt) && e.recoveredAt >= e.openedAt));
}

// 30 分钟内仍按原规则尽早触发。完整 8 轮可覆盖一次超长轮和慢网退避：
// 2000s + 7 × (140s + 300s) < 90min；不拼接跨夜的零散失败。
const DENSE_MS = 30 * 60_000;
const SLOW_MS = 90 * 60_000;

/** 单节点单派工循环。5 连败或 8 轮中至少 5 败即触发，间歇成功不掩盖故障；
 * 故障期间锁定首次触发的签名，连续 3 轮成功且窗口不再超限才算恢复，避免偶发成功产生告警风暴。
 * 本地只存枚举与计数/时间；断网也记账，按发生顺序重投，健康稳态无写入。
 */
export class DispatchHealth {
  private state: State = { consecutive: 0, samples: [], outbox: [] };
  private dirty = false;
  private readonly path: string;
  constructor(home = serviceHome(), runner: string, private readonly warn = (message: string) => console.warn(message)) {
    const hash = createHash('sha256').update(runner).digest('hex').slice(0, 16);
    this.path = join(home, 'private', `dispatch-health-v1-${hash}.json`);
    try {
      const saved: State = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!Number.isInteger(saved.consecutive) || saved.consecutive < 0 || saved.consecutive > 5 || !Array.isArray(saved.samples) || saved.samples.length > 8 || !saved.samples.every(Number.isSafeInteger) ||
          !Array.isArray(saved.outbox) || saved.outbox.length > 32 ||
          (saved.active && !validEvent(saved.active)) || !saved.outbox.every(validEvent)) throw new Error();
      if (saved.lastFault) runnerAlertKey({ ...saved.lastFault, openedAt: 1, nodeId: 'check' });
      this.state = saved;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') this.warn('dispatch health state invalid');
    }
  }

  private persist() {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = this.path + '.' + process.pid;
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(tmp, this.path);
      this.dirty = false;
    } catch {
      this.dirty = true;
      this.warn('dispatch health checkpoint failed');
    }
  }

  async observe(fault: DispatchFault | undefined | null, publish: (event: Transition) => Promise<void>, now = Date.now()) {
    const s = this.state;
    // 正数为失败，负数为成功；健康稳态不写盘。过期和未来样本不参与判断。
    if (fault === null) {
      // A deliberate/global pause is neither a failure nor a successful probe.
      // Break both streaks but still flush a previously recorded event.
      if (s.consecutive || s.samples.at(-1)! < 0) {
        s.consecutive = 0;
        while (s.samples.at(-1)! < 0) s.samples.pop();
        this.dirty = true;
      }
    } else {
      // Healthy leading rounds can complete the eight-round window; keep them only in memory.
      this.dirty ||= Boolean(fault || s.active || s.samples.some(t => t > 0));
      if (fault) s.lastFault = { phase: fault.phase, category: fault.category };
      s.samples = s.samples.filter(t => Math.abs(t) > now - SLOW_MS && Math.abs(t) <= now).slice(-7);
      s.samples.push(fault ? now : -now);
      s.consecutive = fault ? Math.min(s.consecutive + 1, 5) : 0;
      const failures = s.samples.filter(t => t > 0).length;
      const breached = failures >= 5 && (s.samples.length === 8 || s.samples.filter(t => t > now - DENSE_MS && t > 0).length >= 5);
      if (!s.active && s.lastFault && (s.consecutive >= 5 || breached)) {
        // 预留恢复槽位。极长断网时最多保留 16 对，合并未投递的相邻波动，不覆盖队首。
        if (s.outbox.length >= 31) {
          s.outbox.pop();
          s.active = s.outbox.at(-1);
        } else {
          s.active = { phase: s.lastFault.phase, category: s.lastFault.category, openedAt: now };
          s.outbox.push(s.active);
        }
      } else if (s.active && !breached && s.samples.length >= 3 && s.samples.slice(-3).every(t => t < 0)
                 && now >= s.active.openedAt) {
        s.outbox.push({ ...s.active, recoveredAt: now });
        delete s.active;
        s.samples = [];
      }
      if (!s.active && !failures) {
        delete s.lastFault;
        s.samples = s.samples.slice(-3);
      }
    }
    if (this.dirty) this.persist();
    // 每轮至多投递一次，不让历史积压阻塞当前派工。
    if (!s.outbox.length) return;
    try {
      await publish(s.outbox[0]);
      s.outbox.shift();
      this.persist();
    } catch {
      this.warn('dispatch health delivery pending');
    }
  }
}
