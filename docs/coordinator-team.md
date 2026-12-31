# 协调席独占团队（阶段一）

此功能登记/观察**已经存在**的执行者，绝不新建、启动、恢复、唤醒或派工。本阶段不改变现有队列、租期或 MCP Events 订阅。云端 executor 从老板已启用的主体和项目授权动态映射；专属 executor 仅其协调者可见。 `ready` 表示可用或空闲，不证明一个云客户端当前在线；无实际云心跳时 `online` 和 `observedAt` 为 null。没有凭据、对话正文、完整私有路径或其他席位占主信息出现在名册。

## 协调席调用

先用 `coordination_seat(open)` 得到真实活动席位。在对应授权场景调用（历史 default 不可拉团）：

```json
{"action":"discover","coordinatorId":"seat-example"}
{"action":"add","coordinatorId":"seat-example","sessionId":"cloud:synthetic-executor"}
{"action":"inspect","coordinatorId":"seat-example"}
{"action":"remove","coordinatorId":"seat-example","sessionId":"cloud:synthetic-executor"}
```

工具名为 `coordination_team`。读操作返回 `sessions[]`（ID、来源、当前席位可见的项目/场景、状态、可选脱敏元数据）；add/remove 返回 `sessionId, member`。其他席位持有者不可见；add 正确返回不含占主身份的 conflict。有效租约挡住 remove；席位 rebind 迁移成员，close 在同一事务中释放团队。open/get/list 附 `teamSummary: {count,cloud,paseo}`。以上不是亲和度排序。

## 老板管理（云 /api/cmd 与本机 sck owner 同契约）

示例 UUID、项目和席位为占位，不是对生产的操作。先由老板在 Paseo 中创建目标会话。登记不是创建会话，不可用正文/路径/URL 代替标题或 ID。

```sh
sck owner mcp.session_roster.list '{}'
sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","runnerId":"mac-native","projects":["iteration_verify"],"scopes":["product.iterate"],"enabled":true,"title":"合成验收"}'
sck owner mcp.session_roster.force_release '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab"}'
sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","enabled":false}'
```

register 可选非负 `expectedRevision`；停用时只接受 sessionId、enabled:false 和可选 expectedRevision。只有已登记且本节点按完整 UUID 精确 inspect、确认未归档的会话才对协调者可见；不调用 Paseo 的全员列表或聊天记录。缺节点或暂时失联不冒充在线；超 5 分钟的旧观测按 offline 展示。归档或撤回登记即时隐藏，迟到的旧观测不能恢复可见性。强退只释放团队归属，不撤任务、租约或其他主体授权。正式验收应另用独立合成主体，验证后关闭测试席位、移除临时登记、保留审计。
