# 全公司日报：启用、订阅、停用

每日只新增一份租户级报告。默认固定 PST（UTC−08:00），不随夏令时改变。每天 08:00 UTC 通知上一日 24 小时的活动，午夜边界事件属于新窗口。老板手动请求则取当前时刻往前 24 小时，修订当前 PST 日期那一份。无真实协调动作不发事件、不写空报。已在途报告不影响编码领单或租约。

## 老板上线操作（不会由发布过程自动执行）

先运行 `sck owner mcp.daily_report.config.get '{}'` 读取 revision。确认目标是在本租户已登记、已启用且有 sck_company 项目的 executor。例如首次授权（仅在 revision 确实为 0 时）：

```sh
sck owner mcp.daily_report.config.set '{"reporterIdentityKey":"exec-jiji-ops","minuteOfDay":0,"expectedRevision":0,"requestKey":"daily-writer-enable-01"}'
```

同名命令也能在生产老板端 `/api/cmd` 调用。结果只含租户、配置版本、绑定代数、公开主体及 UTC 时间，不签发凭证。更改出报时刻只更改 minuteOfDay（0 至 1439，固定 PST），不会作废已同意的专用订阅。收回能力时传 `reporterSub:null`、刚读到的 expectedRevision 与新 requestKey；收回后再开启，需要重新确认日报事件绑定。真实主体权限只由老板操作，旧主体、旧编码订阅和已有队列都不由升级过程改动。

随后在**同一执行者连接**启用独立的 MCP Events **daily_report.due** 订阅，过滤参数 `{"project":"sck_company"}`。原 dual.task.available 不需修改，不能把它换成日报事件。若 Dot 尚未列出新事件，请刷新该连接的工具/事件列表，确认新主笔身份后再单独创建事件触发；未成功创建前不要称生产唤醒已验收。日报订阅和授权范围独立，不能复用任务订阅 ID、已验证的绑定或回调签名。

日报触发动作：“仅当收到 daily_report.due（项目 sck_company）时，取事件 idempotencyKey 调 daily_report collect，按项目整理事实，分开已验收、待回复、阻塞及取消，正文时间使用完整 ISO-8601 UTC。保留同一事件键，原样传 stats/taskIds，另外生成提交幂等 requestKey，带 expectedVersion、title/reportMarkdown 调 publish。不要调 work_next，不派单，不回填过期窗口，不更新任何任务。”

老板页面的“立即更新今日日报”是手动唤醒，已传达不是已写成。所有旧分席日报仍保留历史；不是主笔的协调者不能将旧日报变成可写的新报告。可在老板端比较未配置、无活动、等待送达、已送达、已实际归档，审核日期、窗口、修订与项目分组。生产闭环需要已授权主笔与真实专用订阅的事件/报告回执，仅有 CI 或一次预览不代表已送达。
