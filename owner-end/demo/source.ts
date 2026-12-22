// 仅由 demo/server.ts 的构建别名加载，替换 src/ui/source.ts：本地设计模式不连接任何数据库，
// 数据来自本机演示服务的 /api/dashboard、/api/board 与 /api/events（SSE）。
import type { Requirement } from '../../src/iteration/requirements.ts';
import type { HostMetrics, RuntimeDashboard } from '../../src/runtime-dashboard.ts';
import { parseLiveFrame, readLiveChunk } from '../src/ui/sse.ts';
import type { OwnerBoard } from '../src/ui/types.ts';

export type LiveState = 'connecting' | 'live' | 'offline';

export interface LiveHandlers {
  change(tables: string[]): void;
  state(state: LiveState): void;
  unauthorized(): void;
  failed(): void;
}

export class SourceError extends Error {
  constructor(readonly code: 'unauthorized' | 'network' | 'unavailable', message = '') {
    super(message);
  }
}

async function read<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { Accept: 'application/json' } });
  } catch {
    throw new SourceError('network');
  }
  const body = (await res.json().catch(() => undefined)) as { ok?: boolean; result?: T; error?: { message?: string } } | undefined;
  if (res.ok && body?.ok === true) return body.result as T;
  throw new SourceError('unavailable', body?.error?.message ?? '');
}

/** 设计模式下所有命令都交给本机演示服务的 /api/cmd。 */
export const runsInPage = (_command: string): boolean => false;
export async function runOwnerCommand(): Promise<never> {
  throw new SourceError('unavailable', '设计模式不在页面内执行命令');
}

async function postCmd<T>(command: string, input: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch('/api/cmd', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, input }),
    });
  } catch {
    throw new SourceError('network');
  }
  const body = (await res.json().catch(() => undefined)) as { ok?: boolean; result?: T; error?: { message?: string } } | undefined;
  if (res.ok && body?.ok === true) return body.result as T;
  throw new SourceError('unavailable', body?.error?.message ?? '');
}

export const readDashboardData = (): Promise<RuntimeDashboard> => read<RuntimeDashboard>('/api/dashboard');
export const readBoardData = (): Promise<OwnerBoard> => read<OwnerBoard>('/api/board');
/** 演示模式没有任务链数据：消息链区块显示为空。 */
export const readChainsData = async (): Promise<never[]> => [];

export interface HeartbeatPatch {
  at: number;
  beats: Array<{ runner: string; host?: string; at?: number }>;
  telemetry: Array<{ runner: string; node?: string; at?: number; metrics?: HostMetrics }>;
}

export const readHeartbeatsData = async (): Promise<HeartbeatPatch> => ({ at: Date.now(), beats: [], telemetry: [] });

export async function readDispatchPausedData(): Promise<{ paused: boolean }> {
  const out = await postCmd<{ paused?: boolean }>('status');
  return { paused: out.paused === true };
}

export async function readDispatchStallData(): Promise<Record<string, unknown>> {
  return { stalled: false };
}

export async function readTaskSummariesData(): Promise<Array<Record<string, unknown>>> {
  const out = await postCmd<{ tasks?: Array<Record<string, unknown>> }>('task.list');
  return out.tasks ?? [];
}

export async function readRequirementsWithStageData(project?: string, offset = 0): Promise<Array<Requirement & { stage?: string }>> {
  const out = await postCmd<{ requirements: Requirement[] }>('requirement.list', { ...(project ? { project } : {}), offset });
  const rows = out.requirements.map((r) => ({ ...r })) as Array<Requirement & { stage?: string }>;
  const active = rows.filter((r) => r.state === 'release_pending' || r.state === 'implementing').slice(0, 20);
  await Promise.all(active.map(async (r) => {
    const ex = await postCmd<{ execution: { stage: string } | null }>('requirement.execution', { id: r.id }).catch(() => undefined);
    if (ex?.execution?.stage) r.stage = ex.execution.stage;
  }));
  return rows;
}

export function openLive(handlers: LiveHandlers): () => void {
  const abort = new AbortController();
  void (async () => {
    handlers.state('connecting');
    try {
      const response = await fetch('/api/events', { headers: { Accept: 'text/event-stream' }, signal: abort.signal });
      if (!response.ok || !response.body) throw Error('stream');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!abort.signal.aborted) {
          const { value, done } = await readLiveChunk(reader);
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
          if (buffer.length > 65536) throw Error('frame');
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const msg = parseLiveFrame(buffer.slice(0, end));
            buffer = buffer.slice(end + 2);
            if (msg.event === 'ready') {
              handlers.state('live');
              handlers.change(['*']);
            } else if (msg.event === 'change') handlers.change(msg.tables ?? []);
            else if (msg.event === 'unavailable' || msg.event === 'reconnect') throw Error('reconnect');
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } catch {
      // 由 failed() 交给 realtime 按退避重开。
    }
    if (!abort.signal.aborted) handlers.failed();
  })();
  return () => abort.abort();
}
