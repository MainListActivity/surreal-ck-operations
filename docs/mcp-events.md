# 公司协同事件：阶段一

本版本仅建立新事件通道，原有 runner_web_bridge 暂时保留。未真实验证 ChatGPT 订阅回调前，不应退役旧桥。

## 协议
统一受保护资源 /api/mcp（场景别名沿用既有鉴权）。旧 MCP 由 1.x SDK 处理 initialize 及既有工具，旧 webhook profile 使用顶层 events 能力、旧回调错误码。MCP 2026-07-28 由 @modelcontextprotocol/server 2.6.0 的 per-request HTTP handler 处理 server/discover、工具和扩展，声明 io.modelcontextprotocol/events；兼容 discovery 另附顶层 events 能力。

现代协议默认 SEP-3415 Final。仅当请求显式在客户端 capabilities 中声明顶层 events 且没有 Final 扩展声明，才选择现代 draft profile；不能从客户端名称、User-Agent 或缺少可选声明推断 ChatGPT。两种 profile 共享授权和事件日志，但 webhook 消息 ID、callback error code、缺失订阅的取消行为和结果外层分别遵守相应协议。Final 在活跃订阅遇到保留窗口缺口时先发送签名 gap 控制信封；draft 仅在刷新结果使用 truncated。Final 规范另定义 terminated 信封；本项目撤销/失权后必须即时停止旧回调，因此此阶段不向已失权主体投递终止信封，等待协调者裁定并非已验收项。现代客户端没有明确 profile 时，两份规范本身没有可用于可靠判别的字段，不能将这类真实 ChatGPT 行为视为已验证。

- [SEP-3415 Final](https://modelcontextprotocol.io/seps/3415-events-extension)
- [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

dual.task.available 的过滤参数仅为获准项目和可选泳道。事件只含 taskId、version、project、eventKind、可选 lane、at；正文必须由执行者调用 work_next(claim=true) 领取。Poll 使用不透明受绑定的 cursor、maxEvents，null 从当前水位开始；不领取任务、不续租。日志每租户有界保留。Webhook 支持有界 TTL、取消订阅、回放和去重。换密钥时遵循 SDK 2.6 的 300000ms 双签宽限且不超过订阅授权有效期；同一主体、URL、会话、权限修订和密钥的成功验证缓存最长 1 小时且不超过原验证授权有效期，同时限制验证请求洪泛；密封值由云端已有高熵代理密钥独立派生的 AES-GCM 子键保护，密钥轮换不会向数据库或日志暴露订阅秘密。

派工提交后优先尝试匹配的活跃 Events 订阅；匹配项投递失败不回滚或绕回旧桥。无活跃匹配时才使用原有允许的桥。静态 wakeChannel:webhook 由 VPS 直接使用许可配置投递，宿主侧仅保留既有 runner_web_bridge 路径。若原静态配置引用了授权头秘密，VPS 必须经老板授权具备对应的 SCK_WAKE_WEBHOOK_AUTH_<REF> 配置；缺失即 fail-closed，不向 Mac 取密钥或回退 Mac 投递。

## 验证顺序（仅合成隔离主体）
1. 确认生产 VPS、Worker、Mac 自然排空升级到同一版本和完整 SHA。
2. 使用授权最小项目的合成执行者在 canonical endpoint 测旧 initialize、现代 server/discover（规范请求头及 per-request 元数据）、events/list、Final events/poll；同时核验角色/项目拒绝、旧 tools/list/tools/call。
3. 在 ChatGPT 自定义 MCP 插件页面重新扫描事件与工具。确认连接器真实列出 dual.task.available。使用专用云会话明确订阅隔离项目，要求收到事件时经 work_next(claim=true) 领取。
4. 确认服务端收到真实 events/subscribe、成功验证公网回调挑战并登记有限 TTL，检查使用的实际 wire profile。发一条隔离测试指令，确认真实签名 Webhook 被接收、触发云会话、经 work_next 读取正文且旧 bridge 无调用。不要在真实员工或现有会话上试验。
5. 测取消、超期及撤销后停止投递。清理合成主体、会话及回调。只有以上全部实证后才开始阶段二清理旧桥。

报告、日志、审计、截图不得包含任何回调地址秘密、签名密钥、凭据、原始 HTTP 请求头或响应正文中的秘密。现有插件普通工具接口不会暴露 raw JSON-RPC 事件方法；需独立受授权合成测试客户端，不能把工具列表刷新或本地 fixture 替代生产订阅验收。
