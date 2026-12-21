import { z } from 'zod';
import { hostIO } from './host-io.ts';
import { CompanyError } from './core-errors.ts';
export const releaseNotesSchema = z.object({
  version:z.string().max(32).regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
  title:z.string().min(2).max(100),
  changes:z.array(z.string().min(2).max(240)).min(1).max(10),
  impact:z.array(z.string().min(2).max(240)).min(1).max(8),
  migration:z.string().min(2).max(400),
  rollback:z.string().min(2).max(400),
}).strict().refine(v=>Buffer.byteLength(JSON.stringify(v))<=5000,'Release notes exceed 5000 bytes');
export type ReleaseNotes = z.infer<typeof releaseNotesSchema>;
export function compareRelease(a:string,b:string):number {
 const aa=a.split('.').map(BigInt),bb=b.split('.').map(BigInt);
 for(let i=0;i<3;i++)if(aa[i]!==bb[i])return aa[i]!>bb[i]!?1:-1;
 return 0;
}
/**
 * The schema a target version must have reached before it may be recorded as verified.
 *
 * A version only carries the requirements of the releases up to it: an older target keeps the older
 * minimum, so upgrading (or rolling back) to a historical version is not forced through a newer schema.
 * Each entry names the schema marker and the tables that must exist in the running database.
 */
