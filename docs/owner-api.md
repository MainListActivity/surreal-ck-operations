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
| 协调事实快照（老板只读；默认全部项目，`projects` 可限定为所选项目，快照 scope 写明范围；进展、活动、自报、独立验收分列，无事实为未知，无百分比） | `sck owner coordination.snapshot '{}'` |
| 协调席当前会话与交接（老板只读；按签发主体分别列出；接管不触及员工租约） | `sck owner coordination.seats.list '{}'` |
| 实际解阻复盘（含完工任务；不补写推断记录） | `sck owner coordination.resolutions.list '{"taskId":"t1"}'` |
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
| 云 Agent 无密码入职 / 同权限重发单次浏览器登录 URL（仅老板，见 [入职文档](mcp-cloud-agent-onboarding.md)） | `sck owner mcp.agent.onboard '{"identityKey":"qa-cloud","scope":"product.iterate","projects":["iteration_verify"],"roles":["engineering","qa"]}'` |
| 老板调整已登记云 Agent 权限（以 identityKey 或 sub 唯一定位；requestKey 幂等；可传 expectedRevision 防并发；不强制退出 OAuth） | `sck owner mcp.agent.update '{"identityKey":"qa-cloud","requestKey":"<唯一请求键>","projects":["iteration_verify"],"roles":["engineering","qa"]}'` |
| 查看指定云 Agent 权限变更不可变审计（仅老板；支持 limit、after 分页） | `sck owner mcp.agent.audit '{"identityKey":"qa-cloud","limit":20}'` |
| 为协调者开任务或追加老板对话（可合并入职，见[双身份说明](dual-identity-cooperation.md)） | `sck owner mcp.coordination.open '{"coordinatorSub":"<sub>","project":"iteration_verify","title":"合成验收","message":"核验客户端","requestKey":"open-001"}'` |
| 查看或配置全公司日报主笔与固定 PST 出报时刻（仅老板） | `sck owner mcp.daily_report.config.get '{}'`；指定或收回用 `sck owner mcp.daily_report.config.set '{"reporterSub":null,"expectedRevision":<当前版本>,"requestKey":"<唯一键>"}'`（示意），完整[操作说明](tenant-daily-report.md) |
| 请求主笔更新当天的全公司日报（当前往前 24 小时，唯一 requestKey 幂等） | `sck owner mcp.daily_report.request '{"requestKey":"daily-now-001"}'`；`mcp.daily_report.list` 的 `action=requests` 查询近期通知与归档状态 |
| 分页读取全公司日报与修订、兼容历史席位日报（仅老板只读） | `sck owner mcp.daily_report.list '{"action":"list","dateFrom":"2026-12-01"}'`，`action=get, reportId, version?`；limit 1..50 |
| 分页浏览双身份协调任务（不含员工工单）：状态、项目/身份、关键词与任务 ID；返回筛选计数和 nextCursor | `sck owner mcp.coordination.list '{"project":"iteration_verify","limit":20}'`；下一页带相同筛选与 after，limit 1..50 |
| 查本租户持久协调席位（可按协调者过滤） | `sck owner mcp.coordination.seat.list '{}'` |
| 将未结任务原子交接给同主体新席位，执行者租约保持 | `sck owner mcp.coordination.seat.rebind '{"coordinatorSub":"<sub>","fromCoordinatorId":"conv_old","coordinatorId":"conv_new","requestKey":"handoff-001"}'` |
| 关闭没有未结任务的席位 | `sck owner mcp.coordination.seat.close '{"coordinatorSub":"<sub>","coordinatorId":"conv_new","requestKey":"close-001"}'` |
| 查看协调规范的分层原文、默认值、版本与预览 | `sck owner mcp.playbook.get '{}'` |
| 以当前版本修改指定层，value 为 null 恢复该层默认 | `sck owner mcp.playbook.set '{"layer":"global","value":"本轮须核验真实证据。","expectedVersion":0,"requestKey":"playbook-001"}'` |
| 完整回放单向指令、阻塞、报告、回复（按协调者/执行者/项目/任务，支持分页） | `sck owner mcp.coordination.audit '{"project":"iteration_verify","taskId":"<任务ID>","limit":20}'` |
| 列出已入职云 Agent 脱敏活跃会话 | `sck owner mcp.session.list '{}'` |
| 按会话或主体即时联动 IdP 吊销 | `sck owner mcp.session.revoke '{"sessionId":"session-id"}'` |
| 查看本租户脱敏执行者名册（见[团队用法](coordinator-team.md)） | `sck owner mcp.session_roster.list '{}'` |
| 按会话查已发公司指令（跨席位、同租户，支持分页或单条全文；见[执行会话指令历史](executor-session-history.md)） | `sck owner mcp.session_roster.history '{"sessionId":"cloud:exec-jiji-ops","project":"sck_company","limit":10}'` |
| 登记已有、未归档的 Paseo 会话；可选 executorSub 绑定同租户既有执行者（详见团队文档），停用时只传 sessionId、enabled:false 及可选 expectedRevision | `sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","runnerId":"mac-native","projects":["iteration_verify"],"scopes":["product.iterate"],"enabled":true,"title":"合成验收"}'` |
| 按本租户逻辑会话暂停接收新任务或恢复（不撤当前租约） | `sck owner mcp.session_roster.set_draining '{"sessionId":"cloud:synthetic-executor","draining":true,"drainReason":"manual"}'` |
| 释放席位的独占成员归属（不撤活动租约） | `sck owner mcp.session_roster.force_release '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab"}'` |
| 设置某任务的 company_ops 次数预算覆盖（仅老板；工具名限白名单，值 0..20 整数，空对象清除） | `sck owner mcp.budget.set '{"taskId":"task-1","budget":{"ops_origin_status":5}}'` |
| 查看/设置隔离合成验证账号映射（仅老板；别名须 `MCP_SYNTH_` 前缀；不含密码） | `sck owner mcp.verify_auth.get '{}'` / `sck owner mcp.verify_auth.set '{"project":"ops","alias":"MCP_SYNTH_VERIFY"}'` |
| 查看各项目隔离设备验证配置（仅老板；发布源版本/摘要、隔离设备标识；不含凭据） | `sck owner mcp.device_verify.get '{}'` |
| 设置某项目隔离设备验证配置（仅老板；https 发布源 + 64 位摘要 + dedicated_test 设备；clear=true 清除） | `sck owner mcp.device_verify.set '{"project":"ops","release":{"version":"1.2.3","artifactUrl":"https://dl.example/a.dmg","sha256":"…64位…"},"device":{"deviceId":"iso-mac-01","isolation":"dedicated_test"}}'` |
| 配置 GitHub App（仅老板；App ID / Installation ID / 私钥绝对路径，文件须 600；私钥正文不入库） | `sck owner github.app.configure '{"appId":123,"installationId":456,"privateKeyFile":"/abs/path/app.pem"}'` |
| 查看 GitHub App 配置状态（不含私钥；列出待配置项） | `sck owner github.app.status '{}'` |
| 清除 GitHub App 配置（不删除私钥文件） | `sck owner github.app.clear '{}'` |
| 为项目追加确切 GitHub 仓库白名单（owner/repo；空数组清除该项目追加；禁止通配/组织级） | `sck owner github.repo_map.set '{"project":"ops","repositories":["org/report-private"]}'` |
| 读取项目已批准仓库（landscape ∪ 追加映射） | `sck owner github.repo_map.get '{"project":"ops"}'` |
| 清除项目追加映射或整表（landscape 绑定不受影响） | `sck owner github.repo_map.clear '{"project":"ops"}'` |
| 签发协调身份（仅老板；一次完成：令牌只写入 `private/coord/<sub>.token`（0600），结果只返回路径） | `sck owner coord.principal.issue '{"sub":"coord-01","label":"协调席","projects":["surreal_ck"],"tasks":[],"roles":[],"capabilities":["read"],"ttlDays":30}'` |
| 协调身份登记（仅老板；不含令牌） | `sck owner coord.principal.list '{}'` |
| 撤销协调身份（仅老板；令牌立即失效，登记保留供审计） | `sck owner coord.principal.revoke '{"sub":"coord-01"}'` |

