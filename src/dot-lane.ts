// D64: this route is an explicit opt-in, never a role-wide provider preference.
// It denotes ONLY the production backup summary; no arbitrary tool or environment arguments.
export const DOT_PROVIDER = 'chatgpt-dot';
export const DOT_DEF = 'chatgpt-dot-backup-summary';
export const DOT_TYPE = 'ops-origin-backup-summary';
export const DOT_SECONDS = 900;
export function dotLaneAdmits(provider: string | undefined, def: { id: string; provider: string; enabled: boolean; maxInstances: number } | undefined,
  taskType: string | undefined, explicitProject: string | undefined, review: boolean): boolean {
  if (provider !== DOT_PROVIDER) return taskType !== DOT_TYPE;
  return !review && taskType === DOT_TYPE && explicitProject === 'surreal_ck' && def?.id === DOT_DEF &&
    def.provider === DOT_PROVIDER && def.enabled === true && def.maxInstances === 1;
}

// Ordinary routes only govern creation. D64 is explicitly switchable even for
// existing work. Require one exact, enabled, unchained, non-code route; NONE is closed.
export const DOT_ROUTE_OPEN_SQL = `(array::len((SELECT VALUE id FROM route:⟨${DOT_TYPE}⟩
  WHERE enabled = true AND executor_role = 'engineering' AND reviewer_role = 'owner'
    AND code = false AND hold = false AND next = NONE)) = 1)`;
