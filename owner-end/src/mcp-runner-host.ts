/**
 * Bun 业务入口（server.ts）注入 MCP 真实执行器；Worker 不调用 install，保持 fail-closed。
 * 与 installNodeHost 同模式：模块级登记，worker.fetch 组装 McpDeps 时读取。
 */
import type { OAuthIncidentRunner } from '../../src/mcp-oauth-incident.ts';
import type { CloudDiagnoseRunner,CloudAssetExecRunner } from '../../src/mcp-cloud-diagnose.ts';
import type { DeviceVerifyRunner } from '../../src/mcp-device-verify.ts';
import type { VerifyAuthTicketRunner } from '../../src/mcp-verify-auth-ticket.ts';

export interface InstalledMcpRunners {
  eventsHost?:import('./mcp-events-host.ts').McpEventsHost;
  executorWake?:import('../../src/mcp-bound-jobs.ts').ExecutorWakeRunner;
  verifyAuthTicket?: VerifyAuthTicketRunner;
  cloudDiagnose?: CloudDiagnoseRunner;
  cloudAssetExec?: CloudAssetExecRunner;
  oauthIncident?: OAuthIncidentRunner;
  deviceVerify?: DeviceVerifyRunner;
  reportStore?: import('../../src/r2-report-store.ts').ReportStore;
}

let installed: InstalledMcpRunners = {};

export function installMcpRunners(runners: InstalledMcpRunners): void {
  installed = { ...runners };
}

export function mcpRunnersOf(): InstalledMcpRunners {
  return installed;
}
