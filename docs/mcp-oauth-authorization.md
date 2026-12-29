# 公司 MCP OAuth resource discovery 与可信授权回执合同（v0.13.148）

本文件记录 v0.13.148 在 `surreal-ck-operations` 本仓落地的 OAuth 受保护资源发现、精确 audience 校验与可信授权回执后端合同，并给出 `ma-auth` / `ma_hono` 需要的最小外部配置与拟新增签发合同。**外部仓库未修改，外部配置与真实线上签发未做**；下文明确区分「已确认事实」「本仓已实现」与「拟新增合同 / 待确认项」。

## 1. 受保护资源标识与 discovery（本仓已实现）

| 路径 | 资源标识（`resource` / 令牌精确 `aud`） | `scopes_supported` | `WWW-Authenticate` 的 `resource_metadata` |
|---|---|---|---|
| `/api/mcp`（规范端点） | `<origin>/api/mcp` | `["openid", "company.work"]`（与 v0.13.147 相同） | `<origin>/.well-known/oauth-protected-resource/api/mcp`（标准路径） |
| `/api/mcp/self-upgrade` | `<origin>/api/mcp/self-upgrade` | `["company.self_upgrade"]`（精确单值） | `<origin>/.well-known/oauth-protected-resource/api/mcp/self-upgrade` |
| `/api/mcp/product-dev` | `<origin>/api/mcp/product-dev` | `["product.iterate"]`（精确单值） | `<origin>/.well-known/oauth-protected-resource/api/mcp/product-dev` |
| `/api/mcp/product-ops` | `<origin>/api/mcp/product-ops` | `["product.ops"]`（精确单值） | `<origin>/.well-known/oauth-protected-resource/api/mcp/product-ops` |

- 三个别名按 RFC 9728 路径插入标准公开 metadata：`GET /.well-known/oauth-protected-resource/api/mcp/<alias>` 返回 200 JSON：
  `{ resource, issuer, authorization_servers: [IDP_ISSUER], scopes_supported: [单值场景 scope], bearer_methods_supported: ["header"] }`。`issuer` 与 `authorization_servers[0]` 均取部署配置 `IDP_ISSUER`，与真实 IdP 一致。
- 规范端点标准路径 `/.well-known/oauth-protected-resource/api/mcp`、既有 `/api/mcp/.well-known/oauth-protected-resource` 和根 `/.well-known/oauth-protected-resource` 均返回同一份既有 JSON（字段与值保持不变）。兼容嵌套写法 `/api/mcp/<alias>/.well-known/oauth-protected-resource` 也可达，但不在挑战头中宣告。
- 边缘与云端入口（`owner-end/src/edge.ts`、`server.ts`、`wrangler.jsonc`、`worker.ts`）保证未命中的 `/.well-known/*` 返回 JSON 404，不落入 SPA；其它静态路径行为不变。
- 令牌 `aud` 精确匹配：规范端点只接受单值字符串 `aud=<origin>/api/mcp`；别名只接受单值字符串 `aud=<origin>/api/mcp/<alias>`。不接受数组/多受众，不接受规范 aud 令牌调用别名，也不接受别名 aud 令牌调用规范端点（均 401，挑战头指向当前资源的 metadata URI）。
- 别名仍要求令牌自身携带对应场景 scope，否则 403（`WWW-Authenticate: Bearer error="insufficient_scope", scope="<required>", resource_metadata="<alias metadata>"`）。旧 `company.work` 令牌不能从别名获得新 scope；场景令牌在规范端点仍按 v0.13.147 的交集规则裁剪工具。
- 存量 token `aud` / 授权与既有 `company.work` 工具清单（18 项，含 `task_accept` 与 `coordination_*`，不含 `work_next`）保持原样；不强制重新授权。**相对 v0.13.147 的变化**：v0.13.147 的三个别名曾共享规范 aud；v0.13.148 起别名是独立资源，别名请求必须使用该别名的精确 aud。

## 2. 一次授权回执后端合同（本仓已实现）

入口：`POST /api/mcp/authorization`，Bearer 访问令牌为现有公司 MCP 令牌（支持规范端点或三个别名的精确 aud 与场景 scope），请求体 `{ "receipt": "<JWT>" }`。没有新权限工具、没有新表/迁移（沿用 schema 078，消费记录存放在既有 `company_meta:mcp_principals` 的 `receipts` 字段）。

