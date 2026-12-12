-- 078: restore 060's postcondition after interrupted historical replay. No employee DML.
IF (SELECT VALUE schema_version FROM ONLY company_meta:installation) = 77 AND (SELECT VALUE owner FROM ONLY company_meta:installation) = 'surreal-ck-operations/issue-23/v1' {
  LET $e = (INFO FOR TABLE employee).fields;
  LET $d = (INFO FOR TABLE employee_def).fields;
  IF $e.scored != NONE AND $e.scored != 'DEFINE FIELD scored ON employee TYPE int DEFAULT 0 PERMISSIONS FULL' { THROW 'employee_scored_drift'; };
  IF $e.avg_score != NONE AND $e.avg_score != 'DEFINE FIELD avg_score ON employee TYPE none | float PERMISSIONS FULL' { THROW 'employee_avg_score_drift'; };
  IF $d.scored != NONE AND $d.scored != 'DEFINE FIELD scored ON employee_def TYPE int DEFAULT 0 PERMISSIONS FULL' { THROW 'employee_def_scored_drift'; };
  IF $d.avg_score != NONE AND $d.avg_score != 'DEFINE FIELD avg_score ON employee_def TYPE none | float PERMISSIONS FULL' { THROW 'employee_def_avg_score_drift'; };
  REMOVE FIELD IF EXISTS scored ON TABLE employee;
  REMOVE FIELD IF EXISTS avg_score ON TABLE employee;
  REMOVE FIELD IF EXISTS scored ON TABLE employee_def;
  REMOVE FIELD IF EXISTS avg_score ON TABLE employee_def;
  IF (INFO FOR TABLE employee).fields.scored != NONE OR (INFO FOR TABLE employee).fields.avg_score != NONE OR (INFO FOR TABLE employee_def).fields.scored != NONE OR (INFO FOR TABLE employee_def).fields.avg_score != NONE { THROW 'retired_score_fields_remain'; };
  UPDATE company_meta:installation SET schema_version = 78 WHERE schema_version = 77;
  IF (SELECT VALUE schema_version FROM ONLY company_meta:installation) != 78 { THROW 'marker_drift'; };
} ELSE { THROW 'marker_drift'; };
