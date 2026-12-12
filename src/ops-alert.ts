import { randomUUID } from 'node:crypto';
import { RecordId, type Surreal } from 'surrealdb';

const BACKUP_RUNBOOK = '[SurrealDB 离站备份手册](https://github.com/MainListActivity/surreal_ck/blob/main/docs/runbooks/surrealdb-offsite-backup.md)';
const PADDLE_RUNBOOK = '[Paddle 计费与 Webhook](https://github.com/MainListActivity/surreal_ck/blob/main/docs/adr/paddle-hosted-workspace-quota.md) · [Paddle 签名验证](https://developer.paddle.com/webhooks/signature-verification)';
// Only the registered producer's closed runner key shape can opt into recovery handling.
const RUNNER_ALERT_KEY = /^runner:(?:dispatch|update):[0-9a-f]{16}:[a-z_]{1,24}:[a-z_]{1,32}$/;
const RELEASE_RUNBOOK = '[线上发布与排障手册](https://github.com/MainListActivity/surreal_ck/blob/main/docs/runbooks/production-release.md)';

/** 每条投递的合并、任务创建和出队在同一事务内；并行执行端竞争同一个聚合记录。 */
export async function reconcileOpsAlerts(db: Surreal): Promise<void> {
  // Leave misrouted runner events queued without crowding out unrelated alerts.
  const [pending] = await db.query<[Array<{ id: RecordId; source: string; key: string }>]>(`
    SELECT id, source, key, received_at FROM ops_alert WHERE task = NONE AND
      (source != 'surreal-ck-host' OR !string::matches(key, $runnerKey) OR
        ($incident.executor_role != NONE AND $incident.executor_role != 'owner' AND
          $incident.reviewer_role != NONE AND $incident.reviewer_role != 'owner'))
    ORDER BY received_at, id LIMIT 32;`,
    { runnerKey: RUNNER_ALERT_KEY.source, incident: new RecordId('route', 'incident') });
  for (const incoming of pending ?? []) {
    const key = incoming.key.toLowerCase();
    const resources = key.startsWith('paddle-') ? PADDLE_RUNBOOK : key.includes('backup') ? BACKUP_RUNBOOK : RELEASE_RUNBOOK;
    await db.query(`BEGIN TRANSACTION;
      LET $incoming = SELECT * FROM ONLY $delivery;
      LET $route = SELECT * FROM ONLY route:incident;
      IF $incoming != NONE AND $route.enabled = true AND (!$runner OR
        ($route.executor_role != NONE AND $route.executor_role != 'owner'
          AND $route.reviewer_role != NONE AND $route.reviewer_role != 'owner')) {
        LET $prior = SELECT * FROM ONLY $aggregate;
        IF $runner AND $incoming.severity = 'info' AND $incoming.detail.status = true {
          -- Recovery is evidence, not a new incident or an automatic close. Never
          -- overwrite the task title/requirement; an operator may have edited them.
          UPSERT ONLY $recovery CONTENT {
            task: IF $prior != NONE AND $incoming.occurred_at >= $prior.first_at { $prior.task } ELSE { NONE },
            actor: 'system:ops-alert', action: 'incident_recovered',
            alert_key: $incoming.key, evidence: '执行端恢复', at: $incoming.occurred_at
          };
          IF $prior != NONE AND $incoming.occurred_at >= $prior.last_at {
            UPDATE ONLY $aggregate SET severity = 'info', title = '执行端恢复',
              detail = $incoming.detail, occurred_at = $incoming.occurred_at, last_at = $incoming.occurred_at,
              received_at = $incoming.received_at;
          };
          DELETE $delivery;
        } ELSE {
        LET $task = SELECT id, state, requirement, context, incident_snapshot, incident_closed_at FROM ONLY $prior.task;
        LET $merge = $task != NONE AND ($task.state NOT IN ['done', 'void'] OR
          ($task.incident_closed_at != NONE AND $incoming.received_at <= $task.incident_closed_at));
        LET $latest = !$merge OR $incoming.occurred_at >= $prior.last_at;
        LET $detail = IF $latest { $incoming.detail } ELSE { $prior.detail };
        LET $severity = IF $latest { $incoming.severity } ELSE { $prior.severity };
        LET $title = IF $latest { $incoming.title } ELSE { $prior.title };
        LET $first_at = IF !$merge OR $incoming.occurred_at < $prior.first_at { $incoming.occurred_at } ELSE { $prior.first_at };
        LET $last_at = IF $latest { $incoming.occurred_at } ELSE { $prior.last_at };
        LET $count = IF $merge { $prior.count + 1 } ELSE { 1 };
        LET $summary = string::concat(
          '告警来源：', $incoming.source, '\n', '告警键：', $incoming.key, '\n',
          '最近告警：', $title, '（', $severity, '）\n',
          '首次发生：', type::string($first_at), '\n',
          '最近发生：', type::string($last_at), '\n',
          '累计次数：', type::string($count), '\n',
          '最近详情（脱敏）：', type::string($detail), '\n\n',
          IF $smoke { '仅核对演练告警投递及恢复记录；不要改动任何生产业务或运行状态。' }
          ELSE { '按手册核实告警事实、影响范围和恢复状态；生产变更仍需单独授权。' });
        IF $merge {
          UPDATE $task.id SET
            requirement = IF requirement = incident_snapshot { $summary } ELSE { requirement },
            context = IF context = incident_snapshot { $summary } ELSE { context },
            incident_snapshot = $summary;
        } ELSE {
          CREATE $next CONTENT {
            type: 'incident', kind: 'task', state: 'ready', resume_state: 'ready', version: 1, fence: 0,
            executor_role: $route.executor_role, reviewer_role: $route.reviewer_role,
            title: string::slice(string::concat(IF $severity = 'critical' { '[P0] ' } ELSE { '' }, $title), 0, 200),
            context: $summary, requirement: $summary, incident_snapshot: $summary, resources: $resources,
            acceptance_text: '用可核验的证据说明告警是否恢复、影响范围和后续行动；复核不得仅以告警静默作为恢复依据。',
            created_at: time::now()
          };
          CREATE audit CONTENT { task: $next, actor: 'system:ops-alert', action: 'create', version: 1, at: time::now() };
        };
        UPSERT $aggregate CONTENT {
          source: $incoming.source, key: $incoming.key, severity: $severity, title: $title, detail: $detail,
          occurred_at: $last_at, received_at: $incoming.received_at, first_at: $first_at, last_at: $last_at,
          count: $count, task: IF $merge { $task.id } ELSE { $next }
        };
        DELETE $delivery;
        };
      };
      COMMIT TRANSACTION;`, {
      delivery: incoming.id,
      aggregate: new RecordId('ops_alert', [incoming.source, incoming.key]),
      runner: incoming.source === 'surreal-ck-host' && RUNNER_ALERT_KEY.test(incoming.key),
      smoke: incoming.source === 'surreal-ck-host' && /^runner:dispatch:[0-9a-f]{16}:tick:synthetic$/.test(incoming.key),
      recovery: new RecordId('audit', ['runner-alert-recovery', String(incoming.id.id)]),
      next: new RecordId('task', randomUUID()),
      resources,
    }).retry();
  }
}
