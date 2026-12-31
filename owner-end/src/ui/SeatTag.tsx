import { presentText } from './coordination-report.ts';
const clients:Record<string,string>={ antigravity:'Antigravity', codex:'Codex', claude_code:'Claude Code', other:'其他客户端' };
/** Session labels are for display, never identity, ownership or access checks. */
export function SeatTag({row}:{row:{coordinatorId?:string;clientKind?:string}}) {
  const id=row.coordinatorId??'default', client=row.clientKind&&Object.hasOwn(clients,row.clientKind)?clients[row.clientKind]:undefined;
  return <span class="ct-seat"><code>{presentText(id)}</code>{id==='default'&&<small>历史席位</small>}{client&&<small>{client}</small>}</span>;
}
