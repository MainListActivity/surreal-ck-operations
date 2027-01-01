# 执行会话指令历史（0.13.191）

入口：**老板端 → 协调任务 → 执行会话指令历史**。也可直接打开
`#coordination-tasks?view=session-history&sessionId=cloud%3Aexec-jiji-ops`。日期与时间采用查看者客户端时区。

老板命令（本机 CLI、云端 `/api/cmd` 同名）：
```sh
sck owner mcp.session_roster.history '{"sessionId":"cloud:exec-jiji-ops","project":"sck_company","limit":10}'
```
合法协调者：`coordination_team({"action":"history","coordinatorId":"<自己的活跃席位>","executorSessionId":"cloud:exec-jiji-ops","project":"sck_company","limit":10})`。
`eventAction` 可选；使用返回的 `nextCursor`（保留原过滤条件）向后翻页，或只传同一会话与 `eventKey` 精确读取 `event.message`。
推荐的 `recentEvidence` 固定最多三条，每条只含事件键、时间、任务、项目、动作与摘要。

* 数据源仅公司不可变的双身份审计：协调者发给执行者的 `dispatch/supplement/rework/next/accept/nudge`（必须有正文）。不读取私人会话、模型系统提示、老板私聊、员工报告或底层 runner 记录。
* 老板限定配置租户。协调者仍须有本人活跃席位，只能读该席位**当前授权场景和项目**；在这些范围内不限制历史发送方或席位。执行者没有此工具。查全文、分页、推荐均复用同一归属和脱敏规则。
* 优先使用事件自身的逻辑会话；旧版云定向可用同租户内无歧义的稳定主体映射。公共池资格不是收到指令的证明，必须有同一指令轮次内的真实认领。历史证据不足的行不猜、不按“任务现在由谁负责”反推。
* `messageLength` 按脱敏后的 Unicode 码位计数，摘要最大 144 个码位。只替换有值的凭证片段、签名 URL、编码凭证、Cookie / 认证头及多行私钥块；无凭据的路径、占位示例和普通段落不会因缩进而被隐藏。原审计不会被修改。任务标题与模块来自同租户、同任务、同项目/场景的任务元数据。
