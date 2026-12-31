// Used inside the same transaction as remove. The grant fence serializes with dual
// work_next/claim. Native legacy rows can spell runner_id 'native:host', 'plugin:legacy', or NONE. Only the exact globally
// reserved Paseo UUID is used: do not miss a live lease by matching a newer runner-id spelling.
export const teamNoActiveLeaseSql=`
  IF $executor_sub!=NONE AND array::len((SELECT VALUE id FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed'
    AND lease.sub=$executor_sub AND (lease.executorSessionId=$session_id OR (lease.executorSessionId=NONE AND string::starts_with($session_id,'cloud:'))) AND lease.expiresAt>time::unix(time::now()) LIMIT 1))>0 {THROW 'team busy'};
  IF $paseo_id!=NONE {
    IF $runner_id=NONE {THROW 'team busy'};
    LET $emps=(SELECT VALUE record::id(id) FROM employee WHERE paseo_agent_id=$paseo_id);
    IF array::len((SELECT VALUE id FROM task WHERE current_employee IN $emps AND state IN ['doing','review']
      AND lease_expires_at>time::unix(time::now()) LIMIT 1))>0 {THROW 'team busy'};
    IF array::len((SELECT VALUE id FROM company_meta:⟨dual:task:⟩..⟨dual:task;⟩ WHERE kind='dual_task' AND state='claimed' AND (lease.executorSessionId=$session_id OR lease.sessionId=$session_id)
      AND lease.expiresAt>time::unix(time::now()) LIMIT 1))>0 {THROW 'team busy'};
  };
`;
