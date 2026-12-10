# 公司 MCP：源站脱敏回执

`company_ops(taskId, tool="ops_origin_backup_summary", args={"limit":3})`。仅限持有有效租约、项目为 `surreal_ck`、通过现有生产 ops 配置授权的任务。limit 可省略（3），范围 1–10，拒绝其它参数。沿用公司作业及计次；返回 pending 时用同身份的 `company_job(jobId)` 等待，不重复扣次。需要老板确保已有一个绑定到当前 MCP 主体 provider 的复核租约，且覆盖首次验证与 19:45 UTC 备份后回执核对。

## 主机安装（仅由负责人执行）

在主机上从本 PR 已合入的**精确提交**取得下列两个文件，放到经核对的暂存目录。核对交付报告给出的两个 SHA-256 再执行。不要再次运行 origin agent 的全量安装脚本，不改现有 forced-command、密钥、sshd、端口、group、timer、单元或运维白名单之外的权限。

```sh
# 在暂存目录内，以 root 执行；不需要密钥值。
getent passwd sckops >/dev/null
getent passwd ubuntu >/dev/null
id -nG sckops | tr ' ' '\n' | grep -Fx systemd-journal
test -x /usr/local/bin/sck-origin-agent
test ! -e /usr/local/bin/sck-origin-agent.pre-backup-summary
test ! -e /etc/sudoers.d/sck-origin-backup-metadata
# 仅校验语法；不执行备份、导出或 R2 请求。
python3 -I -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' sck-origin-agent.py
visudo -cf sck-origin-backup-metadata.sudoers
cp -p /usr/local/bin/sck-origin-agent /usr/local/bin/sck-origin-agent.pre-backup-summary
install -o root -g root -m 0755 sck-origin-agent.py /usr/local/bin/.sck-origin-agent.backup-summary
mv -T /usr/local/bin/.sck-origin-agent.backup-summary /usr/local/bin/sck-origin-agent
install -o root -g root -m 0440 sck-origin-backup-metadata.sudoers /etc/sudoers.d/sck-origin-backup-metadata
visudo -c
stat -c '%U:%G %a %n' /usr/local/bin/sck-origin-agent /etc/sudoers.d/sck-origin-backup-metadata
sha256sum /usr/local/bin/sck-origin-agent /etc/sudoers.d/sck-origin-backup-metadata
# 验收走强制命令的同一程序。不要直接运行 --backup-metadata（中间值含摘要）。
sudo -n -u sckops /usr/bin/env 'SSH_ORIGINAL_COMMAND={"op":"backup_summary","limit":3}' /usr/local/bin/sck-origin-agent
```

期望权限 `root:root 755` 和 `root:root 440`，实装哈希与发布清单一致。最后一条输出 `ok:true,schemaVersion:1`。DB 尚无新格式回执时 `receiptStatus=missing` 合法；若已存在但报 `unavailable`，先核对现有目录属主和原本读取权限，不放宽。该 sudoers 只允许既有受限账户以 **ubuntu（非 root）** 执行指定的隔离 Python 调用，实际读取两个指定目录和 Hono 元数据。不向执行者提供 SSH。测试输入不能指定 host、unit、命令、路径或凭证。

回滚：由 root 删除新 sudoers 文件，校验 `visudo -c`，将 `/usr/local/bin/sck-origin-agent.pre-backup-summary` 原子恢复到原路径，不重启服务。

## 读数与证据边界

- 备份：两条固定 unit 按 systemd invocation 关联历史开始、结束、退出状态与生产者成功日志。只读两个已登记回执目录；文件名和 R2 对象键需匹配当前两类生产者规范，不返回桶、remote、目录、哈希原值或日志。没有可靠证据的字段为 null，回执损坏和缺失区分。退出码由 main-process systemd 状态取证，不将日志成功冒充退出成功；历史 journal 缺行可导致空字段。
- `sha256MatchesReceipt` 比较同一对象的生产者回读证据与回执；会议用日志回读 SHA 与大小，DB 成功日志在生产者完整回读后才输出。它不是对 R2 的新读回，不能替代 #646 每周完整性巡检，不能证明可恢复性或数据库事务静默。
- Hono：`systemctl show` 固定属性取 MainPID、入程时间和 NRestarts。只读取实际 PID 的 cwd 链接以及已存在的发布状态元数据中的 release ID／SHA，不读取进程环境或发布配置。前后同一 invocation 才采信；若不能佐证正在运行的版本就返回 null，不能把前端版本或 current 链接代替运行版本。
- 监控：两条固定 timer 的启用与最近触发；对应 service 最近终态和主进程退出码。未运行返回 null；systemd 可把巡检退出码 10 作为允许退出，因此必须看原始退出码，不只看 Result。
- 生产复核需两次独立 MCP 调用（不是手工执行命令代替）。第一次在部署与安装完成之后；第二次在 19:45 UTC 的 v1 备份真实成功后，核对新的文件名、同次的对象和报告状态。#646 freshness/integrity 的首跑仍由主机负责人执行，独立验收。
