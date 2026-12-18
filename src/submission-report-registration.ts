/** Internal producer metadata only. No file, storage URL, bearer token or client-supplied digest is accepted here. */
export interface SubmissionReportScope {
  projectId: string;
  taskId: string;
  deliveryId: string;
  fence: number;
  codeSha: string;
}

export interface VerifiedSubmissionReport {
  reportSha256: string;
  verifiedFiles: number;
}

/** Constructed by the server's private delivery-snapshot reader, not a tool input. */
export type SubmissionReportReader = (scope: SubmissionReportScope, holder?: string) => Promise<VerifiedSubmissionReport | undefined>;
export const MAX_RECEIPT_FILES = 12;
export const RECEIPT_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

export function hasBoundedReceipt(value: VerifiedSubmissionReport | undefined): value is VerifiedSubmissionReport {
  return !!value && /^[a-f0-9]{64}$/.test(value.reportSha256) &&
    Number.isSafeInteger(value.verifiedFiles) && value.verifiedFiles > 0 && value.verifiedFiles <= MAX_RECEIPT_FILES;
}

/** Runs in the existing authoritative submit transaction, after its single audit record is created. */
export const COMMIT_SUBMISSION_REPORT_RECEIPT = `
  IF $has_report_receipt {
    LET $official = SELECT * FROM ONLY $audit;
    IF !$submit OR $t.project != $receipt_project OR $official = NONE OR $official.task != $task
      OR $official.delivery != $delivery OR $official.action != 'submit' OR $official.version != $next.version
      OR $next.acceptance_head != $acceptance_head { THROW 'report receipt binding changed' };
    CREATE ONLY $receipt CONTENT { project: $receipt_project, task: $task, delivery: $delivery, fence: $fence,
      submit_audit: $audit, task_version: $next.version, code_sha: $acceptance_head, report_sha256: $report_sha256,
      verified_files: $receipt_verified_files, source: 'private-delivery-snapshot-v1', at: time::now() };
  };
`;
