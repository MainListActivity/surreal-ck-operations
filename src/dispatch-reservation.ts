/**
 * A native spawn is dormant until its database prepare/activation CAS succeeds.
 * An old started/uncertain attempt must keep the dispatch barrier: the runtime
 * activity table can expire and a task's reserved projection alone proves nothing.
 */
export const RESERVED_NATIVE_DISPATCH_MAX_AGE_SECONDS = 30 * 60;
export const reservedNativeDispatchExpiredSql =
  `type::is_datetime(created_at) AND time::unix(created_at) <= time::unix(time::now()) - ${RESERVED_NATIVE_DISPATCH_MAX_AGE_SECONDS}`;

/**
 * Run inside the existing task-revoke/retire transaction, after reading $t
 * (the task at $task) and before changing its execution identity, with $actor
 * and the existing schema-068 rejected exit. Never call or stop the runtime.
 */
export const rejectExpiredNativeReservationSql = `
  IF $t.dispatch_attempt != NONE {
    LET $attempt = $t.dispatch_attempt;
    LET $a = SELECT * FROM ONLY $attempt;
    LET $execution = $t.runtime_execution;
    LET $cutoff = time::unix(time::now()) - ${RESERVED_NATIVE_DISPATCH_MAX_AGE_SECONDS};
    IF $a = NONE OR $a.state != 'pending' OR $a.kind != 'spawn' OR $a.activationRequired != true
      OR $a.activation_state != NONE OR $a.activation_at != NONE OR $a.result_confirmed = true
      OR $a.result_audit != NONE OR $a.result_action != NONE OR $a.result_version != NONE
      OR !type::is_datetime($a.created_at) OR time::unix($a.created_at) > $cutoff
      OR !($a.revision = 0 AND $a.agent = NONE OR $a.revision = 1 AND string::starts_with($a.agent ?? '', 'native:'))
      OR $a.task != <string>record::id($task) OR $a.employee != $t.current_employee
      OR $a.delivery = NONE OR $a.delivery != $t.delivery_id OR $a.fence = NONE OR $a.fence != $t.fence
      OR $t.state NOT IN ['doing', 'review'] OR $execution = NONE OR $execution.state != 'reserved'
      OR $execution.attempts != 0 OR $execution.delivery != $a.delivery
      OR $execution.turn != NONE OR ($execution.agent != NONE AND $execution.agent != $a.agent)
      OR ($execution.turns != NONE AND $execution.turns != []) OR !type::is_int($execution.at)
      OR $execution.at <= 0 OR $execution.at > $cutoff * 1000 {
      THROW 'dispatch outcome uncertain';
    };
    LET $reservation_employee = type::record('employee', $a.employee);
    LET $reservation_message = type::record('outbound_message', $a.message);
    LET $e = SELECT * FROM ONLY $reservation_employee;
    LET $m = SELECT * FROM ONLY $reservation_message;
    IF $e = NONE OR $m = NONE OR $e.retired = true OR $e.revoked = true OR $e.active_task != $task
      OR $e.dispatch_attempt != $attempt OR $m.dispatch_attempt != $attempt OR $m.task != $task
      OR $m.state != 'draft' OR $m.sent_to != NONE OR $m.sent_at != NONE OR $m.sent_body != NONE
      OR ($e.paseo_agent_id != NONE AND $e.paseo_agent_id != $a.agent) {
      THROW 'dispatch outcome uncertain';
    };
    LET $activity = SELECT id FROM agent_activity WHERE
      ($a.agent != NONE AND agent = $a.agent) OR (task = $task AND employee = $a.employee AND expires_at > time::now()) LIMIT 1;
    LET $result = SELECT id FROM audit WHERE task = $task AND delivery = $a.delivery
      AND action IN ['submit', 'accept', 'return', 'block', 'checkpoint', 'ops_call'] LIMIT 1;
    IF array::len($activity) > 0 OR array::len($result) > 0 { THROW 'dispatch outcome uncertain' };
    UPDATE ONLY $attempt SET state = 'rejected', revision += 1, rejected_at = time::now(),
      rejected_reason = 'expired native reservation before activation', rejected_phase = 'reserved_expired';
    UPDATE ONLY $reservation_message SET dispatch_body = NONE, dispatch_attempt = NONE;
    UPDATE ONLY $reservation_employee SET dispatch_attempt = NONE, paseo_agent_id = NONE;
    -- Release the barrier first. The next update can change the holder/task under schema 068.
    UPDATE ONLY $task SET dispatch_attempt = NONE;
    CREATE audit CONTENT { task: $task, actor: $actor, action: 'dispatch_reservation_rejected',
      evidence: 'native reservation expired before activation; no delivery', at: time::now(),
      version: $t.version, delivery: $a.delivery, attempt: $attempt };
  };
`;