export interface ReleaseSchemaRequirement { version: string; schema: number; tables: string[] }
/** The three tables schema 049 creates (removed again by schema 052). */
export const RECOVERY_READ_TABLES = ['recovery_read_grant', 'recovery_read_chain', 'recovery_read_call'] as const;
/** The oldest schema marker any release may be verified against. */
export const LEGACY_SCHEMA_MINIMUM = 41;
export const RELEASE_SCHEMA_REQUIREMENTS: ReleaseSchemaRequirement[] = [
  { version: '0.3.76', schema: 49, tables: [] },
  { version: '0.3.77', schema: 50, tables: [] },
  { version: '0.3.78', schema: 51, tables: ['outbound_message'] },
  { version: '0.3.79', schema: 52, tables: ['route'] },
  { version: '0.3.80', schema: 52, tables: [] },
  { version: '0.3.81', schema: 53, tables: ['lane_note'] },
  { version: '0.3.82', schema: 53, tables: [] },
  { version: '0.3.83', schema: 53, tables: [] },
  { version: '0.3.84', schema: 53, tables: [] },
  { version: '0.3.85', schema: 53, tables: [] },
  { version: '0.3.86', schema: 53, tables: [] },
  { version: '0.3.87', schema: 53, tables: [] },
  { version: '0.3.88', schema: 53, tables: [] },
  { version: '0.3.89', schema: 53, tables: [] },
  { version: '0.3.90', schema: 53, tables: [] },
  { version: '0.4.0', schema: 58, tables: ['protected_command', 'agent_policy', 'ops_audit', 'runner_heartbeat', 'ops_job', 'agent_identity', 'note_consolidation'] },
  { version: '0.4.1', schema: 58, tables: [] },
  { version: '0.4.2', schema: 59, tables: [] },
  { version: '0.4.3', schema: 59, tables: [] },
  { version: '0.5.0', schema: 60, tables: [] },
  { version: '0.6.0', schema: 61, tables: ['node_release', 'node_rollback'] },
  { version: '0.6.1', schema: 61, tables: [] },
  { version: '0.7.0', schema: 61, tables: [] },
  { version: '0.7.1', schema: 62, tables: [] },
  { version: '0.8.0', schema: 62, tables: [] },
  { version: '0.9.0', schema: 63, tables: ['product_iteration', 'product_feedback', 'product_feedback_rate', 'product_requirement', 'requirement_approval', 'requirement_plan', 'requirement_execution', 'requirement_release_approval'] },
  { version: '0.9.1', schema: 63, tables: [] },
  { version: '0.10.0', schema: 64, tables: ['task', 'outbound_message', 'route'] },
  { version: '0.10.1', schema: 64, tables: ['task', 'outbound_message', 'route'] },
  { version: '0.10.2', schema: 64, tables: ['task', 'outbound_message', 'route'] },
  { version: '0.11.0', schema: 64, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta'] },
  { version: '0.11.1', schema: 64, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta'] },
  { version: '0.11.2', schema: 64, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta'] },
  { version: '0.11.3', schema: 64, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta'] },
  { version: '0.11.4', schema: 65, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt'] },
  { version: '0.11.5', schema: 65, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt'] },
  { version: '0.11.6', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.7', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.8', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.9', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.10', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.11', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.12', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.13', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.14', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.15', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.16', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.17', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.18', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.19', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.20', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.21', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.22', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.23', schema: 66, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity'] },
  { version: '0.11.24', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.12.0', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.12.1', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.12.2', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.12.3', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.12.4', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.0', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.1', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.2', schema: 67, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.3', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.4', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.5', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.6', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.7', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.8', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.9', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.10', schema: 68, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.11', schema: 69, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.12', schema: 69, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation'] },
  { version: '0.13.13', schema: 70, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis'] },
  { version: '0.13.14', schema: 71, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis'] },
  { version: '0.13.15', schema: 71, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis'] },
  { version: '0.13.16', schema: 71, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis'] },
  { version: '0.13.17', schema: 71, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis'] },
  { version: '0.13.18', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.19', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.20', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.21', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.22', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.23', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.24', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.25', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.27', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.28', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.31', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.33', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.41', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.49', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.50', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.51', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.52', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.53', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.54', schema: 72, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message'] },
  { version: '0.13.55', schema: 73, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory'] },
  { version: '0.13.56', schema: 73, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory'] },
{ version: '0.13.57', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.58', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
// 本卡不新增表；在 0.13.58（schema 074）之上升到 0.13.59，保留 fault_recovery_grant。
  { version: '0.13.59', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.60', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.61', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.62', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡新增测试夹具入口，不新增表；沿用 schema 074。
  { version: '0.13.63', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡修复测试夹具期限/撤权/代际/读取，不新增表；沿用 schema 074。
  { version: '0.13.64', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡修同阶段重试门禁，不新增表；沿用 schema 074。
  { version: '0.13.65', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡让阶段期限覆盖授权复查，并按写事实区分确定性拒绝与结果不明；不新增表，沿用 schema 074。
  { version: '0.13.66', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡加公司服务全景登记与实机核对，不新增表，沿用 schema 074。
  { version: '0.13.67', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本卡把 VPS 核对改读 Caddy 管理接口并补登首轮实机发现的服务，不新增表，沿用 schema 074。
  { version: '0.13.68', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 显式领域复用不新增表，只在 SCHEMALESS 的 employee 上按需写会话域/项目与交班字段；沿用 schema 074。
  { version: '0.13.69', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 公司 MCP 只读工具不新增表：主体登记写在 SCHEMALESS 的 company_meta 上；沿用 schema 074。
  { version: '0.13.70', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.71', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.72', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 公司 MCP 第二期不新增表：任务结论与预算计数写在 SCHEMALESS 的 task 行内；沿用 schema 074。
  { version: '0.13.73', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 本机公司工具与 Devin 只读收尾不新增表；沿用 schema 074。
  { version: '0.13.74', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 只读工程任务派工草稿文案修复，不新增表；沿用 schema 074。
  { version: '0.13.75', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 原生执行端公司工具注入不新增表；沿用 schema 074。
  { version: '0.13.76', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 判读器收尾保留答复原文，不新增表；沿用 schema 074。
  { version: '0.13.77', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // MCP company_ops 白名单扩充只读工具，不新增表；沿用 schema 074。
  { version: '0.13.78', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // Devin 中继环路修复不新增表；沿用 schema 074。
  { version: '0.13.79', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // SurrealDB 4.0.1 对齐只改文档与登记，沿用 schema 074。
  { version: '0.13.83', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.84', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.85', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 接入本机受控 OCI CLI 代理 ops_oci，不新增表；沿用 schema 074。
  { version: '0.13.86', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // OCI 凭据迁入 sck-vault 钥匙串硬隔离，不新增表；沿用 schema 074。
  { version: '0.13.87', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 修复公开反馈转发流读取并登记 SurrealDB 每日离站备份定时器，不新增表；沿用 schema 074。
  { version: '0.13.88', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 供应商认证失效/不可用与额度耗尽自动熔断分流，不新增表；沿用 schema 074。
  { version: '0.13.89', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 老板端直连 SurrealDB 性能优化与 def.ensure 修复，不新增表；沿用 schema 074。
  { version: '0.13.90', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 老板端独立写通道、关闭 query_stream 并消除心跳与历史任务大读风暴，不新增表；沿用 schema 074。
  { version: '0.13.91', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // 老板端弱网保活（pong 超时 10s → 60s），不新增表；沿用 schema 074。
  { version: '0.13.92', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.93', schema: 75, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential'] },
  { version: '0.13.94', schema: 76, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay'] },
  { version: '0.13.95', schema: 76, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay'] },
  { version: '0.13.96', schema: 76, tables: ['task', 'ops_job', 'ops_audit'] },
  // 反馈整理失败告警只放宽 ops_alert 来源枚举，不新增表；schema 077。
  { version: '0.13.97', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay'] },
  { version: '0.13.98', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  // magpie 推理模型适配不新增表、无 schema 变更；沿用 schema 077。
  { version: '0.13.99', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  // 主模型超时回退只加 schemaless 附加字段，无 schema 变更；沿用 schema 077。
  { version: '0.13.100', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.101', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.102', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.103', schema: 77, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.104', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.105', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.106', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.107', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.108', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.109', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.110', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.111', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.112', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  { version: '0.13.113', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit'] },
  // 协调席事实进度、交接与解阻复盘只在既有 company_meta 与 audit 表新增记录，不新增表；沿用 schema 078。
  { version: '0.13.114', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.115', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  // 协调席进展由事实派生、老板视图明示范围、席位按签发主体隔离；只改投影与老板页，不新增表，沿用 schema 078。
  { version: '0.13.116', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.117', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  // 协调 CLI 时间归一化与协调身份裁决：只读既有表并写既有 audit，不新增表，沿用 schema 078。
  { version: '0.13.118', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  // 交卷回执三态与围栏内暂存只写既有 audit 表并只读投影，不新增表，沿用 schema 078。
  { version: '0.13.119', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  // 原生轮次按真实工具完成续租、催办只在能送达时才算送达：只改调度器判定与执行端遥测，不新增表，沿用 schema 078。
  { version: '0.13.120', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  // 版本 bump 仅用于发布后续补丁，沿用 schema 078。
  { version: '0.13.121', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.122', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.123', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.124', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.125', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.126', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.127', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.128', schema: 78, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant', 'ops_alert', 'ops_alert_writer_credential', 'product_feedback', 'product_trial_replay', 'employee', 'employee_def', 'ops_job', 'ops_audit', 'audit'] },
  { version: '0.13.82', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  { version: '0.13.81', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
  // MCP 受阻收尾补 awaitingOwner 不新增表；沿用 schema 074。
  { version: '0.13.80', schema: 74, tables: ['task', 'outbound_message', 'route', 'runner_heartbeat', 'company_meta', 'dispatch_attempt', 'dispatch_recovery_approval', 'dispatch_recovery_receipt', 'agent_activity', 'reply_translation', 'turn_analysis', 'planned_message', 'owner_style_memory', 'fault_recovery_grant'] },
];
/** The requirement that applies to a target version: the newest one that is not newer than the target. */
export function schemaRequirementFor(version: string): { schema: number; tables: string[] } {
  let chosen: ReleaseSchemaRequirement | undefined;
  for (const requirement of RELEASE_SCHEMA_REQUIREMENTS) {
    if (compareRelease(requirement.version, version) > 0) continue;
    if (!chosen || compareRelease(requirement.version, chosen.version) > 0) chosen = requirement;
  }
  return chosen ? { schema: chosen.schema, tables: [...chosen.tables] } : { schema: LEGACY_SCHEMA_MINIMUM, tables: [] };
}
export async function git(repo:string,args:string[]):Promise<string>{
 const host=hostIO();
 try{
  const result=await host.proc.run('git',['-C',repo,...args],{timeoutMs:30_000,maxBytes:128_000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
  if(result.code!==0)throw new Error('git exited with a failure code');
  return result.stdout.trim();
 }
 catch{throw new CompanyError('invalid','版本校验失败：目标必须已合入 origin/main，且可从本机仓库读取');}
}
