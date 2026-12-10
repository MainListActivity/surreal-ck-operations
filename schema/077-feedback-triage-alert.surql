-- 反馈整理最终失败时，公司系统内部（owner-end 定时整理）投递 ops_alert 告警；
-- 沿用既有 incident 汇总路由，非 critical 不升 P0。仅放宽来源枚举，其它约束不变。
DEFINE FIELD OVERWRITE source ON ops_alert TYPE string ASSERT $value IN ['surreal-ck-server', 'surreal-ck-host', 'company-owner-end'];
