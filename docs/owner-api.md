# 老板接口（编制外 agent 可用）

令牌文件：`<service home>/private/owner-token`（0600，员工沙箱禁读 `private/`）。安装或服务启动时不存在即生成。
网页控制台 `/o/<token>/` 自身也调用同一套接口；命令由任何持有老板令牌的 agent 调用，审计 actor 为 `owner`，
`via` 取请求头 `X-Owner-Agent`（没有则 `web`）。

`bin/sck owner <命令> '<JSON>'`（读令牌文件路径、调用本机 HTTP 接口；令牌不打印）。

| 命令 | 一行示例 |
|---|---|
| 建任务（路由类型） | `sck owner task.create '{"type":"software","title":"导出","requirement":"导出 CSV","acceptanceText":"列头正确","tag":"发布线","hold":false}'`（返回 `{task, planned}`：route.next 链上的 planned 后续任务各带草稿） |
| 会话策略 | `sck owner session.policy '{"policy":"oneshot"}'`（`reuse` 回滚；不带参数只读当前值） |
| 笔记列表 | `sck owner note.list '{"lane":"surreal_ck:qa"}'`（不带 lane 列全部，含待生效） |
| 笔记全文 | `sck owner note.preview '{"lane":"surreal_ck:qa"}'`（会话将读到的 `notes.md`） |
| 加笔记 | `sck owner note.add '{"lane":"surreal_ck:qa","text":"…"}'`（`proposed:true` 进待审） |
| 改笔记 | `sck owner note.edit '{"noteId":"n1","text":"…"}'` |
| 置顶笔记 | `sck owner note.pin '{"noteId":"n1","pinned":true}'` |
| 笔记生效 | `sck owner note.activate '{"noteId":"n1"}'` |
| 删笔记 | `sck owner note.remove '{"noteId":"n1"}'` |
| 整理笔记 | `sck owner note.consolidate '{"lane":"surreal_ck:qa","dryRun":true}'`（合并近似笔记，超出软目标 20 条时清理最旧的非置顶笔记；`dryRun` 只预览；不带 lane 整理全部线；实际整理写入一条可撤销的记录） |
| 整理记录 | `sck owner note.consolidations '{"limit":20}'`（最近的整理，含逐条改前改后） |
| 撤销整理 | `sck owner note.consolidation.undo '{"id":"c1"}'`（恢复该次整理的全部改动；之后又改过的笔记跳过并列出；同一次只能撤销一次） |
| 任务链与消息 | `sck owner task.plan '{"taskId":"t1"}'`（父链回溯 + 下游全链任务与每任务消息） |
| 路由列表 | `sck owner route.list '{}'` |
| 保存路由 | `sck owner route.save '{"type":"software","label":"软件需求","executorRole":"engineering","reviewerRole":"qa","code":true,"next":"gate","hold":false}'`（拒绝同岗/未知岗/未启用 next/成环） |
| 停用路由 | `sck owner route.disable '{"type":"story"}'`（被别的 next 引用时拒绝） |
| 改任务 | `sck owner task.update '{"taskId":"t1","requirement":"新需求","acceptanceText":"新验收标准"}'` |
| 删任务（作废） | `sck owner task.delete '{"taskId":"t1","note":"不需要了"}'` |
| 任务详情/审计/消息记录 | `sck owner task.detail '{"taskId":"t1"}'` |
| 列出任务 | `sck owner task.list '{}'` |
| 目标进度 | `sck owner progress '{}'`（每条任务链的完成情况、预计剩余时间、缺陷与修复方案） |
| 改派 | `sck owner task.reassign '{"taskId":"t1","executorRole":"engineering","reviewerRole":"qa","note":"换人"}'` |
| 作废 | `sck owner task.void '{"taskId":"t1","note":"重复"}'` |
| 撤销租约 | `sck owner task.revoke '{"taskId":"t1","note":"终止在途"}'` |
| 中止这一轮（hold 为 true 即暂停，下一条消息先扣住） | `sck owner task.stop '{"taskId":"t1","hold":true}'` |
| 插话（interrupt 为 true 时立即中止并重派） | `sck owner task.interject '{"taskId":"t1","text":"列头用中文","interrupt":false}'` |
| 暂停派工 | `sck owner task.pause '{}'` |
| 恢复派工 | `sck owner task.resume '{}'` |
| 任务成本 | `sck owner task.cost '{"taskId":"t1"}'` |
| 关口决定 | `sck owner decide '{"taskId":"t1","decision":"approve"}'` |
| 批准 | `sck owner approve '{"taskId":"t1"}'` |
| 退回 | `sck owner reject '{"taskId":"t1","note":"补齐证据"}'` |
| 回复员工提问 | `sck owner reply '{"taskId":"t1","note":"按方案 A"}'` |
| 收件箱 | `sck owner inbox '{}'` |
| 简报 | `sck owner brief '{}'` |
| 添加方向 | `sck owner direction.add '{"text":"优先解决交付延迟"}'` |
| 老板指示 | `sck owner instruct '{"text":"清查近期阻塞任务"}'` |
| 解决提醒 | `sck owner notice.resolve '{"key":"n1"}'` |
| 列出提醒 | `sck owner notice.list '{}'` |
| 事件恢复授权（仅老板；绑定原 task/target/phase/incident；窗口从员工下一次真实恢复尝试消费时开始；同一事件只授权一次；受阻原卡需正常回复后重派） | `sck owner fault.grant '{"taskId":"b6f3b212-0051-49c3-8af3-405d0fa11c39","target":"idp_login","phase":"login","incident":"login|UND_ERR_CONNECT_TIMEOUT|none|-|idp_login|production","note":"IdP 修复已上线，授权一次新窗口","idempotencyKey":"fault-grant-b6f3b212-001"}'` |
| 列出待发消息 | `sck owner message.list '{"taskId":"t1"}'` |
| 编辑待发消息 | `sck owner message.edit '{"messageId":"m1","body":"实现 task.md 中的需求…"}'` |
| 参考老板改稿偏好起草派工消息（保留原扣住状态） | `sck owner message.draft '{"taskId":"t1","step":"execute","channel":"devin-cloud"}'` |
| 需要我放行 | `sck owner message.hold '{"messageId":"m1"}'` |
| 取消放行标记 | `sck owner message.release '{"messageId":"m1"}'` |
| 放行 | `sck owner message.send '{"messageId":"m1"}'` |
| 消息记录 | `sck owner message.records '{}'` |
| 消息链（已发、待发与后续步骤的消息，按链排好） | `sck owner message.chains '{}'` |
| 提前安排流水线后续步骤的消息 | `sck owner message.plan '{"requirement":"r1","revision":1,"index":1,"step":"execute","body":"…","hold":true}'` |
| 按员工看到的原文编辑待发消息 | `sck owner message.edit_rendered '{"messageId":"m1","employeeId":"e1","rendered":"先读 …/notes.md。完成 …/task.md 中的需求…"}'` |
| 老板看板：每人现在、接下来、待发消息原文，未派员工的排队，最近动态，执行端心跳 | `sck owner board.snapshot '{}'` |
| 列出编制 | `sck owner def.list '{}'` |
| 新建/修改编制 | `sck owner def.ensure '{"id":"eng-1","role":"engineering","provider":"codex","model":"auto:sol"}'` |
| 停用编制 | `sck owner def.disable '{"id":"eng-1","reason":"缩编"}'` |
| 启用编制 | `sck owner def.enable '{"id":"eng-1"}'` |
| 任务附件 | `sck owner task.attachments '{"taskId":"t1"}'` |
| 附件链接 | `sck owner attachment.url '{"taskId":"t1","file":"report.md"}'` |
| 审计 | `sck owner audit.list '{}'` |
| 订阅额度（各供应商快照与耗尽冷却） | `sck owner quota.list '{}'` |
| 优先订阅（不带参数只读；`""` 不设优先按权重派工）与通道偏好（`lanePreference`：按工种 `discipline:`、路线类型 `type:`、岗位 `role:` 定先用哪条通道，只排顺序不保留等待，`{}` 清空） | `sck owner dispatch.preference '{"provider":"codex-cloud","lanePreference":{"discipline:文案":["gemini-web","chatgpt-web"]}}'` |
| 概况 | `sck owner status '{}'` |
| 公司服务全景（登记表 + 最近一次实机核对；host 过滤只看该主机） | `sck owner landscape.get '{"host":"vps-data"}'` |
| 公司 MCP 主体登记清单（仅老板） | `sck owner mcp.principal.list '{}'` |
| 登记或更新一个 MCP 主体（仅老板；providers 为允许的员工 provider 列表，enabled=false 即停用） | `sck owner mcp.principal.set '{"sub":"devin-cloud-user","providers":["devin-cloud"],"label":"Devin Cloud","enabled":true}'` |
| 近 7 天「令牌有效但主体未登记/已停用」的 MCP 尝试（仅老板；按 sub 聚合，最多 20 条） | `sck owner mcp.principal.pending '{}'` |
| 设置某任务的 company_ops 次数预算覆盖（仅老板；工具名限白名单，值 0..20 整数，空对象清除） | `sck owner mcp.budget.set '{"taskId":"task-1","budget":{"ops_origin_status":5}}'` |
| 签发协调身份（仅老板；一次完成：令牌只写入 `private/coord/<sub>.token`（0600），结果只返回路径） | `sck owner coord.principal.issue '{"sub":"coord-01","label":"协调席","projects":["surreal_ck"],"tasks":[],"roles":[],"capabilities":["read"],"ttlDays":30}'` |
| 协调身份登记（仅老板；不含令牌） | `sck owner coord.principal.list '{}'` |
| 撤销协调身份（仅老板；令牌立即失效，登记保留供审计） | `sck owner coord.principal.revoke '{"sub":"coord-01"}'` |

