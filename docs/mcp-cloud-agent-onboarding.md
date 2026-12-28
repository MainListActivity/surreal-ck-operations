# v0.13.158 云 Agent OAuth 入职与会话治理
唯一 MCP 地址：`https://company.maplayer.top/api/mcp`。规范 protected-resource metadata 公开 openid、company.work、company.self_upgrade、product.iterate、product.ops；旧 OAuth 连接仍按公司旧 scope 工作，不获得新工具。三个历史 OAuth 场景别名仍可解析，但入职客户端应连接规范地址。

老板命令同时适用云端 POST /api/cmd（{command,input}）和本机 `sck owner <command> '<JSON>'`：
- `mcp.agent.onboard` 输入 `{"identityKey":"qa-cloud-unique","label":"隔离云 QA","scope":"product.iterate","projects":["iteration_verify"],"roles":["engineering","qa"],"codeProjects":[]}`。项目必须已登记；代码项目必须是授权项目子集且明确给出工程/QA 岗位。运维场景不能获得代码权。重复同身份、同权限仅重发登录链接；任何现有或停用主体/授权冲突拒绝。只对 ma_hono 确认的无密码合成 Agent 预绑定；无需手动 mcp.principal.set。浏览器打开唯一 10 分钟单次链接，在 auth.maplayer.top 建立会话，然后通过规范 MCP 地址启动 OAuth。链接仅直接回执，不复制到任务、日志或截图。
- `mcp.session.list` 输入 `{}` 或 `{"sub":"<已入职云Agent主体>"}`，列出登记的云 Agent 活跃父会话，响应最多200条且不含任何密码、访问/刷新凭据、会话密钥、邮箱。普通历史人类及未入职旧连接不在此专用目录，原 OAuth 不受影响。
- `mcp.session.revoke` 输入 `{"sessionId":"<列表会话ID>"}` 或 `{"sub":"<已入职云Agent主体>"}`，拒绝两个同时指定。联动 ma_hono 撤销访问+刷新凭据、待消费登录链接；仅上游成功后确认。MCP 每次新场景请求在线校验（无肯定缓存、上游失败拒绝），从 ma_hono 受信签发台账 introspection 返回的 session_id 关联精确会话；已入职主体无可信 session_id 拒绝。先持久登记目标撤销屏障，再请求上游：失败/超时保持该会话 401（其它同主体会话不受影响），同目标重试；全主体撤销只在上游确认后解除 pending，单会话保留撤销墓碑。列表用 localAccessBlocked 标识上游活跃但本地待撤销会话。已入职主体不能用旧 scope 或扩大场景；独立云 Agent 不继承共享员工 provider 和租约，company_landscape 仅投影明确授权项目。IdP 90 天刷新期限由 ma_hono 管理。
- `/api/mcp/g/*` 退役，始终 410；原 `mcp.grant.*` 返回 404。保留历史哈希和审计，不认证静态授权；不提供启用回退开关。

部署顺序：先部署 ma_hono 管理范围内的可信 session_id introspection 契约，后部署 Operations .158；否则新入职主体按策略 401（不降级）。云端复用既有服务端 `IDP_ISSUER`、`IDP_TENANT_ID`、`IDP_ADMIN_TOKEN` 与 gateway confidential client；ma_hono 管理凭据最小权限 user.provision/user.write/user.read，接入固定公司租户。本机老板 CLI 由本机 owner HTTP 服务执行相同合同；非空 `IDP_TENANT_ID` 显式配置（含 `private/company-db.env`）优先；未设置时自动复用服务目录 `private/cloud/tenant-id`（0600 普通 UUID 文件），原 `IDP_ISSUER` 保持；本机老板安全配置 `private/cloud/idp-admin-token`（普通文件、0600）。不得将管理凭据传到员工环境或聊天；缺配置返回 not_configured，绝不使用老板浏览器凭据兜底。

生产验收：合成身份入职，保存仅脱敏 sub/场景；独立浏览器消费一次并验证 OAuth 工具矩阵、授权项目外拒绝，重放链接失败；列表确认会话；按 sessionId 吊销后相同 MCP 会话下一请求 401，尝试刷新亦被 IdP 拒绝；再次入职同权限取得新会话并按 sub 吊销清理；复测旧 company.work、静态 URL 410、旧签发命令 404、审计/本机日志不含单次码。不公开登录 URL 或凭据。生产保留证据仅状态、非秘密 ID 和计数。