### 2.1 访问令牌校验（在现有 `verifyMcpToken` 基础上）

- 既有 JWT 验签（`IDP_JWKS_URL`）、`iss=IDP_ISSUER`、精确单值 `aud`、`exp`/`nbf`、非空 `sub`、受支持 scope；另要求非空 `client_id`（按实际发行协议；`ma_hono` 访问令牌使用 `client_id` 字段，不使用 `azp`）。
- 令牌的 `aud` 必须是本 origin 下四个受支持资源之一；别名 aud 还必须自带对应场景 scope。仅 `company.work` 的旧令牌不能走一次授权路径（403），旧端点行为不受影响。
- 令牌的场景 scope 集合（`company.self_upgrade` / `product.iterate` / `product.ops` 的交集输入）必须与回执 `scope` 完全相等。

### 2.2 回执 JWT 字段与校验

回执由**同一可信发行方**（与访问令牌相同的 `issuer` 与 JWKS）签名；服务端用 `jwtVerify` 校验算法白名单、`iss`、`aud`、`exp`、`nbf`，再逐项校验：

| 字段 | 要求 |
|---|---|
| `receipt_type` | 精确等于 `company.mcp.authorization.v1` |
| `iss` | 等于配置 `IDP_ISSUER` |
| `aud` | 精确单值字符串，等于访问令牌 `aud`（规范或别名资源 URI） |
| `sub` | 等于访问令牌 `sub` |
| `client_id` | 等于访问令牌 `client_id`（不接受跨 client 回执） |
| `scope` | 只允许 `openid` 与三个场景 scope；去掉 `openid` 后必须与令牌场景 scope 集合完全相等 |
| `exp` / `iat` / `nbf` | `exp`、`iat` 为整数；`exp > now`；`iat <= now + 60s`；`0 < exp - iat <= 3600`；若带 `nbf` 则 `nbf <= now` |
| `jti` | 唯一回执标识，`[A-Za-z0-9_.:-]{1,128}`；已消费重放拒绝（存储于 `company_meta:mcp_principals.receipts`，写入时清理过期项、上限 500） |
| `approved_by` | 必须精确属于配置 `OWNER_SUBJECTS`（名单为空时 fail-closed 拒绝）；表示老板本人批准 |
| `approval_ref` | 老板批准记录标识，`[A-Za-z0-9_.:-]{1,200}`；与 `jti` 一同证明显式 owner 授权来源 |
| `providers` | 显式老板批准的主体 provider 数组，1..8 个合法 provider；拒绝保留项 `owner`、`admin`、`chatgpt-dot`；`company-coordinator` 必须是唯一 provider |
| `projects` / `tasks` / `roles` | 显式授权范围；元素 `[A-Za-z0-9_-]{1,128}`、去重、各 ≤100；`projects` 或 `tasks` 至少一个；`roles` 非空且必须属于既有 `ROLES`（因此不能含 `owner`/`admin`）；引用的 `projects` 必须在公司库存在 |
| `codeProjects` | 仅当回执**显式**给出且为 `projects` 子集，并且 `roles` 显式包含 `engineering` 与 `qa` 时才登记；绝不从 OAuth scope 推导 |

- 不信任普通 request/metadata/query/`requestedProjects`/`projects` 请求字段/裸 scope/未签名回执：请求体只读取 `receipt`，其它字段全部忽略。
- 不自动赋予 owner/admin、额外运维写权或 codeProjects；`providers`/`roles` 保留项与未知岗位直接拒绝。

### 2.3 响应与硬锁

