# 两个协同席位：老板操作与阶段一验收

新建云 Agent 只有 coordinator 与 executor 两种协同身份；老板未指定 `identity` 时新主体默认 executor，只有显式指定可开 coordinator。历史员工岗位和旧 `company.work` 连接不迁移；既有云主体省略身份重发登录链接时保留登记身份与原权限，不自动转换。阶段一不访问 R2、不新增 MCP 工具、不派第三方独立复验。已登记的旧身份不能同名静默升级为新身份。

首次开双身份前，请先确认云端和正在使用的本机 sck 均已切到同一新版。

## 老板：开通、对话、回放

以下使用合成标识；将项目替换为既有授权项目。本机 `sck owner <命令> '<JSON>'` 与云端已验证老板的 `POST /api/cmd`（`{command,input}`）同义。不要把入职的单次登录 URL 写入任务或报告。

1. 一条命令开协调任务并创建/复用同权限的协调者：

   ```sh
   sck owner mcp.coordination.open '{"coordinator":{"identityKey":"coord-stage-one","identity":"coordinator","label":"合成协调者","scope":"product.iterate","projects":["iteration_verify"]},"project":"iteration_verify","title":"合成验收","message":"请核验指定流程，并在收到报告后明确回复。","requestKey":"stage1-open-01"}'
   ```

   记下返回的 taskId 和协调者 sub。已有协调者可传 `coordinatorSub` 替代 `coordinator`。之后用同一命令传 coordinatorSub、project、taskId、message、**新** requestKey 续对话，不另开单。协调者通过现有 coordination_dispatch(action=reply_owner,taskId,expectedVersion,message,requestKey) 直接回老板最新留言；回放可见原文，下一次老板续话也返回上一份答复。该答复不派给执行者，亦不替代待回复报告的裁决。对同一请求重试须保留 requestKey。入职重试时返回的一次性链接属于入职流程，不作为工单回执或审计内容。
2. 开执行者：`sck owner mcp.agent.onboard '{"identityKey":"exec-stage-one","identity":"executor","scope":"product.iterate","projects":["iteration_verify"],"coordinatorSub":"<协调者sub>","lanes":["docs"]}'`；省略 coordinatorSub 为项目公共池，省略 lanes 仅领取无泳道指令。专属执行者只能接绑定协调者的同场景、同项目指令。若需要代码权限，显式按既有规则设置 codeProjects、roles。
3. 按四个可选过滤项回放：`sck owner mcp.coordination.audit '{"coordinatorSub":"<协调者sub>","executorSub":"<执行者sub>","project":"iteration_verify","taskId":"<任务ID>","limit":20}'`。用返回的 nextCursor 作为下一页 after。筛执行者时返回相关任务从老板开单到最终答复的上下文。老板端运维页面提供相同开单、续对话、四维审计/翻页操作；每个任务按版本有序。普通 MCP 主体没有老板命令。

## Agent 协议

| 身份／阶段 | 复用的工具与输入 | 可核对的结果 |
| --- | --- | --- |
| 协调者 | work_next、coordination_progress、coordination_task(taskId)；也可 coordination_create(project,title,message,requestKey) | 仅本人授权项目内的协调任务，可读报告正文；无工作返回 idle |
| 开单 → 派单 | coordination_dispatch(taskId,expectedVersion,action=dispatch,message,requestKey[,executorSub,lane]) | queued；不创建旧员工任务或 QA 租约 |
| 执行者 | work_next(claim=true[,project,lane]) | 仅获分配/池中合格指令；认领前不返回正文；他人不能领取或读出已认领指令 |
| 受阻／补充 | task_block(taskId,leaseId,reason,requestKey) → 协调者 coordination_dispatch(action=supplement,...) | blocked → queued，保留原阻塞、补充说明 |
| 交卷／回复 | task_submit(taskId,leaseId,reportMarkdown,requestKey) → 协调者 coordination_dispatch(action=accept/rework/next,reportId,expectedVersion,message,requestKey,taskId) | awaiting_reply；只有 accept 结案，本人之后的 work_next 附 recentAcceptances 原文；rework/next 发给报告原作者；错报告/旧版本不推进 |
| 执行者不得自由聊天或复验别人的交卷 | 服务端只开放 work_next/task_submit/task_block 三项协同工具；无 task_review | 工具列表与直调都拒绝越界；原场景项目辅助工具仍按授权裁剪 |

租约绑定已验证的 subject、IdP 会话及新租约 ID；同一会话最多一份活跃指令。授权时效用数据库时间判定（第二阶段 A 起为 7200 秒即 2 小时），并不依赖定时清理的准点程度。现有分钟作业每次最多清 50 个到期租约；领取路径亦可当场回收，到期或撤销后旧租约交卷拒绝。会话级吊销保留同主体其他会话；按 sub 吊销回收其全部租约。任务状态版本、追加事件与幂等证明同处一个数据库事务；无更新或删除历史报告/回复的业务命令。该边界不声称能够防住拥有破坏数据库权限的运维管理员。

## 第二阶段 A：续租、自然节点与协调者日报

持有效租约的显式 executor 成功调用合法 MCP 工具后，由数据库时间滚动顺延 7200 秒并刷新心跳；不更换 leaseId、不写主事件或递增任务版本。其他会话、其他场景、无效调用、到期或撤销的租约不能续活；交卷和上报阻塞仍释放原租约，不另领任务。R2 已准备附件继续绑定原 leaseId。自然节点不需要另开工具：

```json
{"progressTaskId":"<本人当前任务ID>","leaseId":"<本人当前租约ID>","progressNote":"CI 运行中"}
```

