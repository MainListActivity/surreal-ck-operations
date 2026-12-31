# 协调席位与规范

协调者从统一 MCP 入口进入，每个对话打开一个没有租期的席位。席位 ID 是检索键，不是访问凭据。每次调用都会核对当前登录、租户、主体、已授权场景与项目；老板收窄授权时，原令牌和打开的席位不能保留被移除的权限。执行者仍使用已有 work_next / task_submit / task_block 和执行租约。

1. 用 coordination_seat 的 open 传入 scope、projects、requestKey 及客户端对话 ID。例如 `thread_release_01`、`session_demo` 或 UUID；clientKind 是可选显示标签。没有稳定对话 ID 时省略 coordinatorId，以同一 requestKey 重试或用 list 找回服务端分配值。
2. 阅读返回的 playbookMarkdown；后续协调任务、派单、查单、推进与日报均传该 coordinatorId。在 coordination_progress 中发现 playbook.hash 变化，或对话丢失上下文时，用 get 重读全文。工作规范不解释或授予权限。
3. 接手同一主体的工作时，调用 rebind，传 fromCoordinatorId、新 coordinatorId 与 requestKey。会在同一事务中移交全部未结任务；执行者持有的有效租约不中断，已结历史不迁移。仅空席位可 close，操作退役后不会自动复活。存量无标记的任务与日报使用 `default`；新单不可在 default 建立。
4. 老板端「协调任务 → 协调规范」可编辑全局、场景及项目层，预览最终文本并恢复默认。云端与本地老板命令一致：mcp.playbook.get / set（expectedVersion、requestKey），mcp.coordination.seat.list / rebind / close。保留旧的老板直派命令；新任务未指定席位时绑定该主体、场景和项目的明确收件席，而不是把新数据混入历史 default。老板侧可按 coordinatorId 筛任务。