- 无 `receipt`（缺失/空串）→ `202 { "status": "pending", "reason": "authorization_receipt_required" }`，不打开数据库、不创建主体或 grant、不返回任何授权/范围；未登记主体的 MCP 工具调用仍被既有 `principalOf` 拒绝。
- 回执无效/伪造/跨主体/跨 client/过期/范围越界/项目不存在 → `403` 通用错误，不回显令牌、回执原文或项目内容。
- 既有主体或 grant **显式停用/撤销**（`enabled !== true`）优先于任何新令牌或回执 → `403` 硬锁；不自动登记、不覆盖、不复活，旧回执重放也拒绝。
- 已消费 `jti` 重放 → `409 conflict`。既有启用中的主体或 grant 存在时，回执不能重复授权、覆盖或扩大范围 → `409 conflict`，原范围保持不变。
- 仅当主体与 grant 都不存在时，才在一个 SurrealDB 事务中原子登记：对 `company_meta:mcp_principals` 的 `principals` 与 `receipts` 做双快照 CAS、要求 grant 记录不存在、同时写入主体、协调 grant（`enabled=true`、`issuedBy="mcp.authorization.receipt"`）与已消费回执元数据。并发同主体/同回执只有一个成功，其余 `409`。缺少该原子/撤销契约时不会降级为自动授权。
- 成功响应 `200 { status: "authorized", registered: true, sub, resource, providers, scope: { projects, tasks, roles, codeProjects? } }`（只含本次回执自身批准范围）；响应与 `ops_audit` 均不含令牌、回执原文、回执签名或跨项目内容（审计只记 `mcp.authorization` 与通用原因）。
- 登记后现有令牌立即按既有 principal/grant 生效；不修改既有 `company.work` 主体、令牌语义、工具清单，不要求重新授权。

### 2.4 验证入口

- 单测：`cd owner-end && bun test tests/mcp-scopes.test.ts tests/mcp-authorization.test.ts tests/company-mcp.test.ts tests/edge.test.ts tests/server.test.ts`
- 真实隔离集成（公司 fork 隔离库 + 本地 JWKS + 实际 HTTP/MCP/OAuth 验签 + 合成签名回执/DB 数据）：`RUN_COORDINATION_FORK_TESTS=1 bun test owner-end/tests/mcp-scopes.fork.test.ts owner-end/tests/mcp-authorization.fork.test.ts`
- 生产验证边界：本任务不合并/发布；部署 v0.13.148 后可做无令牌别名 401/metadata 同路径验证。带新场景 scope 的真实外部签发与真实回执签发须等 `ma_hono` 配置完成，当前明确**待验**，不能用合成测试冒充线上完成。

## 3. 外部 IdP（ma-auth / ma_hono）已确认事实

以下来自本机 `~/IdeaProjects/ma_hono` 仓库（只读核对，main `772b7da` / 当前分支 `d001993` 一致部分），不是生产配置接口实测：

- **路由与 issuer**：`/authorize`、`/t/:tenant/authorize`、`/token`、`/t/:tenant/token`、`/connect/register`、`/t/:tenant/connect/register`、`/.well-known/openid-configuration`、`/t/:tenant/.well-known/openid-configuration`；公司租户 issuer 形如 `https://o.maplayer.top/t/company`。
- **受管 MCP 资源策略是单资源**：`AppOptions` 有 `mcpResource?: string` 与 `mcpScopes?: string[]`；`createManagedResourcePolicy` 只接受一个 `resource` 与一组 `scopes`（默认 `content.read` 等运营 MCP scopes）；`src/index.ts` 当前硬编码 `mcpResource: https://l.<rootDomain>/api/ops/mcp`。**已确认代码里没有公司 MCP 的规范/三别名资源，也没有 `company.work` / 三个场景 scope。**
- **`validateResourceRequest` 已确认行为**（`src/domain/oidc/resource-policy.ts`）：
  - 请求带 `resource`：必须精确等于唯一 `policy.resource`；`client.access_token_audience` 必须等于 `policy.resource`；scope 必须在 `["openid", ...policy.scopes]` 且（若 `client.allowed_scopes` 非空）非 `openid` scope 必须在 `client.allowed_scopes` 内；否则 `invalid_scope`。
  - 请求不带 `resource`：仅当 `client.access_token_audience` 不等于 `policy.resource` 时通过；此时不做 `policy.scopes` / `client.allowed_scopes` 校验，令牌 `aud = client.access_token_audience ?? client_id`。**公司 MCP 不应走这条无 resource 分支**（会绕过 scope allowlist 且不满足 discovery 的 resource 参数合同）。
