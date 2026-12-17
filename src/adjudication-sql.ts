/**
 * The shared body of the coordinator seat's two adjudication writes (#2356 employee seat, #2365 coordinator
 * identity): the part that does not depend on who the coordinator is — the cleanup of the proposals that were never
 * adopted, the task's return to ready and the release of the employee's occupancy.
 *
 * The guards in front of it differ per lane and stay with each lane: the employee seat checks its capabilities and
 * that it did not submit the task itself; the coordinator identity checks its credential, its authorized scope and the
 * owner's reserved boundary. Both lanes then run this body, so "退回补证/返工" means exactly the same thing to a
 * reader of the task's audit whichever seat recorded it.
 *
 * Values it reads: $task (the task record), $t (the task row read inside the transaction), $actor (who records the
 * verdict), $audit (the record id of the audit row to write), $adjudication (the stored answer), $evidence (the audit
 * text) and $now (unix seconds).
 */
export const ADJUDICATION_RETURN_BODY = `
  IF $t.current_employee != NONE AND $t.lease_expires_at > $now { THROW 'leased by another' };
  UPDATE lane_note SET state = 'removed', updated_at = time::now() WHERE source_task = $task AND state = 'proposed' AND phase = 'execute';
  LET $sid = SELECT VALUE <string>record::id(id) FROM audit WHERE task = $task AND action = 'submit' ORDER BY at DESC LIMIT 1;
  LET $proposal_rows = SELECT * FROM task WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
  UPDATE task SET state = 'void', version += 1 WHERE parent = $task AND proposed_in IN ($sid ?? []) AND state = 'planned';
  FOR $c IN $proposal_rows {
    CREATE audit CONTENT { task: $c.id, actor: $actor, action: 'proposal_voided', evidence: '提交被退回，提议任务作废', version: $c.version + 1, at: time::now() };
  };
  UPDATE ONLY $task SET state = 'ready', current_employee = NONE, delivery_id = NONE, lease_expires_at = NONE,
    previous_employee = NONE, handover = NONE, version = $t.version + 1;
  UPDATE employee SET active_task = NONE WHERE active_task = $task;
  CREATE ONLY $audit CONTENT { task: $task, actor: $actor, action: 'return', evidence: $evidence, version: $t.version + 1, at: time::now(), phase: 'review', adjudication: $adjudication };
`;
