// Exact-release acceptance, synthetic data only. Exercise the same runMigrationFile
// and SDK shape as production, not an independent implementation of index matching.
import { fixtureTiming } from './migration-timing.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Surreal, isRetryableConflict } from 'surrealdb';
import { connectDb, type DbTarget } from '../../src/db-connection.ts';
import { buildCompanySchemaPlan } from '../../src/database.ts';
import { schemaRequirementFor } from '../../src/company-release.ts';
import { certified077, certified078, runMigrationPlan, runMigrationFile, verifyCurrentSchemaReadOnly, type MigrationStep } from '../../src/schema-migration.ts';

const ip = process.env.FIXTURE_CONTAINER_IP;
assert(process.env.GITHUB_ACTIONS === 'true' && ip === '127.0.0.1', 'only run in disposable CI via the companion script');
const capabilities = await (await fetch(`http://${ip}:8000/capabilities`, { redirect: 'error' })).json();
assert.equal(capabilities?.build?.git_sha, 'da48181eaad4fd200c621fbf2177a3b6591222af');
assert.equal(capabilities?.storage?.backend, 'tikv');
assert.equal(capabilities?.storage?.ready, true);

const releaseVersion: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
assert(/^\d+\.\d+\.\d+$/.test(releaseVersion));

const db = new Surreal({ streaming: false });
const target: DbTarget = {
  url: `ws://${ip}:8000/rpc`, namespace: 'ci_receipt_index', database: 'synthetic',
  auth: { kind: 'root', username: 'fixture', password: 'ci-synthetic-only' }, // Generated container only.
};
const tables = { task: 139, agent_activity: 25, dispatch_attempt: 399 };
const definitions = {
  '065-dispatch-attempt.surql': ['dispatch_attempt_state'],
  '066-agent-activity.surql': ['activity_expiry', 'activity_employee', 'runtime_execution_turn'],
};
const declarative: { file: string; sql: string }[] = [];
for (const [file, expectedNames] of Object.entries(definitions)) {
  const pinnedSchema = readFileSync(new URL(`../../schema/${file}`, import.meta.url), 'utf8');
  const found = pinnedSchema.split('\n').map(line => line.trim())
    .filter(line => /^DEFINE INDEX\b/i.test(line));
  assert.equal(found.length, expectedNames.length);
  for (const [i, line] of found.entries()) {
    assert(new RegExp(`^DEFINE INDEX (?:OVERWRITE |IF NOT EXISTS )?${expectedNames[i]} ON `, 'i').test(line));
    declarative.push({ file, sql: line });
  }
}
const snapshot = async () => {
  const out: Record<string, { count: number; indexes: unknown }> = {};
  for (const [t, expected] of Object.entries(tables)) {
    const [counts] = await db.query<[{ n: number }[]]>(`SELECT count() AS n FROM ${t} GROUP ALL;`);
    assert.equal(counts[0]?.n, expected, `synthetic row count: ${t}`);
    const [indexes] = await db.query(`RETURN (INFO FOR TABLE ${t}).indexes;`);
    out[t] = { count: counts[0].n, indexes };
  }
  return out;
};
try {
  await connectDb(db, target);
  await db.query('DEFINE NAMESPACE ci_receipt_index;');
  await db.use({ namespace: target.namespace });
  await db.query('DEFINE DATABASE synthetic;');
  await db.use({ namespace: target.namespace, database: target.database });
  for (const t of Object.keys(tables)) await db.query(`DEFINE TABLE ${t} SCHEMALESS;`);
  // Independent baseline: first creation on empty tables only, never a replay.
  for (const { sql } of declarative)
    await db.query(sql.replace(/^DEFINE INDEX (?:OVERWRITE |IF NOT EXISTS )?/i, 'DEFINE INDEX '));
  for (const [t, n] of Object.entries(tables)) {
    const rows = Array.from({ length: n }, (_, i) => ({
      state: i % 2 ? 'open' : 'closed', employee: `synthetic-${i % 3}`, observed_at: i,
      expires_at: i + 25, runtime_execution: { agent: `synthetic-${i % 3}`, turn: i },
    }));
    await db.query(`INSERT INTO ${t} $rows;`, { rows });
  }
  const baseline = await snapshot();
  // An absent index on a NEW empty table must create exactly once, guarded and with no OVERWRITE.
  await db.query('DEFINE TABLE ci_new_index SCHEMALESS;');
  let freshCreates = 0;
  const freshQuery = async (sql: string, vars?: Record<string, unknown>) => {
    const stmt = sql.trim();
    if (/^DEFINE INDEX IF NOT EXISTS ci_first ON (?:TABLE )?ci_new_index FIELDS n;?$/i.test(stmt)) ++freshCreates;
    else if (!/^RETURN\s*\(INFO FOR TABLE ci_new_index\)\.indexes;?$/i.test(stmt)) throw new Error('unexpected statement in the empty-table positive control');
    return await db.query(sql, vars);
  };
  const freshSql = 'DEFINE INDEX IF NOT EXISTS ci_first ON ci_new_index FIELDS n;';
  await runMigrationFile('998-fixture-fresh.surql', freshSql, freshQuery, { timeoutMs: 10_000 });
  await runMigrationFile('998-fixture-fresh.surql', freshSql, freshQuery, { timeoutMs: 10_000 });
  assert.equal(freshCreates, 1, 'second invocation must skip rather than create again');
  const [freshIndexes] = await db.query<[Record<string, string>]>('RETURN (INFO FOR TABLE ci_new_index).indexes;');
  assert(/^DEFINE INDEX ci_first ON (?:TABLE )?ci_new_index FIELDS n;?$/i.test(freshIndexes.ci_first));

  // Guard at the actual SDK boundary. Test fails on attempted mutation even if it returns
  // quickly or is subsequently reverted. No old/rebuilding statement can reach the engine.
  let reads = 0, rejected = 0;
  const readOnly = async (sql: string, vars?: Record<string, unknown>) => {
    if (!/^\s*RETURN\s*\(INFO FOR TABLE (?:task|agent_activity|dispatch_attempt)\)\.indexes\s*;?\s*$/i.test(sql)) {
      ++rejected;
      throw new Error('fixture refused a non-metadata statement');
    }
    ++reads;
    return await db.query(sql, vars);
  };
  const messages: string[] = [];
  for (const { file, sql } of declarative)
    await runMigrationFile(file, sql, readOnly, { log: msg => messages.push(msg), timeoutMs: 10_000 });
  assert.equal(messages.filter(l => l.includes('status=skip_match')).length, 4, 'must confirm four matching definitions');
  assert(reads >= 4 && rejected === 0);
  // Same name but different fields. Must report drift, not silently skip and not rewrite.
  const drift = declarative.find(x => x.sql.includes('runtime_execution_turn'))!;
  assert(drift.sql.endsWith('runtime_execution.agent, runtime_execution.turn;'));
  await assert.rejects(
    runMigrationFile(drift.file, drift.sql.replace('runtime_execution.agent, runtime_execution.turn;', 'runtime_execution.turn;'),
      readOnly, { log: msg => messages.push(msg), timeoutMs: 10_000 }), /index_drift/i,
  );
  assert.equal(rejected, 0, 'drift must fail before trying any index DDL');
  assert.deepEqual(await snapshot(), baseline, 'schema and synthetic row counts unchanged');
  // Marker is current, but live goal data remains from the retired 003/006 -> 052 history.
  // These synthetic setup writes, just like the final independent readback, are outside the plan.
  await db.query('DEFINE TABLE goal SCHEMALESS; DEFINE INDEX goal_state ON goal FIELDS state;');
  await db.query("CREATE goal:keep SET state = 'legacy', n = 41;");
  await db.query("DEFINE TABLE company_meta SCHEMALESS; CREATE company_meta:installation SET schema_version = 76;");
  const marker = async () => (await db.query<[{ schema_version: number }[]]>('SELECT schema_version FROM company_meta:installation;'))[0];
  const goalRows = async () => (await db.query('SELECT state, n FROM goal ORDER BY n;'))[0];
  const goalIndexes = async () => (await db.query('RETURN (INFO FOR TABLE goal).indexes;'))[0];
  const goalBefore = { rows: await goalRows(), indexes: await goalIndexes() };
  assert.deepEqual(goalBefore.rows, [{ state: 'legacy', n: 41 }]);
  const beforeMarker = await marker();
  assert.deepEqual(beforeMarker, [{ schema_version: 76 }]);
  const runCurrent = async (mode: 'match' | 'drift' | 'missing' | 'table_missing') => {
    const steps: MigrationStep[] = [
      { file: '003-workforce.surql', sql: 'DEFINE TABLE IF NOT EXISTS goal SCHEMALESS; DEFINE TABLE IF NOT EXISTS task SCHEMALESS;' },
      { file: '006-flow.surql', sql: "DEFINE INDEX IF NOT EXISTS goal_state ON goal FIELDS state; UPDATE goal SET n = 999;" },
      { file: '052-task-routes.surql', sql: 'REMOVE TABLE IF EXISTS goal;' },
      { file: '066-agent-activity.surql', sql: mode === 'missing'
        ? 'DEFINE INDEX IF NOT EXISTS ci_required_missing ON task FIELDS state;'
        : mode === 'drift' ? 'DEFINE INDEX IF NOT EXISTS runtime_execution_turn ON task FIELDS state;'
        : drift.sql },
    ];
    let taskIndexReads = 0, rejectedAttempts = 0;
    const onlyMetadata = async (sql: string, vars?: Record<string, unknown>) => {
      if (sql === 'RETURN (INFO FOR TABLE task).indexes;') ++taskIndexReads;
      else if (sql !== 'RETURN object::keys((INFO FOR DB).tables);') {
        ++rejectedAttempts;
        throw new Error('current-version verification attempted a non-allowlisted statement');
      }
      return await db.query(sql, vars);
    };
    // Real post-certificate verifier; fixture does not mint a release certificate for this tiny plan.
    assert.equal(beforeMarker[0].schema_version, 76);
    const required = mode === 'table_missing' ? ['task', 'ci_absent_table'] : ['task'];
    const run = verifyCurrentSchemaReadOnly(steps, onlyMetadata, required, { timeoutMs: 10_000 });
    if (mode === 'match') await run;
    else await assert.rejects(run, mode === 'missing' ? /historical_index_missing_manual_plan/
      : mode === 'table_missing' ? /release_table_missing table=ci_absent_table/ : /index_drift/);
    if (mode !== 'table_missing') assert(taskIndexReads > 0, 'must read active index metadata, not merely return');
    assert.equal(rejectedAttempts, 0, 'current plan must not even attempt historical DDL or DML');
    assert.deepEqual({ rows: await goalRows(), indexes: await goalIndexes() }, goalBefore, 'legacy goal row and index survived');
    assert.deepEqual(await marker(), beforeMarker, 'current marker unchanged');
    assert.deepEqual(await snapshot(), baseline, 'active indexes and row counts unchanged');
  };
  await runCurrent('match');
  await runCurrent('drift');
  await runCurrent('missing');
  await runCurrent('table_missing');
  // New, isolated database. Bootstrap the real 076 prefix only; never replay it after the sentinel is created.
  const database = 'forward_isolated';
  await db.query('DEFINE DATABASE '+database+';');
  await db.use({ namespace: target.namespace, database });
  const q = async (sql: string, vars?: Record<string, unknown>) => await db.query(sql, vars);
  const fresh = buildCompanySchemaPlan(true, {});
  assert.equal(fresh.at(-3)?.file, '077-feedback-triage-alert.surql');
  const timing = fixtureTiming(async (sql, vars, signal) => {
    const req = db.query(sql, vars).retry(false);
    return await (signal ? req.signal(signal) : req);
  });
  try {
    await runMigrationPlan(fresh.slice(0,-3), timing.query, { mode:'fresh', log: timing.log });
  } catch (err) {
    for (const line of timing.diagnostics()) console.error(line);
    throw err; // Outcome unknown remains fatal; do not replay.
  }
  for (const legacy of [false,true]) {
  // Only reset the two synthetic 077 outputs; never replay 001–076 for the sentinel case.
  if (legacy) {
    await q("DEFINE FIELD OVERWRITE source ON ops_alert TYPE string ASSERT $value IN ['surreal-ck-server','surreal-ck-host'];");
    await q("UPDATE ONLY company_meta:installation SET schema_version = 76;");
  }
  if (legacy) await q("DEFINE TABLE goal SCHEMALESS; CREATE goal:keep SET n = 41; DEFINE TABLE scorecard SCHEMALESS; CREATE scorecard:keep SET n = 43;");
  const legacyEvidence = async () => {
    const [names] = await db.query<[string[]]>('RETURN object::keys((INFO FOR DB).tables);');
    const present = ['goal','scorecard'].filter(t => names.includes(t));
    assert.deepEqual(present, legacy ? ['goal','scorecard'] : []);
    if (legacy) assert.deepEqual(await q('SELECT VALUE n FROM ONLY goal:keep; SELECT VALUE n FROM ONLY scorecard:keep;'),[41,43]);
  };
  await legacyEvidence();
  // Capture a bona fide typed SDK conflict on a disposable unrelated record; never collide with live DDL.
  await q('UPSERT ci_retry_probe:one SET n=0;');
  const txn = await db.beginTransaction();
  let confirmed: unknown;
  try {
    assert.deepEqual(await txn.query('SELECT VALUE n FROM ONLY ci_retry_probe:one;'),[0]);
    await q('UPDATE ci_retry_probe:one SET n=1;');
    await txn.query('UPDATE ci_retry_probe:one SET n=2;');
    await txn.commit();
  } catch (e) { confirmed=e; } finally { await txn.cancel().catch(()=>{}); }
  assert(isRetryableConflict(confirmed),'expected real structured conflict on disposable row');
  assert.deepEqual(await q('SELECT VALUE n FROM ONLY ci_retry_probe:one;'),[1]);
  const oldSig = "DEFINE FIELD source ON ops_alert TYPE string ASSERT $value INSIDE ['surreal-ck-server', 'surreal-ck-host'] PERMISSIONS FULL";
  const newSig = oldSig.replace("'surreal-ck-host']", "'surreal-ck-host', 'company-owner-end']");
  const field = async () => (await q('RETURN (INFO FOR TABLE ops_alert).fields.source;'))[0];
  const state = async () => (await q('SELECT VALUE schema_version FROM ONLY company_meta:installation;'))[0];

  const plan = buildCompanySchemaPlan(false, {});
  const required = schemaRequirementFor(releaseVersion).tables;
  let writes = 0, attempts = 0, conflictBudget = 0, loseAck = false;
  const instrument = async (sql: string, vars?: Record<string, unknown>) => {
    assert(!/\b(?:goal|scorecard)\b/i.test(sql), 'must never address either retired table');
    if (sql === 'RETURN object::keys((INFO FOR DB).tables);' || /^RETURN \(INFO FOR TABLE [a-z_]+\)\.indexes;$/.test(sql) ||
        sql === 'SELECT VALUE schema_version FROM ONLY company_meta:installation;' ||
        sql === 'RETURN (INFO FOR TABLE ops_alert).fields.source;') return q(sql, vars);
    const lines = sql.split('\n');
    assert.equal(lines.shift(), 'BEGIN TRANSACTION;');
    assert.equal(lines.pop(), 'COMMIT TRANSACTION;');
    const cas = lines.join('\n');
    assert(!/\b(?:BEGIN|COMMIT|CANCEL)\s+TRANSACTION\b/i.test(cas));
    assert(cas.startsWith('IF (SELECT VALUE schema_version FROM ONLY company_meta:installation) = 76 {'));
    assert(!/REMOVE|DEFINE INDEX|goal/i.test(sql));
    assert.deepEqual(vars, { old:oldSig, next:newSig });
    ++attempts;
    if (conflictBudget-- > 0) throw confirmed; // deterministic injection BEFORE actual write submission
    writes++;
    const out = await q(sql,vars);
    if (loseAck) throw new Error('connection closed after committed synthetic statement');
    return out;
  };
  const verify = async (v:number) => certified077(plan.slice(0,-1), instrument, '0.13.103', v, 77, required);
  assert.equal(await field(),oldSig); assert.equal(await state(),76);
  await q('DEFINE FIELD OVERWRITE source ON ops_alert TYPE string;');
  await assert.rejects(verify(76),/ops_alert_source_definition_drift/);
  assert.equal(writes,0); assert.equal(await state(),76); await legacyEvidence();
  await q("DEFINE FIELD OVERWRITE source ON ops_alert TYPE string ASSERT $value IN ['surreal-ck-server','surreal-ck-host'];");
  assert.equal(await field(),oldSig);
  conflictBudget = 100;
  await assert.rejects(verify(76), /conflict/i);
  assert.equal(attempts,3); assert.equal(writes,0); assert.equal(await state(),76); assert.equal(await field(),oldSig); await legacyEvidence();
  conflictBudget = 1;
  loseAck = legacy;
  if (legacy) await assert.rejects(verify(76),/connection_lost_outcome_unknown/);
  else await verify(76);
  assert.equal(attempts,5);
  assert.equal(writes,1); assert.equal(await state(),77); assert.equal(await field(),newSig);
  await legacyEvidence(); loseAck = false;
  await verify(77);
  assert.equal(writes,1); assert.equal(await field(),newSig); assert.equal(await state(),77); await legacyEvidence();
  assert.equal(attempts,5);
  // Leave the clean case on 078, reset the synthetic marker only for the legacy fixture.
  const probe = (startVersion: 77 | 78, mutations: string[]) => certified078(plan, async (sql, vars, signal) => {
    if (!/^(?:RETURN |SELECT VALUE schema_version )/.test(sql)) {
      assert(sql.startsWith('BEGIN TRANSACTION;\nIF (SELECT VALUE schema_version FROM ONLY company_meta:installation) = 77 '));
      assert(!/^\s*(?:DEFINE |UPDATE employee|DELETE |REMOVE TABLE)/im.test(sql));
      mutations.push('077_to_078');
    }
    const request = db.query(sql, vars).retry(false);
    return await (signal ? request.signal(signal) : request);
  }, releaseVersion, startVersion, 78, required);
  const rejected: string[] = [], upgrade: string[] = [], replay: string[] = [], drift: string[] = [];
  if (legacy) {
    await q('CREATE employee:restart_probe SET retired=false;');
    for (const table of ['employee','employee_def']) {
      await q('DEFINE FIELD scored ON '+table+' TYPE int DEFAULT 0;');
      await q('DEFINE FIELD avg_score ON '+table+' TYPE option<float>;');
    }
    await assert.rejects(q('UPDATE employee:restart_probe SET idle_since=NONE;'), /scored/);
    await q('DEFINE FIELD OVERWRITE scored ON employee_def TYPE string;');
    await assert.rejects(probe(77, rejected));
    assert.equal(rejected.length, 1, 'drift rejected in migration transaction');
    assert.equal(await state(),77);
    assert.deepEqual(await q('RETURN (INFO FOR TABLE employee).fields.scored != NONE;'),[true]);
    await q('DEFINE FIELD OVERWRITE scored ON employee_def TYPE int DEFAULT 0;');
  }
  await probe(77, upgrade);
  assert.equal(await state(),78);
  assert.equal(upgrade.length, 1, 'only one 078 mutation');
  await probe(78, replay);
  assert.equal(replay.length, 0, '078 rerun is read-only');
  if (legacy) {
    await q('UPDATE employee:restart_probe SET idle_since=42;');
    assert.deepEqual(await q('SELECT VALUE idle_since FROM ONLY employee:restart_probe;'),[42]);
    await q('DEFINE FIELD scored ON employee TYPE int DEFAULT 0;');
    await assert.rejects(probe(78, drift),/retired_score_fields_remain/);
    assert.equal(drift.length,0,'078 drift fails closed without repair');
  }
  await legacyEvidence();
  console.log(JSON.stringify({forward078:'pass',legacy,mutationTransactions:upgrade.length,rerunMutations:replay.length}));
  console.log(JSON.stringify({forward077:'pass',legacy,actualTiKVRowConflict:true,injectedConflictBeforeDDL:true,exhaustionAttempts:3,recoveryAttempts:2,actualMigrationWrites:writes,lostAckInjected:legacy,currentRerunMutations:0}));
  }
  console.log(JSON.stringify({ result: 'pass', backend: 'tikv', drain: true,
    currentPlan: { legacyGoalPreserved: true, activeMatch: true, driftBlocked: true, missingBlocked: true, requiredTableMissingBlocked: true, mutationAttempts: 0 },
    rowCounts: tables, freshCreates, matchingSkipped: 4, driftBlocked: true, indexDdlsDuringReplay: 0, metadataReads: reads,
    scope: 'safe migration on existing indexes only; not a reproduction of the old stall' }));
} finally {
  await db.close();
}