- **客户端字段**：`oidc_clients` 有 `allowed_scopes`（JSON `string[] | null`）、`access_token_audience`（`text | null`）、`consent_policy`、`client_profile`、`grant_types`、`redirect_uris` 等；一个 client 只有一个 `access_token_audience`。
- **访问令牌声明**：`buildAccessTokenClaims` 产出 `iss, sub, aud, client_id, iat, exp, jti, scope`（另可叠加 `client_access_token_claims` 的 fixed/user_field/hook 自定义声明）；**没有 `azp`**。本仓回执合同按实际协议使用 `client_id`。
- **discovery**：IdP 的 openid-configuration 的 `scopes_supported` 为 `["openid"]` 或 `["openid", ...policy.scopes]`，另带 `mcp_resource`（单值）；`resource_indicators_supported` / `resource_parameter_supported` 在配置受管资源时为 true。
- **`/authorize` 项目选择与同意**：`consent_challenges` 记录 `clientId/scope/resource/...`，同意页只列出请求的 scope；`trust_level=first_party_trusted` 且 `consent_policy=skip` 的客户端自动同意。**已确认代码中没有「老板已授权项目列表」来源、项目选择 UI 或授权回执签发端点**；任何 `projects`/`requestedProjects` 都只是客户端请求参数，不能作为授权依据。

## 4. 外部 IdP 最小配置与拟新增合同（未实施、待确认）

### 4.1 资源与 scope allowlist（拟新增）

需要 `ma_hono` 从单资源策略扩展为按精确 `resource` 查表（保留原单资源配置的兼容行为）：

| `resource`（精确字符串） | 允许 scope |
|---|---|
| `https://company.maplayer.top/api/mcp` | `company.work`（旧，保持）；可选追加三个场景 scope 以允许规范端点签发，不影响本仓已接受场景 scope 的既有行为 |
| `https://company.maplayer.top/api/mcp/self-upgrade` | `company.self_upgrade`（仅此单值） |
| `https://company.maplayer.top/api/mcp/product-dev` | `product.iterate`（仅此单值） |
| `https://company.maplayer.top/api/mcp/product-ops` | `product.ops`（仅此单值） |

- 拟新增字段/行为（名称待 `ma_hono` 确认）：把 `mcpResource/mcpScopes` 扩为 `mcpResources: Array<{ resource: string; scopes: string[] }>` 或等价映射；`validateResourceRequest` 按请求 `resource` 精确查表，继续要求 `client.access_token_audience === resource` 且 scope ⊆ 该资源 allowlist ∩ `client.allowed_scopes`；对受管客户端必须带 `resource`，拒绝未知 resource/scope（`invalid_scope`），不得回退到无 resource 分支。issuer 的 `/.well-known/openid-configuration` 同步公布全部受管资源/scope 与 `resource_parameter_supported: true`。
- 客户端：在现有单 `access_token_audience` 字段下，最小做法是为每个别名建独立 client（`access_token_audience` = 别名 URI，`allowed_scopes` = 对应单值场景 scope），规范端点旧 client 保持 `access_token_audience=https://company.maplayer.top/api/mcp`、`allowed_scopes=["company.work"]` 不变。若希望一个 client 请求多个别名资源，需要另行扩展客户端 audience 白名单（拟新增，非现有字段）；不要用请求参数覆盖 `access_token_audience`。
- 多 scope 行为：alias 资源只允许其单值场景 scope；规范资源若配置多场景 scope，token `scope` 为空格分隔多值，本仓按交集裁剪工具；回执 `scope` 必须与令牌实际场景 scope 集合完全相等（见 §2.2）。

### 4.2 `/authorize` 项目选择来源（拟新增）

- 必须由**服务端可信老板授权列表**提供候选项目/岗位/任务/provider（例如由公司库既有协调 grant 或老板管理接口读取的服务端记录）；`/authorize` 与同意页不得把 `requestedProjects`、`projects`、任意 query/body 值当作授权范围，也不能凭用户自己勾选就扩大。
- 拟新增数据记录最少字段（外部 D1 表名/迁移未在本仓实现，待 `ma_hono` 确认）：`tenant_id`、`sub`（用户）、`client_id`、`project_ids[]`、`role_ids[]`、`task_ids[]`、`providers[]`、`code_projects[]?`、`approved_by`（老板 sub）、`approval_ref`、`status(active/revoked)`、`expires_at`、`created_at`、`revoked_at`。同意页只展示该记录中且老板确认的项目/岗位/任务/provider 子集；`status != active` 或过期的记录不得签发回执。若老板撤销记录，后续签发停止；已登记的主体由公司侧 `mcp.principal.set` 停用/撤权（硬锁）或既有 grant 撤销，不依赖 IdP 回执撤销列表。
- 未核实/待确认：现有 `ma_hono` 没有该表的确认迁移、没有与公司库读取项目授权列表的可信接口、也没有同意页项目选择组件；这些属于外部仓库拟新增工作，本单未修改外部仓库。

