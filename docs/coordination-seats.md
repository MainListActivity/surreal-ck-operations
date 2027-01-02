# 协调席位与规范

协调者从统一 MCP 入口进入，每个对话打开一个没有租期的席位。席位 ID 是检索键，不是访问凭据。每次调用都会核对当前登录、租户、主体、已授权场景与项目；老板收窄授权时，原令牌和打开的席位不能保留被移除的权限。执行者仍使用已有 work_next / task_submit / task_block 和执行租约。

1. 用 coordination_seat 的 open 传入 scope、projects、requestKey 及客户端对话 ID。例如 `thread_release_01`、`session_demo` 或 UUID；clientKind 是可选显示标签。没有稳定对话 ID 时省略 coordinatorId，以同一 requestKey 重试或用 list 找回服务端分配值。
2. 阅读返回的 playbookMarkdown；后续协调任务、派单、查单、推进与日报均传该 coordinatorId。在 coordination_progress 中发现 playbook.hash 变化，或对话丢失上下文时，用 get 重读全文。工作规范不解释或授予权限。
3. 接手同一主体的工作时，调用 rebind，传 fromCoordinatorId、新 coordinatorId 与 requestKey。会在同一事务中移交全部未结任务；执行者持有的有效租约不中断，已结历史不迁移。仅空席位可 close，操作退役后不会自动复活。存量无标记的任务与日报使用 `default`；新单不可在 default 建立。
4. 老板端「协调任务 → 协调规范」可编辑全局、场景及项目层，预览最终文本并恢复默认。云端与本地老板命令一致：mcp.playbook.get / set（expectedVersion、requestKey），mcp.coordination.seat.list / rebind / close。保留旧的老板直派命令；新任务未指定席位时绑定该主体、场景和项目的明确收件席，而不是把新数据混入历史 default。老板侧可按 coordinatorId 筛任务。

### 执行者领单规范与指纹

老板在「协调规范」中切换协调者/执行者。也可 `sck owner mcp.playbook.get '{"identity":"executor","projects":["sck_company"]}'`；写入沿用 `mcp.playbook.set`（`identity:"executor"`、`layer:"global"|"project"`、项目层传 `key`），必须携带 `expectedVersion` 和唯一 `requestKey`，`value:null` 只恢复指定层。两种身份共享版本号，但从各自的全局与已授权项目合成正文。原有根级全局/场景/项目字段仍指协调者；协调者专属安全边界不夹带进执行者规范。

老板的 `hash`、`playbookHash` 和席位的 `playbookHash` 均取**同一生效 Markdown** 的 UTF-8 SHA-256 前 16 个十六进制字符。比较时传相同场景和项目；无参自升级预览默认当前租户已注册的 sck_company，显式 `projects:[]` 只预览全局/场景。执行者 `work_next(claim:true)` 返回 `playbook:{hash,version,markdown}`；缓存全文后传 `knownPlaybookHash`，正文未变即省略 markdown。丢失上下文可不传再次取全文。未获任务或纯进度心跳不额外灌入模板。
