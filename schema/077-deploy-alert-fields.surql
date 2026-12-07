DEFINE FUNCTION OVERWRITE fn::ops_alert_safe_detail($detail: object) -> object {
  IF type::is_string($detail.run_url) AND type::is_string($detail.target_sha)
    AND string::len($detail.run_url) <= 180
    AND string::matches($detail.run_url, '^https://github[.]com/MainListActivity/surreal_ck/actions/runs/[0-9]+(/(job|attempts)/[0-9]+)?$')
    AND string::matches($detail.target_sha, '^[0-9a-fA-F]{40}$')
    AND $detail.state IN ['failed', 'rolled-back', 'job_failed']
    AND $detail.note IN ['bridge_health_failed', 'release_failed', 'previous_restored', 'origin_job_failed'] {
    RETURN { run_url: $detail.run_url, target_sha: $detail.target_sha, state: $detail.state, note: $detail.note };
  };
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
