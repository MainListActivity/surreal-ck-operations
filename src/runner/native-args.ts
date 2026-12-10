/**
 * 员工会话的启动参数：原生 CLI 的参数（nativeArgs）与无人值守模式。纯函数、不引入任何 Node 模块，
 * 执行端（native.ts、paseo.ts）与老板端页面（员工定义的启动命令预览）共用这一份，预览与实际启动不会走样。
 */

/** 云端员工通道：本地桥接进程把回合转交给供应商云端 agent（Codex Cloud、Devin Cloud、Jules）。 */
// 通道桥接进程（bun main.ts 启动）：云端三家 + warp 本地 agent + grok-bot / muse-web 网页 agent，事件形状相同（system → lane_status → result）。
/** 网页聊天员工通道（src/runner/grok-bot）：同一个桥接进程，按站点区分。 */
export const WEB_CHAT_PROVIDERS = ['grok-bot', 'muse-web', 'chatgpt-web', 'gemini-web'] as const;
export const LANE_PROVIDERS = ['codex-cloud', 'devin-cloud','chatgpt-dot', 'jules', 'warp', ...WEB_CHAT_PROVIDERS] as const;
export type LaneProvider = (typeof LANE_PROVIDERS)[number];
export const isLaneProvider = (provider: string): provider is LaneProvider =>
  (LANE_PROVIDERS as readonly string[]).includes(provider);

export type NativeProvider = 'factory-droid' | 'claude' | 'codex' | LaneProvider;

/** 由执行端原生启动的 CLI；其余 provider（antigravity、devin、grok）经 Paseo 启动。 */
export const NATIVE_PROVIDERS: readonly NativeProvider[] = ['claude', 'factory-droid', 'codex', ...LANE_PROVIDERS];

export const isNativeProvider = (provider: string): provider is NativeProvider => (NATIVE_PROVIDERS as readonly string[]).includes(provider);

/** Paseo mode needed for unattended work; grok exposes no modes. 原生启动沿用同一模式。 */
export const UNATTENDED_MODE: Record<string, string | undefined> = { codex: 'full-access', claude: 'bypassPermissions', devin: 'bypass', 'factory-droid': 'auto-high', 'factory-paseo': 'auto-high', 'devin-paseo': 'bypass' };

/** CLI 参数来自原生非交互入口，不经 ACP，不把 prompt 放在进程参数中。 */
export function nativeArgs(s: { provider: NativeProvider; nativeSessionId?: string; model: string; thinking?: string; mode?: string;
  /** 本机公司工具 MCP（`sck mcp` stdio 服务器）的 sck 绝对路径；不配置则不注入。 */
  companyMcp?: { command: string } }): string[] {
  const mcp = s.companyMcp?.command;
  // 云端通道：桥接进程参数（云端任务凭任务 ID 续接，逻辑会话 ID 只标会话）。
  if (isLaneProvider(s.provider)) return [
    ...(s.nativeSessionId ? ['--resume', s.nativeSessionId] : []),
    ...(s.model && s.model !== 'default' ? ['--model', s.model] : [])];
  const model = s.model ? ['--model', s.model] : [];
  // factory-droid 本期不注入公司工具 MCP（其单进程 MCP 配置方式未核实）；droid 员工仍用 sck CLI。
  if (s.provider === 'factory-droid') return ['exec', '--output-format', 'stream-json', ...model,
    ...(s.mode === 'auto-high' ? ['--auto', 'high'] : []),
    ...(s.thinking ? ['--reasoning-effort', s.thinking] : []),
    ...(s.nativeSessionId ? ['--session-id', s.nativeSessionId] : [])];
  // claude 的 --mcp-config 是变长参数，必须紧跟在 -p 后面、下一个 -- 参数之前。不写 env：
  // claude 会把完整进程环境传给 stdio MCP 子进程，comm key 不进 argv。
  if (s.provider === 'claude') return ['-p',
    ...(mcp ? ['--mcp-config', JSON.stringify({ mcpServers: { 'sck-company': { command: mcp, args: ['mcp'] } } })] : []),
    '--output-format', 'stream-json', '--verbose', ...model,
    ...(s.thinking ? ['--effort', s.thinking] : []),
    ...(s.mode === 'bypassPermissions' ? ['--permission-mode', 'bypassPermissions'] : []),
    ...(s.nativeSessionId ? ['--resume', s.nativeSessionId] : [])];
  return ['exec', ...(s.nativeSessionId ? ['resume', s.nativeSessionId] : []), '--json', '--skip-git-repo-check', ...model,
    ...(s.thinking ? ['-c', `model_reasoning_effort=${JSON.stringify(s.thinking)}`] : []),
    // 无人值守权限由外层员工沙箱承担，沿用已授权的 full-access 模式。
    ...(s.mode === 'full-access' ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
    // codex 的 -c 值按 TOML 解析：路径带空格（Application Support）时用 JSON.stringify 转成 TOML 字符串。
    // env_vars 只透传 comm 与路径变量，凭证本体仍只在 sidecar 进程里。
    ...(mcp ? [
      '-c', `mcp_servers.sck-company.command=${JSON.stringify(mcp)}`,
      '-c', 'mcp_servers.sck-company.args=["mcp"]',
      '-c', 'mcp_servers.sck-company.env_vars=["SCK_COMM_DIR","SCK_COMM_KEY","SCK_SCRATCH_DIR","SCK_SERVICE_HOME"]',
    ] : []),
    '-'];
}

/** 原生 CLI 的可执行文件名（执行端配置里是绝对路径，经员工沙箱脚本启动）。 */
const NATIVE_BINARY: Record<NativeProvider, string> = { claude: 'claude', 'factory-droid': 'droid', codex: 'codex',
  'codex-cloud': 'bun', 'devin-cloud': 'bun', 'chatgpt-dot': 'bun', jules: 'bun', warp: 'bun', 'grok-bot': 'bun', 'muse-web': 'bun', 'chatgpt-web': 'bun', 'gemini-web': 'bun' };

export interface LaunchPreview {
  /** native：执行端经员工沙箱直接启动这条命令；paseo：交给 Paseo 按 provider 启动，没有可预览的命令行。 */
  via: 'native' | 'paseo';
  /** native 时为实际参数（可执行文件名 + nativeArgs），paseo 时为空。 */
  argv: string[];
}

/** 员工定义新开会话时的启动命令（首轮，没有续接的会话编号）。`auto:<family>` 模型在派工时才解析成具体型号，这里原样显示。 */
export function launchPreview(def: { provider: string; model: string; thinking?: string }): LaunchPreview {
  if (!isNativeProvider(def.provider)) return { via: 'paseo', argv: [] };
  if (isLaneProvider(def.provider)) return {
    via: 'native',
    argv: ['bun', def.provider === 'warp' ? 'src/runner/warp/main.ts' : (WEB_CHAT_PROVIDERS as readonly string[]).includes(def.provider) ? 'src/runner/grok-bot/main.ts' : 'src/runner/cloud-lane/main.ts', def.provider,
      ...nativeArgs({ provider: def.provider, model: def.model, thinking: def.thinking || undefined, mode: UNATTENDED_MODE[def.provider] })],
  };
  return {
    via: 'native',
    argv: [NATIVE_BINARY[def.provider], ...nativeArgs({ provider: def.provider, model: def.model, thinking: def.thinking || undefined, mode: UNATTENDED_MODE[def.provider] })],
  };
}