云 Agent 动态授权：老板的 `mcp.agent.update` 支持 `action: "inspect"` 读取当前 revision，或 `requestKey`（同一操作者幂等）与 `expectedRevision` 更新；身份键和 sub 二选一。执行者可以设置 `defaultScope` 与 `allowedScopes`，兼容单场景 `scope`；协调者只允许单场景。代码项目仍须包含于项目集合且具有工程、QA 岗位；在 product.ops 请求中不授予代码权限。现有 OAuth 会话下一次请求重读授权；原令牌未包含新场景时按正常 OAuth 重新授权，不会隐式补发权限。

**仅老板可以配置执行者唤醒渠道**（云端 `/api/cmd` 和本机 `sck owner` 相同）。`mcp.agent.onboard` 和 `mcp.agent.update` 接受可选 `wakeChannel`。缺省保持现状；新账号默认 `{"kind":"pull_only"}`；显式 `null` 则回到仅主动领单。只支持 `identity:"executor"`；协调者即使有 `executorDelegation` 也不能代为设置或清除。使用 `mcp.agent.update(action:"inspect")` 或符合权限的 `executor_manage(action:"inspect")` 检查脱敏配置。

- `webhook`：老板指定 `url`（公网 HTTPS）及可选 `authHeaderSecretRef`（最多 64 位大写字母、数字或下划线的专用别名，首字符大写；实际授权值仅由云端 VPS 从专用配置解析）。看单、回执及审计仅显示 `{kind:"webhook",configured:true,host}`；不显示路径、查询、别名、授权值。不要把人员身份、密码或登录链接放在 URL 中。
- `pull_only`：等待执行者通过 MCP Events 的云端 Webhook、游标轮询或其自身定时周期领单。浏览器唤醒桥已退役，历史 `runner_web_bridge` 配置仅在读取时安全降级为 `pull_only`；新建或更新该旧类型返回 `invalid`。历史审计保留，老板可显式设置 `null` 或 `{"kind":"pull_only"}` 清除旧配置。

