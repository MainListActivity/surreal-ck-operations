# 公司线上告警入口

迁移 075 在 `company/main` 定义 `ops_alert_writer` RECORD access，不需 IdP 或 JWT 系统岗位。待迁移和执行端发布后，由公司库运维人员使用 migrator/Owner 会话，在正确的 namespace/database 中用**绑定参数** `$key` 开通或轮换专用高熵密钥：

```surql
UPSERT ops_alert_writer_credential:origin SET secret_hash = crypto::argon2::generate($key) RETURN NONE;
```

不要把密钥写入 SQL 文本、命令行参数、日志或任务。仅将明文配置到生产者的服务端秘密配置 `OPS_ALERT_COMPANY_KEY`。其余配置为 `OPS_ALERT_COMPANY_URL`（HTTPS 基址）、`OPS_ALERT_COMPANY_NS`（默认 `company`）、`OPS_ALERT_COMPANY_DB`（默认 `main`）、`OPS_ALERT_COMPANY_ACCESS`（默认 `ops_alert_writer`）。紧急撤销可删除凭证记录；已经签发的短期 token 不会因更改哈希立即失效。

生产者通过 HTTP `POST /rpc` 调用 `signin [{NS, DB, AC: 'ops_alert_writer', key}]`。之后加上 Bearer token、`surreal-ns`、`surreal-db` 请求头，执行参数化的 `query`：

```surql
fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at);
```

- `source` 为 `surreal-ck-server` 或 `surreal-ck-host`；`key` 为 1–200 字符的稳定键；禁止将客户、付款或凭证标识拼入 key。
- `severity` 为 `critical`、`warning` 或 `info`；`title` 至多 200 字符，只传固定诊断标题，不拼接请求或原始错误；`occurred_at` 为 ISO 时间，调用时转换为 datetime。
- `detail` 为不超过 4 KiB 的对象。生产者先脱敏并限长。数据库只保留已知诊断字段中的 32 位整数、布尔值和受限状态（如 Paddle 环境和 systemd 退出状态），不落库自由文本、凭证、嵌套值或原始载荷。标题触发敏感模式时替换为通用通知。
- schema 077 额外接受完整的生产发布详情：`run_url` 只接受 `MainListActivity/surreal_ck` 的 GitHub Actions run 链接（可带 job 或 attempt），`target_sha` 必须为 40 位十六进制，`state` 和 `note` 必须是预定义值；任一个无效即不保留这一组，且不会保留其额外字段。
- 函数只写入队列并返回 NONE，不代表已经派工。写入身份无法读取告警、凭证或任务，无法修改既有告警或创建任务。只允许新增投递，避免只写客户端通过探测聚合或更新返回值获得既有内容。

执行端将投递与聚合、任务写入放在同一事务，按 `(source,key)` 复用未关闭任务，保留首次时间、最近时间、累计次数和最新脱敏详情。任务 `done` 或 `void` 后，下一次收到的报告开启新任务并从 1 计数；关单前已入队的报告仍归原任务。工程岗核查线上故障和恢复；QA 独立复核影响与恢复证据。该路线默认只诊断，不授予代码或生产操作权限；`critical` 新任务标题标记 `[P0]`。备份、Paddle 与其他告警分别附相应手册。
