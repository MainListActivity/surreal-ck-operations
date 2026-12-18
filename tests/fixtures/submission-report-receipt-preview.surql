-- Only for the disposable fork fixture. This is not registered in the numbered migration list.
DEFINE TABLE IF NOT EXISTS submission_report_receipt SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS project ON submission_report_receipt TYPE record<project> READONLY;
DEFINE FIELD IF NOT EXISTS task ON submission_report_receipt TYPE record<task> READONLY;
DEFINE FIELD IF NOT EXISTS delivery ON submission_report_receipt TYPE string READONLY ASSERT string::len($value) >= 1 AND string::len($value) <= 128;
DEFINE FIELD IF NOT EXISTS fence ON submission_report_receipt TYPE int READONLY ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS submit_audit ON submission_report_receipt TYPE record<audit> READONLY;
DEFINE FIELD IF NOT EXISTS task_version ON submission_report_receipt TYPE int READONLY;
DEFINE FIELD IF NOT EXISTS code_sha ON submission_report_receipt TYPE string READONLY ASSERT string::len($value) = 40;
DEFINE FIELD IF NOT EXISTS report_sha256 ON submission_report_receipt TYPE string READONLY ASSERT string::len($value) = 64;
DEFINE FIELD IF NOT EXISTS verified_files ON submission_report_receipt TYPE int READONLY ASSERT $value >= 1 AND $value <= 12;
DEFINE FIELD IF NOT EXISTS source ON submission_report_receipt TYPE string READONLY ASSERT $value = 'private-delivery-snapshot-v1';
DEFINE FIELD IF NOT EXISTS at ON submission_report_receipt TYPE datetime READONLY;
DEFINE INDEX IF NOT EXISTS submission_receipt_one_delivery ON submission_report_receipt FIELDS project,task,delivery UNIQUE;
DEFINE INDEX IF NOT EXISTS submission_receipt_one_audit ON submission_report_receipt FIELDS submit_audit UNIQUE;