老板可通过 `mcp.agent.update` 为协调者显式设置（或设为 null 撤销）`executorDelegation: {"scenes":{"product.iterate":{"projects":["iteration_verify"],"roles":["engineering","qa"],"codeProjects":["iteration_verify"],"lanes":[]}}}`。该管理上限独立于协调者自己执行/派工权限；仅经老板批准的每个场景和项目生效。协调者唯一新增 MCP 工具 `executor_manage` 支持 inspect/onboard/update，只能管理专属于自己的执行者，不可脱绑、接管公共池/他人的执行者、自改或改协调者及老板。缺上限隐藏并拒绝；已有执行者授权超出新上限时需老板确认调整。签发的短效登录链接仅本次响应，幂等重放不重发。老板可用 `mcp.agent.audit` 查看按身份键或 sub 分页的安全不可变快照与拒绝结果。已对外签发的短效 GitHub/R2 凭据按自身 TTL 过期，不能声称公司库权限更新能撤回已下载数据。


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
| `coord.adjudicate` | 需要 `adjudicate` 能力（与 `read` 分开）：裁决一个送审中任务的自测报告，约束见下段 |

越范围的任务与不存在的任务返回同一条 `forbidden`。每次调用（含拒绝与失败）写入审计，actor 为 `coordinator:<sub>`。

写动作均需 `requestKey`：同键重放返回首次结果，同键内容不同返回 `conflict`，不重复动作。任务动作需 `expectedVersion`，版本或阶段不符返回 `conflict`，重读后再试；接管需 `expectedRevision`。每个动作写入任务 audit（actor 为 `coordinator:<sub>`，含席位、理由、引用证据与状态转移）。

约束：`coord.dispatch` 只派 ready 且无在途员工的任务，planned、blocked 与有租约的任务拒绝；`coord.return` 只退回 review 中的任务，规则与独立复核退回一致（作废未采纳的提议，回收工作树）；`coord.unblock` 只回复真实的老板阻塞且无有效租约，答复标注“协调席”来源、不冒充老板；分类为 `verified_model_limit` 时须引用同任务同版本、服务端已核验的机器证据，目前尚无此类证据来源，该分类一律拒绝；`coord.takeover` 只切换协调席位，不动任务与员工。老板复核、发布、部署、门禁类任务与老板专属命令一律拒绝；协调身份不通过验收，也不代老板批准。

