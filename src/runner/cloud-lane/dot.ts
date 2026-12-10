import type { McpOutcome } from '../../contracts.ts';
import { DOT_SECONDS } from '../../dot-lane.ts';

export interface DotRound { accepted: boolean; outcome: McpOutcome | null }
export async function waitDotRound(d: {
  round(op: 'open'|'read'): Promise<DotRound | undefined>; now(): number; sleep(ms: number): Promise<void>;
  progress?(message: string, phase: 'attempt'|'accepted'): void;
}): Promise<{ status:'success'|'error';text:string }> {
  const deadline = d.now() + DOT_SECONDS * 1000;
  d.progress?.('等待 dot 经公司 MCP 接单', 'attempt');
  let accepted = false;
  for (let op: 'open'|'read' = 'open'; d.now() < deadline; op = 'read') {
    const r = await d.round(op);
    // No Web/Devin fallback. A lost open reply is safe: reopen uses the same nonce/outcome.
    if (!r) return { status: 'error', text: 'dot 租约或通道不可用，本轮未确认完成' };
    if (r.accepted && !accepted) { accepted = true; d.progress?.('dot 已接单', 'accepted'); }
    if (r.accepted && r.outcome && d.now() < deadline) {
      // Only structured, accepted submissions enter the runner's existing terminal path.
      if (r.outcome.kind === 'block') return { status: 'success', text: '工作结果：受阻\n'+r.outcome.text };
      if (r.outcome.kind === 'submit') return { status: 'success', text: r.outcome.text };
      return { status: 'error', text: 'dot 一期不支持复核' };
    }
    await d.sleep(Math.min(5000, Math.max(0, deadline - d.now())));
  }
  return { status: 'error', text: 'dot 本轮已超时，未确认完成' };
}
