# 协调席独占团队与会话任务（阶段一、二）

名册与团队功能只登记/观察**已经存在**的执行者，不创建、不启动、不恢复会话。阶段二允许对明确的既存、已绑定、空闲 Paseo 目标发送一次版本绑定提示；不改变既有 MCP Events 订阅或租期。云端 executor 从老板已启用的主体和项目授权动态映射；专属 executor 仅其协调者可见。 `ready` 表示可用或空闲，不证明一个云客户端当前在线；无实际云心跳时 `online` 和 `observedAt` 为 null。没有凭据、对话正文、完整私有路径或其他席位占主信息出现在名册。

## 协调席调用

先用 `coordination_seat(open)` 得到真实活动席位。在对应授权场景调用（历史 default 不可拉团）：

```json
{"action":"discover","coordinatorId":"seat-example"}
{"action":"add","coordinatorId":"seat-example","sessionId":"cloud:synthetic-executor"}
{"action":"inspect","coordinatorId":"seat-example"}
{"action":"remove","coordinatorId":"seat-example","sessionId":"cloud:synthetic-executor"}
```

工具名为 `coordination_team`。读操作返回 `sessions[]`（ID、来源、当前席位可见的项目/场景、状态、可选脱敏元数据）；add/remove 返回 `sessionId, member`。其他席位持有者不可见；add 正确返回不含占主身份的 conflict。有效租约挡住 remove；席位 rebind 迁移成员，close 在同一事务中释放团队。open/get/list 附 `teamSummary: {count,cloud,paseo}`。阶段二的 recommend 仅排序本席可派工成员；旧未绑定名册记录仍可发现，dispatchable=false。

## 老板管理（云 /api/cmd 与本机 sck owner 同契约）

示例 UUID、项目和席位为占位，不是对生产的操作。先由老板在 Paseo 中创建目标会话。登记不是创建会话，不可用正文/路径/URL 代替标题或 ID。

```sh
sck owner mcp.session_roster.list '{}'
sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","runnerId":"mac-native","projects":["iteration_verify"],"scopes":["product.iterate"],"enabled":true,"title":"合成验收"}'
sck owner mcp.session_roster.force_release '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab"}'
sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","enabled":false}'
```

register 可选非负 `expectedRevision`；停用时只接受 sessionId、enabled:false 和可选 expectedRevision。只有已登记且本节点按完整 UUID 精确 inspect、确认未归档的会话才对协调者可见；不调用 Paseo 的全员列表或聊天记录。缺节点或暂时失联不冒充在线；超 5 分钟的旧观测按 offline 展示。归档或撤回登记即时隐藏，迟到的旧观测不能恢复可见性。强退只释放团队归属，不撤任务、租约或其他主体授权。正式验收应另用独立合成主体，验证后关闭测试席位、移除临时登记、保留审计。

## 阶段二：任务参与范围与会话选择

新协调任务冻结参与者集合。省略 participantSessions 使用创建时本席中符合项目授权的全部可派工成员；传空数组表示空集合，不能向团外派发。老板新建直接交协调者的任务，首次派发才冻结该团队。历史未带新标记/选择字段的在途任务保留已领取 OAuth 租约与原作者的提交、阻塞、返工和验收路径，不自动改写或重派。

```json
{"action":"recommend","coordinatorId":"seat-example","project":"iteration_verify","modules":["src/runner"],"taskType":"bugfix","message":"修复会话调度重试"}
{"coordinatorId":"seat-example","project":"iteration_verify","title":"合成核对","message":"准备独立生产验证","requestKey":"example-create","participantSessions":["cloud:synthetic-executor"]}
{"coordinatorId":"seat-example","taskId":"example-task","action":"dispatch","expectedVersion":1,"requestKey":"example-dispatch","message":"按冻结标准测试","executorSessionId":"cloud:synthetic-executor","modules":["src/runner"],"taskType":"bugfix"}
{"claim":true,"project":"iteration_verify","executorSessionId":"cloud:synthetic-executor"}
{"taskId":"example-task","leaseId":"example-lease","requestKey":"example-submit","reportMarkdown":"合成测试回执","touchedModules":["src/runner/company.ts"]}
```

示例只是字段形状；真实 taskId/leaseId/seat 只能使用服务器回执。新派工显式 executorSessionId 须同时在本席实时成员与任务快照；旧 executorSub 在新任务上仅映射经核准的 cloud 会话，不凭此扩大团队。逻辑 Session ID 与 OAuth sid 是不同维度：默认 cloud:<identityKey>，Paseo 必须由老板为既有会话登记 executorSub 绑定。多个已绑定逻辑会话可以在同一 OAuth 会话并行，一个逻辑 Session 仅一个活跃租约；不同 OAuth sid 不会取得对方租约。多租约下普通工具没有唯一租约时不自动续期，使用明确 work_next(progressTaskId,leaseId,progressNote,executorSessionId) 续期。交卷/阻塞使用准确 leaseId 和发起认领的 OAuth 身份。

模块与类型只接受有限技术标识；模块数组最多 32，历史文本仅存有限技术词典分类，不复制指令或报告正文到亲和度记录。推荐输出 0..1 score 与 scoreBreakdown（moduleOverlap、textSimilarity、specialty、efficiency、load）、实测 completed/firstPassRate/reworkCount/elapsedSeconds/activeTasks/highRoundTasks 和风险提醒；没有历史时 firstPassRate/elapsedSeconds=null。最多使用近期 200 条授权历史，不调用本地模型、不做 Embedding。

老板登记既存 Paseo 会话可额外传 executorSub，必须是同租户已有已启用执行者，且具备所登记全部项目与场景权限（不允许由协调者创建、提升主体）。之前已登记但未绑定主体的 Paseo 仅显示名册，不能领取或唤醒。新增字段示例：

```sh
sck owner mcp.session_roster.register '{"sessionId":"paseo:6aa53eab-29fd-4c2d-97a1-69177e52e7ab","runnerId":"mac-native","executorSub":"synthetic-existing-sub","projects":["iteration_verify"],"scopes":["product.iterate"],"enabled":true,"title":"合成验收"}'
```

显式派给 Paseo 的 dispatch/supplement/rework/next 先提交 queued，再提交内部受控作业。仅向已登记、非归档、当前 idle/closed、无待确认项的既有 UUID 发送带四项定位字段的固定提示，不发送任务正文。结果 wake.status 可能为 sent/busy/needs_attention/archived/forbidden/offline/failed/pending，任务不因失败被回滚；普通 cloud Events 不收到 Native 目标的通知。生产验收必须用隔离合成会话，禁止触发私人会话；如果执行端未登记或没有现成合成会话则报告真实缺口。