裁决（`coord.adjudicate`，#2365）：传 `taskId`，可选 `expectedVersion`、`seat`、`session`。读该任务证据目录里的自测报告与它引用的证据（只读该目录），按与员工协调席同一套规则给出一个结论：报告完整且一致即放行（任务仍留在 review，仍待独立复核裁决，不在此处验收）；缺证据即退回补证；报告与证据矛盾或目标未达即退回返工。矛盾只写成可核验的事实（哈希不符、汇总对不上、步骤自相矛盾），不据此指认造假。同一送审（任务、送审版本、报告字节）只裁一次：另一个会话重放时读回同一个结论，不重复写。审计记下身份（`coordinator:<sub>`）、所依据的授权范围、任务版本、时间、理由与其对应的验收条目。范围外与不存在的任务返回同一条 `forbidden`；老板复核的任务与发布、部署、门禁类任务拒绝；凭证被撤销或过期同样拒绝。

## 协调席工具契约（#2355 / #2357 集成）
老板页面始终仅由老板访问。协调主体经公司 MCP 验签后，只能读取服务端显式授予的项目/任务和岗位范围，不使用老板令牌或老板登录会话。
身份签发由 #2357 负责；其签发流程可调用现有 `mcp.principal.set`，以 `providers: ["company-coordinator"]` 和 `coordination: { projects: ["project-id"], tasks: [], roles: ["engineering"] }` 一次事务完成主体登记和本单范围绑定。项目与任务为并集，岗位为额外必要条件；无通配、无全公司默认权限。`enabled: false` 或移除协调范围时，同一事务撤销授权。不得设计分阶段人工放行或逐动作找老板确认。
本单工具：
- `coordination_progress`：事实快照，范围写在快照的 `scope` 字段中（协调主体只见授权范围；老板视图为 `{"kind":"owner","projects":"all"}`，或所选项目列表）。每个任务分列：最近进展（员工流转记录与当前有效负责人的运行时活动中时间最新的一条；活动只计状态与计数，不推算百分比）、员工活动（当前有效负责人的运行时观测）、调度时钟 `progressAt`（只在领取与检查点时更新，仅作调度时钟，不代表员工当前是否在工作）、租约到期 `leaseUntil`、最近模型自报（`current` 表示属于当前版本）、独立验收（当前版本、由任务记录的验收人签署且不是提交人）。已提交但无独立验收的任务为“已提交未独立验收”，不计为完成；快照没有百分比，只有各阶段计数。只读，不读取员工调试会话。
  - 协调主体的快照另含 `workforce`，从同一份可见任务按人汇总，不查询全员名册。未出现的人不能视为闲置。每人 `held` 只计有效租约下的未完任务；`observed` 与 `observationUnknown` 区分有机器活动记录和未能观察，二者之和等于 `held`。可按 `lastActivity.taskId/eventId` 回看同一快照；没有记录不等于停工。
  - `submittedAwaitingReview` 与 `independentlyAccepted` 按原提交人计任务，不按当前持有人或审核人计。无法归属的待审任务单列 `reviewWithoutSubmitter`。没有有效持有人的未完任务按无租约、过期、未知分别计；无法识别的阶段只计 `unknownStage`。这些都是当前授权范围内的事实计数，不是个人用时、绩效分或通过率：`efficiency`、`quality` 均为 `not_assessed`。
