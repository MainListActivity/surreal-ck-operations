/** Shared Worker/UI-safe projection; never return arbitrary external error text. */
export const WAKE_OUTCOMES=['sent','busy_generating','busy_user_control','space_not_found','tab_not_found','bridge_unavailable','failed'] as const;
export type WakeStatus=typeof WAKE_OUTCOMES[number];
export interface WakeResult {status:WakeStatus;at:string;reason?:string}
const FAILURES=['wake_deadline','wake_authorization_changed','wake_wait_timeout','wake_execution_refused','wake_job_invalid'] as const;
/** Exact enum only: never project a DB/adapter message or its substrings. */
export function wakeErrorReason(err:unknown):string|undefined {
  const reason=err instanceof Error?err.message:undefined;
  return FAILURES.some(s=>s===reason)?reason:undefined;
}
const WAKE_REASONS=new Set<string>([...FAILURES,'authorization_changed','deadline','invalid','duplicate','runner_mismatch','channel_changed','not_configured','bridge_unavailable','upstream_refused','unavailable','webhook_destination_refused','webhook_secret_unavailable','timeout','invalid_binding','expired','already_in_use','not_unique','draft_present','editor_unavailable','target_changed','send_disabled','delivery_unconfirmed','runner_unavailable','release_unconfirmed']);
export function safeWakeResult(raw:unknown):WakeResult{
  const row=raw&&typeof raw==='object'?raw as Record<string,unknown>:{};
  const status=WAKE_OUTCOMES.includes(row.status as WakeStatus)?row.status as WakeStatus:'failed';
  const at=typeof row.at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.at)&&Number.isFinite(Date.parse(row.at))?row.at:new Date().toISOString();
  const reason=typeof row.reason==='string'&&WAKE_REASONS.has(row.reason)?row.reason:undefined;
  return {status,at,...(reason?{reason}:{})};
}
