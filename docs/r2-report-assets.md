# 双身份 · 图文自测报告（阶段二）

在保留原阶段一租约和回复流程的条件下，只有明确登记 executor 且持本会话有效租约的执行者可以用新工具 `report_assets_prepare`。现有 company.work 与旧员工不增加这个工具。新增 MCP 工具总计 1 项。

## 执行者

1. 正常 `work_next(claim=true)` 领取指令。实施并真实自测，截图先做脱敏，不得上传密码、会话凭据、客户真实资料。
2. 对截图原始文件逐个算字节数、SHA256，调用：
   ```json
   {"taskId":"<已领取任务>","leaseId":"<当前有效租约>","requestKey":"upload-01","files":[{"filename":"screen.png","contentType":"image/png","sizeBytes":12345,"sha256":"<64位十六进制摘要>"}]}
   ```
   类型只允许 PNG/WebP/JPEG，单图 2 MiB，单任务 10 张及 10 MiB（多批同样累加）。请求键只用于同一批重试（签发重试窗口 30 秒，超窗不延长原预留；避免服务超时后无限复活旧对象）。收到签发地址后尽快上传，上传权有效十分钟。工具返回 `assets[]` 中的 `assetId / uploadUrl / headers`。按返回的 PUT 地址与每项 headers **原样传输原始字节**，不使用 multipart，不改压缩或编码；不得把地址及请求头写入报告或共享日志。URL 所允许的单对象、请求方法、字节、类型及摘要均被绑定。
3. 所有上传成功后 `task_submit` 同一期租约带 `reportMarkdown`、`assetIds` 和可选的 `assetHints`（每项 `{assetId,localHint:{hostId,path}}`）。正文 `![现象截图](asset://<assetId>)`，列明实际操作、期望及实测结果；签名地址不能写入正文。必须确保正文所有引用与清单相符，HEAD 失败仍保留本次租约，不假报成功。localHint 只是给同机读者的提示，服务不读取该路径。
4. 文字报告可不含图片，保持原交卷兼容。交后等待协调者回复；不派第三方公司 QA。需补充时协调者明确退回，按新租约重新作业。

## 审阅和淘汰

`coordination_task` 与已认证老板端的 `mcp.coordination.audit` 在各自原授权过滤之后返回完整正文及相应的 `reportMarkdown`、`assets[]`（含 sha256，图片可用时 downloadUrl，可选 localHint）。后端临时生成十分钟 GET 地址，在返回中替换 asset://，数据库不可变文本仍为原引用。浏览器可复制渲染 Markdown；本机 CLI 无 R2 凭据时仍可查看原报告及明确不可用占位。

使用固定独立对象前缀 `reports/v1/<任务UUID>/<资产UUID>`，不扫描/删除其他 R2 对象。生产 VPS 仅服务进程读取 `/opt/sck-owner/secrets/r2-reports.env`（本人拥有、0600、拒绝 symlink），缺失/错误配置图像操作 fail closed，文字交卷仍然有效。不把任何密钥或签名链接写入 SurrealDB。已签发的对象级短效地址仍可能在原十分钟期限内有效，MCP 会话吊销阻止后续签发/交卷，不声称能即时撤销已发 R2 HTTP 地址。服务不新增或修改任何定时作业，不让额外定时进程读取配置。每次有效租约的 report_assets_prepare 在预留前有界清扫超期 pending，并在容量压力或已有回收标记时继续回收；有图 task_submit 在事务确认后有界回收到 80% 低水位。pending 的最后签发窗口及宽限期内禁止删除。容量含 pending、active 和未确认删除的对象，超过上限/新分配将超过上限时只清理已结案的最久未访问图片，目标 80%（默认 2 GiB → 1.6 GiB）。未回复/未结案、签发的读链接保护期内的图片不删除。容量不足则拒绝新申请，绝不删正文或保护中的图。DELETE 未确认成功仍计入占用，下一次正常授权请求继续重试；淘汰后正文引用返回占位。无正常请求时代码不额外启动后台作业；极端孤儿可由 Bucket 原生生命周期兜底，但须仅针对隔离且可证明为孤儿的范围；不能对 active/未回复图片的整个前缀设全量过期规则。本轮不配置或修改生产 Bucket 生命周期。

## 验收（隔离与生产分开）

隔离 fork 与本地兼容 HTTP 存储端：
```sh
RUN_COORDINATION_FORK_TESTS=1 SCK_TEST_SURREAL_BIN=/path/to/company-fork/surreal bun test tests/dual-report-assets.fork.test.ts owner-end/tests/mcp-dual-identity.fork.test.ts
bun test tests/r2-report-store.test.ts owner-end/tests/mcp-r2-report-host.test.ts owner-end/tests/mcp-dual-identity.test.ts
```

生产仅宿主在同 SHA 下创建合成测试主体，使用实际 R2：
- 合成 PNG 一张，申请 upload，改大小、类型、字节、对象路径须拒绝，再原样 PUT 成功；第二次 PUT 不得覆盖。
- HEAD 未上传/错误图片交卷失败且租约不消费。成功交卷后只允许原协调者/老板授权查询并看到完整 Markdown 与可用只读图；无关执行者、跨项目、错租约拒绝。
- 查询必须刷新访问时间，正向 GET 能读回原始 SHA，篡改链接/过期后拒绝（10 分钟）。
- 2 GiB LRU 不填满生产 bucket；容量压力在隔离真库用小上限做出可核验实际淘汰，检查待回复保护/DELETE 失败不虚扣/原文字保留。宿主仅确认生产配置上限与正常请求触发回收机制就绪，不新增 2 GiB 假图。
- 记录真实 HTTP 状态/字节数/摘要/生命周期状态；不要记录 URL、签名、headers 或配置值。合成主体会话吊销，报告原文按设计保留。生产正向若无法操作则明确待验。