- `coordination_seat`：传 `seat`，返回本签发主体名下的当前席位与最近 25 次交接。席位按签发主体隔离：另一主体既读不到，也不会接续；同一主体换会话时，每条交接记录含本棒与前一棒的交接原文，下一棒可直接复用。
- `coordination_takeover`：传 `seat`、`session`、`expectedRevision`、`handoff`、`requestKey`；初始修订为 0。成功后修订加一。先读交接再接管；旧修订及旧会话重放不得覆盖新席位。员工任务和租约不受影响。
- `coordination_unblock`：传 `taskId`、`seat`、`session`、`seatRevision`、`expectedVersion`、`reason`、`explanation`、`supplement`、`references`、`requestKey`；`reason` 为 `missing_tool`、`unclear_context`、`verified_model_limit` 或 `unknown`。仅恢复当前版本有真实阻塞审计、无有效员工租约且非保留关口的任务。分类为模型能力不足（`verified_model_limit`）目前一律拒绝：仓库内尚无服务端可核验的模型能力探针种类，自报、任意 `acceptance_evidence` 行或自称的 `coordination_reason` 都不能通过；待可信探针落地后再开放。在此之前请改用 `missing_tool`、`unclear_context` 或 `unknown`，不自动归罪模型。
- `coordination_resolutions`：传 `taskId`，只读实际成功解阻记录；完工后仍可复盘。
- `coordination_create`（最窄项目级新建）：传 `project`、`title`、`context`、`executorRole`、`reviewerRole`，可选 `requirement`、`acceptanceText`、`tag`、`experimentTag`、`baselineTaskId`、`requestKey`。`baselineTaskId` 只能引用同一授权项目已有任务，写入上下文基线哈希；无基线时沿用自身哈希并显式返回匹配。只在授权的 `projects` 与显式 `roles` 内建一张就绪的普通工单（`kind=task`、`state=ready`，无代码写入工作意向）。老板复核、发布/部署/门禁类与老板专属字段不在本动作内。与 `requestKey` 绑定：同键同内容重放返回首次结果，同键异内容冲突；任务 audit 记 `coordination_create`。
- `coordination_dispatch`（派工）：传 `taskId`、`expectedVersion`、`reason`、`requestKey`。只作用于授权内、`ready`、无派工尝试在途且无有效员工租约的工单；版本相符才推进版本并留痕（`coordination_dispatch`），不打断在途员工。
- `coordination_return`（非审批性质返工/补证裁决）：传 `taskId`、`expectedVersion`、`mode`（`rework` 或 `supplement`）、`reason`、`references`、`acIds`、`requestKey`。只作用于授权内 `review` 工单，把任务退回 `ready`、作废未采纳提议并解除员工占用；不通过验收、不代老板放行。
- `coordination_task`（只读工单与不可变交卷证据）：传 `taskId`，返回授权范围内该任务的进度字段、最近报告（`submit`/`checkpoint`/`block` 审计正文）、`acceptance_evidence` 行（sha、核验、来源、版本）、`decisions`（真实 `return`/`accept`/`owner_approve` 审计的有界脱敏裁决摘要：actor、action、at、version、来源与正文；协调席返工不记为独立 QA，历史裁决不替代当前状态，无正文为 `unknown`）与解阻记录；范围外拒绝。
本次具体补充与任务状态、阻塞审计引用在同一事务落库；下一棒认领时随交接窗口带给员工，标为“协调席补充”，不冒充老板答复。原审批、独立验收、发布/高影响保护保持不变。#2356 的报告裁决和 #2357 的身份签发、派工/退回工具不在本单冒充实现；完整自主协调闭环由其调用这些领域接口集成。
验证入口为 `RUN_COORDINATION_FORK_TESTS=1 bun test tests/coordination.test.ts owner-end/tests/coordination.fork.test.ts`，统一门禁也启用这些测试；只使用公司 fork 隔离库与合成令牌，不操作生产数据。

## 单 MCP 三场景 scope、薄路径别名与 work_next（v0.13.147）

同一个公司 MCP 实现（`owner-end/src/mcp.ts`）按令牌 scope 与请求路径动态裁剪工具清单；scope 与路径只收窄既有授权，不授予项目/岗位/任务/代码权，也不扩大 OAuth token grant。原 `/api/mcp` + `company.work` 的工具清单（18 项，含 `task_accept` 与 `coordination_*`）与行为保持向后兼容；`work_next` 仅在三个场景 scope 下出现。所有既有 principal/providers、协调 grant（projects/tasks/roles/codeProjects）、任务绑定/租约与命令守卫继续逐条执行。

