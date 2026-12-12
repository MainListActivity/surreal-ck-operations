# D64：仅备份摘要的调度通道

代码发布不创建员工、不改路由、不启用通道。角色相同也不会回退给其它 provider。专用路由和编制任一关闭、缺失或配置不符，已有任务也不发新租约。工具名是 `ops_origin_backup_summary`，路由类型是 `ops-origin-backup-summary`（路由不接受下划线）。限定显式 project:surreal_ck、仅执行、老板复核；不能写业务数据、审批、发布。固定定义只允许一个活动任务，跨节点争用同一公司库席位；认领后一轮总时限 900 秒，普通心跳不得延长硬上限。没有默认领取，未接单和过期轮次不收尾。

## 准备（已有管理权限的发布运维；非 dot MCP 命令）

1. 在实际目标原生节点确认已切到本次发布版本、节点心跳正常。修改现有 `$SCK_NATIVE_CONFIG` 仅合并一个 commands 条目：`"chatgpt-dot":["<serviceHome>/sandbox/launch.sh","<现有固定 Bun 的绝对路径>","<serviceHome>/current/src/runner/cloud-lane/main.ts","chatgpt-dot"]`；models 添加 `"chatgpt-dot":["default"]`。Linux 遵循已有 external 隔离启动器。无需 provider 密钥、网页 profile 或 Devin 会话。按原生服务的正常变更流程排空并重启以加载该文件。不要覆盖现有 providers。
2. 使用现有受权管理身份登记编制（初始必须禁用），无需人工创建 employee 实例，正常派工时才分配：
   ```sh
   sck owner def.ensure '{"id":"chatgpt-dot-backup-summary","role":"engineering","provider":"chatgpt-dot","model":"default","maxInstances":1,"quotaLimited":false,"enabled":false}'
   sck owner route.save '{"type":"ops-origin-backup-summary","label":"D64 生产备份摘要","executorRole":"engineering","reviewerRole":"owner","code":false,"hold":false}'
   ```
   `route.save` 会启用任务类型（不代表员工可执行），不要用它覆盖已有不同定义。专属机器账户的主体、公司任务绑定另见开户操作，不复用老板个人 sub。此时先建立隔离 canary 任务，随即执行 `sck owner route.disable '{"type":"ops-origin-backup-summary"}'`；全程保持编制关闭。不要对普通业务任务改类型。
3. 默认关闭验收：全局调度未暂停，唯一专用合成任务为 ready 且执行消息未被扣住，至少两个正常完成且未被全局条件挡住的调度 tick 后，受权运维用 `sck owner task.detail '{"taskId":"<canary>"}'` 核对该任务状态 ready、无在途员工、无 claim 审计；用 `sck owner def.list '{}'` 及 `sck owner route.list '{}'` 核对指定编制与路由均 enabled=false。节点心跳不等于调度 tick。`task.pause` 暂停的是全局调度；只隔离一张单用 `task.stop` 的 `hold:true`，并确认 `heldMessage`。只保留目标行和非敏感固定字段，不分享其它任务正文或人员资料。仅“列表为空”不是此项验收。未获机器身份和 canary 批准前保持关闭。
4. 小流量验证时，在所选服务 `private/runtime-routes.json` **合并** `routes["chatgpt-dot"]="native:<已核验节点 ID>"`，保持 version=1 及已有映射；不配置时不允许任何执行端（含 Paseo）接管。确认已获得操作授权、仅一张目标合成单可派发及完成绑定后，才用上面的精确 `route.save` 启用该路由，再运行 `sck owner def.enable '{"id":"chatgpt-dot-backup-summary"}'`。这两项均属于运行时权限配置，单纯发布代码不会隐式完成。不要在 agent 沙箱尝试访问老板令牌或绕过管理入口。
5. 回退：`sck owner def.disable '{"id":"chatgpt-dot-backup-summary","reason":"D64 canary 结束"}'`，`sck owner route.disable '{"type":"ops-origin-backup-summary"}'`，再移除该单个 runtime 路由（保留其它项）。已发出的轮次在关闭后拒绝新的轮次操作；租约受服务端截止时间限制。关闭不等于取消关闭前已开始的主机只读操作。