## 协调身份（#2357）

协调身份是公司签发的服务主体：既不是老板登录，也不是员工。令牌以 `sckc_` 开头，明文只在 `private/coord/<sub>.token` 中存在，库里只存摘要。
协调身份只访问 `/api/coord/*`，够不到 `/api/owner/*`；老板令牌与员工凭证也不能访问 `/api/coord/*`。

`bin/sck coord <sub> <命令> '<JSON>'`（读令牌文件路径、调用本机 HTTP 接口；令牌不打印）。

| 命令 | 说明 |
|---|---|
| `coord.whoami` | 查看本身份的范围与能力 |
| `coord.progress` | 授权范围内任务的阶段、有效负责人（租约有效时）、最后进展与阻塞；`limit` 为 1–100，超出时 `truncated` 为真 |
| `coord.task` | 单个任务：进度，加执行者最近的提交与阻塞报告（最多 5 条）、验收证据引用（最多 20 条）与本协调身份的动作记录（最多 20 条） |
| `coord.seat` | 查看协调席位的当前修订号与接管历史（需接管能力）；接管时以该修订号作为 `expectedRevision` |
| `coord.dispatch`、`coord.return`、`coord.unblock`、`coord.takeover` | 需要同名能力；写动作已开放，约束见下段 |

越范围的任务与不存在的任务返回同一条 `forbidden`。每次调用（含拒绝与失败）写入审计，actor 为 `coordinator:<sub>`。

写动作均需 `requestKey`：同键重放返回首次结果，同键内容不同返回 `conflict`，不重复动作。任务动作需 `expectedVersion`，版本或阶段不符返回 `conflict`，重读后再试；接管需 `expectedRevision`。每个动作写入任务 audit（actor 为 `coordinator:<sub>`，含席位、理由、引用证据与状态转移）。

约束：`coord.dispatch` 只派 ready 且无在途员工的任务，planned、blocked 与有租约的任务拒绝；`coord.return` 只退回 review 中的任务，规则与独立复核退回一致（作废未采纳的提议，回收工作树）；`coord.unblock` 只回复真实的老板阻塞且无有效租约，答复标注“协调席”来源、不冒充老板；分类为 `verified_model_limit` 时须引用同任务同版本、服务端已核验的机器证据，目前尚无此类证据来源，该分类一律拒绝；`coord.takeover` 只切换协调席位，不动任务与员工。老板复核、发布、部署、门禁类任务与老板专属命令一律拒绝；协调身份不通过验收，也不代老板批准。