| scope | 工具清单（另有配置时才注册的 `docs_*`） | 说明 |
|---|---|---|
| `company.work`（旧） | 全部旧工具，不含 `work_next` | 与 v0.13.146 相同；Dot/Devin 不受影响 |
| `company.self_upgrade` | `work_next`、`task_current`、`task_context`、`company_landscape`、`company_job`、`task_submit`、`task_review`、`task_block`、`company_ops`、`coordination_progress`、`coordination_seat`、`coordination_takeover`、`coordination_unblock`、`coordination_resolutions`、`coordination_create`、`coordination_dispatch`、`coordination_return`、`coordination_task`、`docs_search`、`docs_get`、`docs_put`、`repo_access`、`verify_auth_ticket`、`cloud_diagnose` | 仅既有 sck_company 协调 grant 内生效；不含 Dot 专用 `task_accept`；`repo_access` 另需 codeProjects（v0.13.150）；`verify_auth_ticket`/`cloud_diagnose` 不要求员工租约（v0.13.152） |
| `product.iterate` | `work_next`、`task_current`、`task_context`、`company_landscape`、`company_job`、`task_submit`、`task_review`、`task_block`、`docs_search`、`docs_get`、`docs_put`、`repo_access`、`verify_auth_ticket`、`cloud_diagnose` | 仅已授权产品项目；不含 `company_ops` 与 `coordination_*`，不会自动获得 sck_company 自升级/协调权；`repo_access` 另需 codeProjects（v0.13.150）；`verify_auth_ticket`/`cloud_diagnose` 不要求员工租约（v0.13.152） |
| `product.ops` | `work_next`、`task_current`、`task_context`、`company_landscape`、`company_job`、`company_ops`、`docs_search`、`docs_get`、`verify_auth_ticket`、`cloud_diagnose` | 最小安全只读集合；无任务写结论、无 `docs_put`、无 `coordination_*`、无 `repo_access`，不新增运维写权（`company_ops` 仍限既有 `MCP_OPS_ALLOW` 只读白名单）；另含 `verify_auth_ticket`/`cloud_diagnose`（v0.13.152） |

组合与路径规则（保守）：
- 令牌带多个场景 scope 时，生效工具 = 各场景工具集的**交集**，不并集扩权；旧 `company.work` 不扩大场景工具集。未知 scope 名忽略；没有任何受支持 scope 的令牌仍 401。
- 三个薄路径别名共享同一实现；v0.13.148 起各自是独立 OAuth 资源（精确 `aud=<origin>/api/mcp/<alias>`，见下节），不再共享规范 `aud`：
  `/api/mcp/self-upgrade` → `company.self_upgrade`，`/api/mcp/product-dev` → `product.iterate`，`/api/mcp/product-ops` → `product.ops`。
  别名要求令牌自身携带对应场景 scope，否则 403（`company.work` 令牌不能借别名扩权）；scope 与路径不匹配一律 403。
- `tools/list` 只列出裁剪后的工具；直接 `tools/call` 未列出的工具由 SDK 拒绝，guard 再按允许集合二次校验（不只隐藏 UI）。

`work_next`（唯一新增核心工具，默认只读）：
- 入参仅可选 `claim`（布尔，默认 `false`）。按当前主体既有协调/项目 grant 的 `projects`/`tasks`/`roles` 计算真实后续步骤；无启用 grant 返回 `status: "idle"`、`unknowns: ["project_grant_unknown"]`，不查询任务、不凭 provider 猜项目。
- 稳定优先级：`merge_pending`（state=done、代码工单、当前版本独立 QA 通过，合并状态 `unknown`，服务端无合并事实）→ `verification_pending`（state=review）→ `qa_return_adjudication`（state=ready 且最新 current 裁决为 QA 退回，非协调席返工）→ `ready_task`（state=ready 队列）。同级按 taskId 升序。
- 每项带：`decisions`（复用 `coordinationDecisionsOf` 的有界脱敏正文、来源/是否独立 QA/current/superseded/textStatus）、`evidence`（`acceptance_evidence` 当前/历史按 attempt 与 head 判定，分列计数与有界行）、`acceptanceMatrix`（对 ready/在途任务复用既有 `acceptanceMatrix` 冻结验收索引；缺 `acceptance_criteria` 与 `acceptance_text` 时标 `unknown`，不凭空生成）与 `prompt`（真实后续可执行提示词，正文先脱敏截断）。
- 持有有效员工租约（`current_employee` 且 `lease_expires_at > now`）或 `dispatch_attempt` 在途锁的任务不进入 `next/queue`，只在 `excluded` 标明原因；不访问 grant 之外的项目/岗位/任务。
- 相同快照重复读取只做 SELECT，不写任务/租约/claim/审计业务状态（沿用现有每调用 `ops_audit` 审计）。
- `claim` 本轮明确不支持：缺少可复用的原子领取/并发契约；传 `claim: true` 返回 `invalid` 错误且不改任何业务状态。不修改员工租约、调度或 QA approval，不为此新增 schema 或工具。