### 4.3 受信老板授权回执签发合同（必须精确匹配本仓 §2.2）

- 签名：由公司租户同一签名密钥（发布在 `IDP_JWKS_URL`，header `alg` ∈ 本仓 `ALGORITHMS` 白名单、`kid` 匹配）签发紧凑 JWT；**不要用访问令牌字符串充当回执**。签发前必须完成登录与老板显式批准，`approved_by` 填配置 `OWNER_SUBJECTS` 中的老板 sub，`approval_ref` 填服务端批准的不可猜/可审计标识。
- 必须字段与值域：`receipt_type="company.mcp.authorization.v1"`、`iss=IDP_ISSUER`、`aud=精确 resource URI`、`sub=OAuth 用户 sub`、`client_id=OAuth client_id`、`scope=与令牌场景 scope 集合一致的空格分隔串`、`jti` 唯一且不重复（建议服务端随机 UUID/ULID，格式 `[A-Za-z0-9_.:-]{1,128}`）、`approved_by`、`approval_ref`、`providers[]`、`projects[]`、`tasks[]`、`roles[]`、可选显式子集 `codeProjects[]`、`iat`/`exp`（整数 Unix 秒，`0 < exp-iat <= 3600`，建议 ≤300s）、可选 `nbf`。
- 项目/岗位/任务限制：`projects/tasks` 至少一个、`roles` 非空且为已知岗位；`codeProjects` 仅显式批准且满足工程+QA 岗位；`providers` 不得含 `owner`/`admin`/`chatgpt-dot`，`company-coordinator` 只能单独出现。签发方不能把客户端请求的 scope/项目直接拼成回执。
- 有效期与撤销：回执短时效 + 一次性 `jti`；本仓登记时消费并持久化 `jti`，重放拒绝。回执在登记前可由签发方停止签发/过期；登记后撤销走既有老板 `mcp.principal.set`（`enabled=false` 或移除协调 grant）硬锁；已停用/撤销的主体或 grant 不会被任何回执复活。本仓当前没有 IdP 侧回执吊销查询接口（不新增表/迁移）；若外部需要即时吊销未消费回执，需另行定义可信吊销查询合同（待确认，不在本单）。
- 多 scope 与兼容：外部可给同一用户/客户端配置多场景 scope；回执 scope 必须与令牌实际场景集合完全相等；旧 `company.work` 客户端、主体与令牌保持原样，不强制重新授权。真实外部配置/签发与线上 token 待 `ma_hono` 实现后验证；本仓只提供并验证了服务端验签/登记合同。

### 4.4 最小待确认项清单（不凭空编造命令/密钥）

1. `ma_hono` 生产部署版本与是否已有未合入的多资源/公司 MCP 配置（本机 main 仅见单 `mcpResource=https://l.<root>/api/ops/mcp`）。
2. 多资源策略字段名与迁移方式（`mcpResources` 或等价），以及四个 resource 的精确 allowlist。
3. 每个别名 client 的 `client_id`、`access_token_audience`、`allowed_scopes` 登记方式（或单 client 多 audience 扩展）。
4. 老板项目授权记录的数据源/接口与同意页项目选择组件；谁有权创建/撤销该记录。
5. 回执签发端点/触发时机（是否与 `/authorize` 同意完成同一次请求返回）与签名密钥复用确认。
6. 是否需要在登记前支持回执吊销查询；本仓默认只支持短时效、一次性 `jti` 与登记后老板停用硬锁。
7. 生产发布后无令牌别名 401/metadata 验证窗口，以及真实新 scope 授权/回执签发的端到端验证。