将这三项一同传给既有 `work_next`（可同时用 project、lane 过滤）。progressNote 非空、最多 500 字，存储前脱敏；每任务只保留近期 20 条节点，跨租约的历史与当前节点通过 currentLease 区分。不同时传三项则拒绝；旧调用 `work_next({claim,project})` 不受影响。上报节点不会认领新任务。

`coordination_progress` 可按 project、includeDone（默认 false）、states（open/queued/claimed/blocked/awaiting_reply/done）、since/until（ISO UTC 或带时区时间戳，匹配任务 updatedAt，含边界）、limit（1..50）、cursor 查询本人授权范围任务。下一页使用 nextCursor 和同一组筛选条件；无需为历史任务解除权限或改写状态。`coordination_task` 仍按 after/limit 分页读取不可变事件。两者补充 queuedSeconds/claimedSeconds、leaseExpiresAt（Unix 秒）、lastHeartbeatAt（ISO 时间）、progressNote、reportId；未知字段不编造。近期节点不含真实租约或会话标识。

仅 coordinator 可调用 `daily_report`，执行者列表中无该工具且直调被拒。协调者自行根据真实事实包产生正文，系统定时器不代写：
- collect：默认按 asOf（可选 ISO 时间戳，缺省服务器当前时间，最多未来 5 分钟）前 24 小时闭区间采集；date、project 可选。显式 windowMode=calendar_day 才按 date/timezone 统计自然日（兼容旧接口，夏令时可能为 23/25 小时）。默认滚动 date 是窗口终点所在的 UTC 日期索引，不影响浏览器显示。动作统计与查询时当前状态分别呈现；缺失事实标为未知，不把自报进展当通过验收。stale_queued 指当前排队达到两小时的任务。
- publish：title、reportMarkdown、requestKey 必填；date、project、taskIds、stats、expectedVersion 可选，windowStart/windowEnd 成对提供时必须是合法 ISO 时间戳、恰好 24 小时、终点最多未来 5 分钟；否则按发布生成时刻自动计算。date 缺省按窗口终点所在的 UTC 日期推导；头部及历史版本均保存 generatedAt/windowStart/windowEnd/windowHours。首次省略或用 0；修订必须传当前版本。每次有效修订保留历史。同一次重试使用同一 requestKey，不得在正文带任何登录链接、令牌或密钥。
- list/get：按授权范围回看归档正文与版本，列表按 limit/after 有界翻页。老板端独立日报页只读查询，不替协调者生成或发布日报。

## 可重复的验收

- **隔离**：安装公司 fork 后，从根运行：
  ```sh
  RUN_COORDINATION_FORK_TESTS=1 SCK_TEST_SURREAL_BIN=/path/to/company-fork/surreal bun test tests/dual-queue.fork.test.ts owner-end/tests/mcp-dual-identity.fork.test.ts owner-end/tests/mcp-agent-access.fork.test.ts
  bun test owner-end/tests/mcp-dual-identity.test.ts owner-end/tests/mcp-agent-access.test.ts owner-end/tests/command-routing.test.ts
  ```
  fixture 使用独立随机端口临时真库、合成授权资料；测试内容包括 HTTP MCP SDK、实际老板云接口及 CLI、双连接并发、同会话跨泳道竞争、过期/吊销重领、旧租约迟到失败、阻塞补充、强制回复、幂等、历史原文及四维分页。数据库连接和测试进程结束后回收。不把隔离实测冒充生产。
- **生产（宿主合成验收）**：记录已确认的同 SHA 发行、部署、执行端版本和实际时间。仅使用隔离项目中 1 位协调者和 2 位合成执行者，收集脱敏的 eventKey/taskId/state/reportId、领取赢家数、落败者无正文、错方向结果。试一次按 sessionId 吊销，不影响另一会话；重领后旧租约不得提交。以阻塞→补指令→交卷待回复→退回→再交→通过走通，翻页回放正文。另走 next、新指令与末次 accept。核对旧 company.work 工具列表与既有工作流未被迁移。最终吊销测试主体，不回删业务审计。不要截图或入库凭据。
- **部署回退**：降回不认识双身份的版本前，先停用本次新建主体、吊销其会话；不要让旧节点把显式执行者按旧身份解释。存量老板/员工连接无需重建。R2 图片直传、永久正文与 LRU 等待阶段二，不计入阶段一验收。

### 日报催报（只读信号，不自动生成）

协调者的 `work_next`、`coordination_progress` 和 `coordination_dispatch(action=accept)` 回执附 `dailyReportHint`。按滚动前 24 小时检查，优先老板催报；过去 24 小时有真实活动且无近 24 小时已发布日报，或最近发布后有新结案/阻塞，则提示待更新，不再等待北京零点或 21 点。原任务优先级及回执不变：先处理受阻和待回复事项，再依据 `daily_report collect` 真实事实编写并 publish；仅协调者能生成日报。若附加提示读取暂时失败，主回执保留并标记 `dailyReportHintUnavailable`，不要冒充已更新。老板通过 `mcp.daily_report.request` 写独立主体催报标记，发布事务按协调者主体、租户、场景及授权项目范围满足所有早于该次发布的待处理催报，不依赖日期键；旧发布重放不会清除更新的请求。

### 老板端跨标签打开日报与任务

在公司老板端同一浏览器配置、同一来源下，已登录时可直接打开日报或协调任务链接，包括关闭原标签之后。有效会话不必先经过登录页或首页；需要续期时在目标页等待。无可用会话时会提示登录，验证通过后只回跳允许的本地页面。浏览器时间（含夏令时）决定显示格式，不改变统计窗口所代表的时间点。旧日报没有精确窗口时会标明未记录。

关闭标签不会退出登录。共用设备请点「退出登录」，其他打开的同源老板端标签会同步登出。不要将浏览器会话内容复制到另一个来源、聊天或报告中。服务端继续核验每一次受保护请求；本地缓存不是权限证明。