验证入口：`RUN_COORDINATION_FORK_TESTS=1 bun test tests/coordination.test.ts owner-end/tests/coordination.fork.test.ts owner-end/tests/mcp-scopes.fork.test.ts`（真实公司 fork 隔离库 + 合成资料 + 实际 HTTP/MCP 服务）；单测 `cd owner-end && bun test tests/mcp-scopes.test.ts tests/company-mcp.test.ts`。

生产开通最小必要参数（不改 OAuth UI/全局路由、不给自己提权）：由老板用既有 `mcp.principal.set` 登记主体并绑定既有协调 grant（`providers: ["company-coordinator"]`、`coordination: { projects: [...], tasks: [], roles: [...] }`，代码工单再给 `codeProjects` 子集），再以受控发行方给同一 `sub` 的令牌 `scope` 加上对应场景 scope（如 `product.iterate`）；`product.ops` 需既有只读运维授权。`work_next` 的范围完全来自该既有 grant。


## 项目限定 GitHub App repo_access（v0.13.150）

- 仅新增模型 MCP 工具 `repo_access`（见上表）；`product.ops` 与旧 `company.work` 不可见且直调拒绝。入参：`project`（稳定项目 ID）与可选 `repositories`（已批准清单内的子集）。
- 仓库白名单 = landscape 中 `project` 绑定且 `status=active` 的确切 `github` slug ∪ 老板 `github.repo_map.set` 追加；调用者自报/通配/组织级/安装级全仓一律拒绝。
- 签发前置：主体启用、项目 ∈ grant.projects、项目 ∈ codeProjects、App 已配置。向 GitHub 请求 `contents/pull_requests/actions/checks/workflows:write` + `metadata:read`；响应仓库或权限宽于请求 → fail-closed 不交付。
- 回执含供应商实际 `expires_at`（通常约 1 小时）与 `token`；两小时作业窗口靠再次调用重新签发。审计/日志经 `repoAccessAuditSafe` 剥离 token；私钥只读 600 文件路径，不入库。
- 生产开通：私钥 PEM 放在 **VPS Bun 老板端**（`owner-end/src/server.ts` 启动时 `installNodeHost`）可读的绝对路径且权限 600（例 `/var/lib/sck/private/github-app.pem`）；CF Worker 无执行宿主，不能读盘。老板 `github.app.configure` 填该路径 + 确认 landscape/`github.repo_map` + 给主体 `codeProjects`；缺配时工具返回脱敏 `need` 清单。验证：根目录 `bun test tests/github-repo-access.test.ts`；`cd owner-end && bun test tests/mcp-repo-access.test.ts tests/mcp-scopes.test.ts`（单测自备 host，不依赖根 preload）。

## 隔离验证登录票据与受控云诊断（v0.13.152）

- 仅新增模型 MCP 工具 `verify_auth_ticket` 与 `cloud_diagnose`；三场景均可发现并直调；旧 `company.work` 不可见且直调拒绝。两工具**不要求**员工任务租约，也不伪造员工身份；每次调用仍核主体启用/未撤销与 grant 的 projects/roles。
- `verify_auth_ticket`：入参仅 `project`（可选 `env`）。合成账号别名来自 `company_meta:mcp_verify_auth`（老板 `mcp.verify_auth.set`，须 `MCP_SYNTH_` 前缀）；禁止调用方自报邮箱/密码/用户名/真实身份。实际登录经注入的 runner 复用 `ops_account_ensure`/`ops_login`；未注入或未配置 → `not_configured`。`ticket` 仅本次回执可见，审计经 `verifyAuthTicketAuditSafe` 剥离。
- `cloud_diagnose`：入参 `project` + 固定 `action`（`origin_status|origin_health|origin_logs|origin_backup_summary|release_diagnose|health`）与有限只读参数。映射既有 origin/health/release 只读 ops；目标由服务端项目绑定解析，禁止 host/IP/命令/shell/路径/密钥。未注入诊断宿主 → `not_configured`。
- 生产开通（v0.13.153）：VPS Bun `server.ts` 启动时注入 job 通道执行器（`installMcpRunners(createMcpJobRunners…)`），经 `ops_job` 命令 `mcp.verify_auth.issue` / `mcp.cloud_diagnose.run` 交 Mac 原生执行端 `OpsBroker.mcpBoundCall`（复用 ensure/login 与六项只读诊断；无员工租约；交付前重核主体/grant）。CF Worker 不注入，依赖图保持无 `node:fs`/`child_process`。老板仍须先 `mcp.verify_auth.set` 配 `MCP_SYNTH_` 别名；缺映射/broker/origin 时返回脱敏 `need`（已接线≠已配齐）。
- 端到端认领与密封（v0.13.154）：运维作业独立短周期排空 + `ops_job` LIVE 立即 drain；`cloud_diagnose health` **仅**接受显式 `project_env.health_url` 的 JSON 健康面（仅有 url 或 SPA HTML → 如实 `not_configured`）；`verify_auth_ticket` 经 ECDH 短效密封，普通作业库无明文 ticket。验证：`bun test tests/mcp-diagnose-health-context.test.ts tests/mcp-ticket-seal.test.ts tests/mcp-bound-jobs.test.ts`。

