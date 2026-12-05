DEFINE TABLE IF NOT EXISTS ops_alert_writer_credential SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS secret_hash ON ops_alert_writer_credential TYPE string;

DEFINE ACCESS IF NOT EXISTS ops_alert_writer ON DATABASE TYPE RECORD
  SIGNUP NONE
  SIGNIN {
    LET $hash = SELECT VALUE secret_hash FROM ONLY ops_alert_writer_credential:origin;
    IF $hash = NONE OR !crypto::argon2::compare($hash, <string>$key) {
      THROW 'ops-alert:denied';
    };
    RETURN ops_alert_writer_credential:origin;
  }
  DURATION FOR TOKEN 10m, FOR SESSION 15m;

-- 只保留已知诊断计数和受限状态，不接收错误正文、请求体、标识符或嵌套对象。
DEFINE FUNCTION OVERWRITE fn::ops_alert_safe_detail($detail: object) -> object {
  RETURN object::from_entries(object::entries($detail).filter(|$entry|
    ($entry[0] IN ['attempts', 'consecutive', 'consecutiveFailures', 'count', 'durationMs', 'exitCode', 'failures',
      'httpStatus', 'missingCount', 'missingEvents', 'retryable', 'status', 'threshold', 'windowMinutes']
      AND (type::is_bool($entry[1]) OR
        (type::is_int($entry[1]) AND $entry[1] >= -2147483648 AND $entry[1] <= 2147483647)))
    OR ($entry[0] = 'kind' AND $entry[1] IN ['signature', 'processing'])
    OR ($entry[0] = 'environment' AND $entry[1] IN ['sandbox', 'production'])
    OR ($entry[0] = 'Result' AND $entry[1] IN ['success', 'exit-code', 'signal', 'core-dump', 'watchdog',
      'timeout', 'resources', 'protocol', 'start-limit-hit', 'oom-kill'])
    OR ($entry[0] = 'ExecMainStatus' AND type::is_string($entry[1]) AND string::matches($entry[1], '^[0-9]{1,3}$'))));
} PERMISSIONS FULL;

-- 字符串 ID 是待处理的投递；[source, key] ID 是执行端专有的聚合。写入身份不能通过
-- UPSERT 修改任一既有行；也不能构造聚合 ID 或填写任务关联。
DEFINE TABLE IF NOT EXISTS ops_alert SCHEMAFULL PERMISSIONS
  FOR select, update, delete NONE
  FOR create WHERE $access = 'ops_alert_writer' AND $auth = ops_alert_writer_credential:origin
    AND type::is_string(record::id(id)) AND task = NONE AND count = 1
    AND first_at = NONE AND last_at = NONE;
DEFINE FIELD IF NOT EXISTS source ON ops_alert TYPE string ASSERT $value IN ['surreal-ck-server', 'surreal-ck-host'];
DEFINE FIELD IF NOT EXISTS key ON ops_alert TYPE string ASSERT string::len($value) IN 1..=200;
DEFINE FIELD IF NOT EXISTS severity ON ops_alert TYPE string ASSERT $value IN ['critical', 'warning', 'info'];
DEFINE FIELD IF NOT EXISTS title ON ops_alert TYPE string
  VALUE IF string::matches($value, '(?i)([[:cntrl:]@]|https?://|bearer|password|secret|token|api[-_ ]?key|signature[=:]|[a-z0-9_+/=-]{32,})') {
    '线上告警（标题已脱敏）'
  } ELSE { string::trim($value) }
  ASSERT string::len($value) IN 1..=200;
DEFINE FIELD IF NOT EXISTS detail ON ops_alert TYPE object FLEXIBLE VALUE fn::ops_alert_safe_detail($value);
DEFINE FIELD IF NOT EXISTS occurred_at ON ops_alert TYPE datetime;
DEFINE FIELD IF NOT EXISTS received_at ON ops_alert TYPE datetime
  VALUE IF $access = 'ops_alert_writer' { time::now() } ELSE { $value };
DEFINE FIELD IF NOT EXISTS count ON ops_alert TYPE int DEFAULT 1;
DEFINE FIELD IF NOT EXISTS first_at ON ops_alert TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS last_at ON ops_alert TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS task ON ops_alert TYPE option<record<task>>;
DEFINE INDEX IF NOT EXISTS ops_alert_pending ON ops_alert FIELDS task, received_at;

DEFINE FUNCTION OVERWRITE fn::ops_alert_report($source: string, $key: string, $severity: string,
  $title: string, $detail: object, $occurred_at: datetime) {
  IF string::len($title) > 200 OR bytes::len(<bytes>type::string($detail)) > 4096 {
    THROW 'ops-alert:input-too-long';
  };
  CREATE ops_alert SET source = $source, key = $key, severity = $severity, title = $title,
    detail = $detail, occurred_at = $occurred_at, received_at = time::now() RETURN NONE;
  RETURN NONE;
} PERMISSIONS WHERE $access = 'ops_alert_writer' AND $auth = ops_alert_writer_credential:origin;

INSERT IGNORE INTO route [{ id: route:incident, label: '线上告警', executor_role: 'engineering',
  reviewer_role: 'qa', code: false, execute_body: NONE, review_body: NONE, next: NONE,
  hold: false, enabled: true, updated_at: time::now(), updated_by: 'system' }];

-- 保留关单时刻，避免排队期间已经收到的告警因为处理延迟而另开任务。
DEFINE EVENT OVERWRITE incident_closed ON task WHEN $event = 'UPDATE' AND $after.type = 'incident'
  AND $before.state NOT IN ['done', 'void'] AND $after.state IN ['done', 'void'] THEN {
    UPDATE $after.id SET incident_closed_at = time::now();
  };
