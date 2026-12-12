# 执行端调度与自更新告警

仅投递至 `company/main` 的 `ops_alert → route:incident`。不走老板通知；如果 incident 路由的执行岗或复核岗被改为老板，节点告警留待处理，不进入老板队列。告警只含节点的固定匿名指纹、固定阶段与错误类别、计数或时间，不带数据库报错原文、任务正文、用户资料或凭据。告警补投不等于业务轮正常。DB 不可达时无法即时送达；本机保留待投递事件，通路恢复后重试。

调度 5 连败，或 30 分钟内最近最多 8 个有效轮次有 5 次失败，进入告警。慢轮还看最近完整的 8 个有效轮次：90 分钟内 5 败也告警，避免一次长轮和失败退避把间歇故障挤出 30 分钟窗口。90 分钟容得下一次约 33 分钟长轮，以及其余 7 轮各 140 秒、每轮最多 5 分钟退避；不累加更早的零星失败。至少连续 3 轮成功且不再命中窗口条件才写恢复；人工暂停或全局预算、资源挡住的轮次不算恢复。

自更新每 15 分钟检查。持续暂缓满 2 小时才报，避免短会话的正常延后产生告警。不取消会话、不强制切换；磁盘已经切换不是恢复，必须等后续检查确认运行的是当前目标版本。

## 一次性生产通路演练（仅负责发布的运维）

使用已升级节点的既有 **runner** 配置运行。无额外凭据或权限开通。必须用同一个 UTC 时间戳，命令只产生一组固定签名（兼容 0.13.105 已启动的演练），不改真实调度状态。演练 incident 明确要求仅核对投递，不做生产处置。

```sh
home=${SCK_SERVICE_HOME:-"$HOME/Library/Application Support/SurrealCKCompany"}
export SCK_SERVICE_HOME="$home"
. "$home/bin/bun-runtime.sh"
resolve_bun "$home"
probe=$(date -u +%Y-%m-%dT%H:%M:%SZ)
echo "$probe"
"$BUN" --no-env-file "$home/current/src/runner/alert-smoke.ts" open "$probe" company-incident-smoke
"$BUN" --no-env-file "$home/current/src/runner/alert-smoke.ts" status "$probe" company-incident-smoke
```

等正常调度转成 incident，`status` 回读 `routeEnabled:true, emitted:true, incident:true, severity:"warning", recoveryRecords:0`。不重复选新时间戳，不启用本已关闭的 route，不手工补调度。然后仍使用同一 `probe`：

```sh
"$BUN" --no-env-file "$home/current/src/runner/alert-smoke.ts" recover "$probe" company-incident-smoke
"$BUN" --no-env-file "$home/current/src/runner/alert-smoke.ts" status "$probe" company-incident-smoke
```

回读 `recovered:true, incident:true, severity:"info", recoveryRecords:1` 才算恢复通路通过。相同命令重试不能多开单。恢复记录直接归档到原 incident，不经过待投递队列，以免旧版处理器误开新单；不会自动关单。只可用正常公司流程结束明确标为【演练】的单。

故障诊断：失败退出码 1，标准错误只给 `runner_alert_smoke_failed reason=...`。连接超时或传输中断最多尝试 3 次（单次 15 秒，两次间隔 0.5、1 秒），认证、选库已包含在连接中。连接超时耗尽为 `connect_timeout`；开启时路由不可用或已有其他演练为 `route_or_exercise_exists`；恢复时该演练尚未路由或非当前演练为 `no_routed_exercise`；其余错误为 `query`。连接成功后不自动重放命令；如写入结果不明，用原时间戳运行 `status` 确认，不另起演练。