## MCP OAuth resource discovery 与一次授权回执（v0.13.148）

- 三个别名各自宣告独立受保护资源与 RFC 9728 metadata（`/.well-known/oauth-protected-resource/api/mcp/<alias>`，`scopes_supported` 精确单值），未鉴权 401 的 `WWW-Authenticate` 指向对应 metadata；令牌 `aud` 精确匹配本资源单值（规范端点仍是 `<origin>/api/mcp`，别名是 `<origin>/api/mcp/<alias>`），不接受多受众或跨资源令牌。规范端点 401 宣告标准 metadata 地址 `/.well-known/oauth-protected-resource/api/mcp`，旧嵌套及根地址继续返回原内容；未命中的 `/.well-known/*` 返回 JSON 404。`company.work` 工具清单、存量令牌保持原样。
- `POST /api/mcp/authorization` 接受现有访问令牌 + 同一可信发行方签名的项目授权回执（`receipt_type=company.mcp.authorization.v1`，绑定 `iss/aud/sub/client_id/scope/exp/nbf/jti/approved_by/approval_ref` 与显式 `providers/projects/tasks/roles/codeProjects?`），以既有 `company_meta` 原子事务登记主体与 grant；无回执返回 202 `pending` 且不写入；已停用/撤销主体或 grant 硬锁优先，既有启用登记不覆盖、不扩大，回执重放/并发/跨主体/跨 client/过期/假签名一律拒绝。不新增工具、表或迁移（沿用 schema 078），不自动赋 owner/admin/codeProjects 或额外运维写权。
- 完整合同、外部 `ma-auth`/`ma_hono` 已确认事实、拟新增最小配置与待确认项见 [docs/mcp-oauth-authorization.md](mcp-oauth-authorization.md)。外部配置与真实新 scope/回执签发未做，明确待验；本仓验证入口：`RUN_COORDINATION_FORK_TESTS=1 bun test owner-end/tests/mcp-scopes.fork.test.ts owner-end/tests/mcp-authorization.fork.test.ts`，单测 `cd owner-end && bun test tests/mcp-scopes.test.ts tests/mcp-authorization.test.ts tests/company-mcp.test.ts`。

### 清理未领任务及启停云 Agent（老板专用）

在云端 `/api/cmd` 或本机 `sck owner` 使用同一命令，以下值均为待替换占位：

- `sck owner mcp.coordination.cancel '{"taskId":"TASK_ID","expectedVersion":2,"reason":"废止未领取冒烟任务","requestKey":"cleanup-task-001"}'`。仅本租户 open/queued 且无租约；原子结为 done，标记 resolution=cancelled，保留 owner_cancel 审计（不是 accept）。旧版本、在途或已结案拒绝。
- `sck owner mcp.agent.set_enabled '{"sub":"EXACT_AGENT_SUB","enabled":false,"requestKey":"disable-agent-001"}'`。仅已登记、本租户、非老板的云 Agent；按单一 sub，不能传前缀或批量。先本地封锁、释放该主体的租约、吊销上游会话/登录链接；不确定时保持本地停用，用同一请求键重试。启用传 true 和新请求键；只解本命令的停用锁，不扩大项目/角色，旧会话不会复活，需要重新登录。停用前入队或正在交付的绑定作业不会在重新启用后继续执行或返回结果；已在执行的外部副作用不能倒撤。
- 分别用 `mcp.coordination.audit` 按任务、`mcp.agent.audit` 按 sub 查不可变审计；用 `mcp.session_roster.list`、`mcp.session.list` 核实结果。
