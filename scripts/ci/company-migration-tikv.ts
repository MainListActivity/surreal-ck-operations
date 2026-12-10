// Exact-release acceptance, synthetic data only. Exercise the same runMigrationFile
// and SDK shape as production, not an independent implementation of index matching.
import assert from 'node:assert/strict';
import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { Surreal } from 'surrealdb';
import { connectDb, type DbTarget } from '../../src/db-connection.ts';
import { runMigrationFile } from '../../src/schema-migration.ts';

const ip = process.env.FIXTURE_CONTAINER_IP;
assert(process.env.GITHUB_ACTIONS === 'true' && !!ip && isIPv4(ip), 'only run in disposable CI via the companion script');
const capabilities = await (await fetch(`http://${ip}:8000/capabilities`, { redirect: 'error' })).json();
assert.equal(capabilities?.build?.git_sha, 'da48181eaad4fd200c621fbf2177a3b6591222af');
assert.equal(capabilities?.storage?.backend, 'tikv');
assert.equal(capabilities?.storage?.ready, true);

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
  await runMigrationFile('fixture-fresh.surql', freshSql, freshQuery, { timeoutMs: 10_000 });
  await runMigrationFile('fixture-fresh.surql', freshSql, freshQuery, { timeoutMs: 10_000 });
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
  console.log(JSON.stringify({ result: 'pass', backend: 'tikv', drain: true,
    rowCounts: tables, freshCreates, matchingSkipped: 4, driftBlocked: true, indexDdlsDuringReplay: 0, metadataReads: reads,
    scope: 'safe migration on existing indexes only; not a reproduction of the old stall' }));
} finally {
  await db.close();
}
