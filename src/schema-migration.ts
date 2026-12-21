import { isRetryableConflict } from 'surrealdb';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

/** Only repository-owned schema text is accepted. Never print SQL, INFO values, or driver errors. */
export type MigrationQuery = (sql: string, vars?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
export const MIGRATION_STATEMENT_MS = 45_000;
export interface MigrationOptions {
  /** Internal plan labels/policies are supplied only for a verified current cloud marker. */
  phase?: 'preflight';
  statementOffset?: number;
  indexAction?: (index: number) => 'must_exist' | undefined;
  log?: (line: string) => void;
  timeoutMs?: number;
  vars?: Record<string, unknown>;
}

class MigrationFault extends Error {}
const fail = (code: string): never => { throw new MigrationFault(code); };

/** Split our schema dialect only at top-level semicolons. Retain quoted and regex literals verbatim;
 * comments become whitespace. Do not silently separate transaction/session-scoped declarations. */
export function migrationStatements(source: string): string[] {
  const statements: string[] = [];
  let buf = '', quote = '', bracket = false, block = 0, line = false;
  const stack: string[] = [];
  const flush = () => {
    const sql = buf.trim();
    if (sql) {
      if (/^(?:LET|BEGIN|COMMIT|CANCEL|USE|OPTION)\b/i.test(sql)) fail('unsupported_session_scoped_statement');
      statements.push(sql);
    }
    buf = '';
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === '\n' || c === '\r') { line = false; buf += ' '; } continue; }
    if (block) {
      if (c === '/' && n === '*') { block++; i++; }
      else if (c === '*' && n === '/') { block--; i++; }
      continue;
    }
    if (quote) {
      buf += c;
      if (c === '\\' && i + 1 < source.length) { buf += source[++i]; continue; }
      if (quote === '/') {
        if (c === '[') bracket = true;
        if (c === ']') bracket = false;
      }
      if (c === quote && !bracket) quote = '';
      continue;
    }
    if ((c === '-' && n === '-') || (c === '/' && n === '/') || c === '#') {
      line = true; buf += ' '; if (c !== '#') i++; continue;
    }
    if (c === '/' && n === '*') { block = 1; buf += ' '; i++; continue; }
    if (c === '/') {
      // No ambiguous division/regexp syntax in the governed schema corpus.
      if (!/[=~(,]\s*$/.test(buf)) fail('unsupported_slash_expression');
      quote = '/'; bracket = false;
    } else if (c === "'" || c === '"' || c === '`' || c === '⟨') quote = c === '⟨' ? '⟩' : c;
    else if (c === '(' || c === '[' || c === '{') stack.push(c === '(' ? ')' : c === '[' ? ']' : '}');
    else if (c === ')' || c === ']' || c === '}') { if (stack.pop() !== c) fail('unbalanced_schema'); }
    else if (c === ';' && !stack.length) { flush(); continue; }
    buf += c;
  }
  if (stack.length || quote || block) fail('unbalanced_schema');
  flush();
  return statements;
}

type IndexSpec = { name: string; table: string; fields: string[]; unique: boolean };
const ident = '[A-Za-z_][A-Za-z0-9_]*';
const field = ident + '(?:\\s*\\.\\s*' + ident + ')*';
const indexPattern = new RegExp('^DEFINE\\s+INDEX\\s+(?:(?:IF\\s+NOT\\s+EXISTS|OVERWRITE)\\s+)?(' + ident
  + ')\\s+ON\\s+(?:TABLE\\s+)?(' + ident + ')\\s+(?:FIELDS|COLUMNS)\\s+(' + field
  + '(?:\\s*,\\s*' + field + ')*)(?:\\s+(UNIQUE))?\\s*;?$', 'i');
function indexSpec(sql: string): IndexSpec | undefined {
  const match = indexPattern.exec(sql.trim());
  return match ? { name: match[1], table: match[2], fields: match[3].split(',').map(f => f.replace(/\s/g, '')), unique: !!match[4] } : undefined;
}
function compareIndex(want: IndexSpec, actual: unknown): void {
  // Untrusted metadata can include comments/expressions containing sensitive strings. Report
  // positions and only field names from the checked-in expectation, never text from metadata.
  const got = typeof actual === 'string' && indexSpec(actual);
  if (!got) return fail('index_drift difference=unsupported_definition');
  if (got.name !== want.name || got.table !== want.table) fail('index_drift difference=identity');
  const diffs: string[] = [];
  if (got.unique !== want.unique) diffs.push('unique:' + Number(want.unique) + '->' + Number(got.unique));
  if (got.fields.length !== want.fields.length) diffs.push('field_count:' + want.fields.length + '->' + got.fields.length);
  for (const [i, f] of want.fields.entries()) if (got.fields[i] !== f) diffs.push('field_' + (i + 1) + ':expected_' + f);
  if (diffs.length) fail('index_drift difference=' + diffs.join(','));
}
function errorClass(err: unknown): string {
  if (err instanceof MigrationFault) return err.message;
  // Keep the original error and URLs out of all logs/child errors, even driver syntax excerpts.
  const msg = err instanceof Error ? err.message : '';
  if (/connection.*(?:closed|lost)|disconnect/i.test(msg)) return 'connection_lost_outcome_unknown';
  if (/time[ -]?out|timed out|deadline/i.test(msg)) return 'timeout_outcome_unknown';
  if (/transaction conflict|transaction can be retried/i.test(msg)) return 'transaction_conflict';
  return 'query_failed';
}

/** Per-file and per-statement monotonic timing. An uncertain response is terminal. No replay,
 * no proceeding to the next file and no asynchronous follow-up dispatch after a deadline. */
export async function runMigrationFile(file: string, sql: string, query: MigrationQuery, options: MigrationOptions = {}): Promise<void> {
  const log = options.log ?? (() => {});
  if (!/^(?:[0-9]{3}-[a-z0-9-]+\.surql|inline-[0-9]+)$/.test(file)) fail('invalid_schema_label');
  const timeout = options.timeoutMs ?? MIGRATION_STATEMENT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300_000) fail('invalid_statement_deadline');
  const fileAt = performance.now(), prefix = 'migration file=' + file + (options.phase ? ' phase=' + options.phase : '');
  const elapsed = (since: number) => Math.round(performance.now() - since);
  log(prefix + ' status=start');
  try {
    for (const [idx, stmt] of migrationStatements(sql).entries()) {
      const start = performance.now(), end = start + timeout;
      const label = prefix + ' statement=' + (idx + 1 + (options.statementOffset ?? 0));
      const isIndex = /^DEFINE\s+INDEX\b/i.test(stmt);
      const spec = isIndex ? indexSpec(stmt) : undefined;
      const identity = spec ? ' table=' + spec.table + ' index=' + spec.name : '';
      const tag = label + identity;
      log(tag + ' status=start');
      // A database call that loses its answer may still finish on the server. Abort waiting,
      // never infer rollback and never dispatch any more SQL in this migration.
      const send = async (s: string, vars?: Record<string, unknown>): Promise<unknown> => {
        const remaining = Math.floor(end - performance.now());
        if (remaining < 1) return fail('timeout_outcome_unknown');
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            new Promise<never>((_, reject) => { timer = setTimeout(() => {
              reject(new MigrationFault('timeout_outcome_unknown')); controller.abort();
            }, remaining); }),
            query(s, vars, controller.signal),
          ]);
        } finally { clearTimeout(timer); }
      };
      try {
        let outcome = 'ok';
        const action = options.indexAction?.(idx);
        if (isIndex) {
          if (!spec) throw new MigrationFault('unsupported_expected_index');
          const read = async (): Promise<{ found: boolean; definition: unknown }> => {
            const raw = await send('RETURN (INFO FOR TABLE ' + spec.table + ').indexes;');
            const map: unknown = Array.isArray(raw) && raw.length === 1 ? raw[0] : null;
            if (!map || typeof map !== 'object' || Array.isArray(map)
              || ![null, Object.prototype].includes(Object.getPrototypeOf(map))) return fail('index_metadata_unavailable');
            return { found: Object.hasOwn(map, spec.name), definition: (map as Record<string, unknown>)[spec.name] };
          };
          const before = await read();
          if (before.found) { compareIndex(spec, before.definition); outcome = 'skip_match'; }
          else {
            if (action === 'must_exist') fail('historical_index_missing_manual_plan');
            // Non-overwriting create even if another installer creates the name after INFO.
            await send('DEFINE INDEX IF NOT EXISTS ' + spec.name + ' ON ' + spec.table
              + ' FIELDS ' + spec.fields.join(', ') + (spec.unique ? ' UNIQUE;' : ';'));
            const after = await read();
            if (!after.found) fail('index_create_unverified');
            compareIndex(spec, after.definition);
            outcome = 'create_verified';
          }
        } else {
          await send(stmt + ';', options.vars);
        }
        log(tag + ' status=' + outcome + ' ms=' + elapsed(start));
      } catch (e) {
        const reason = errorClass(e);
        log(tag + ' status=failed ms=' + elapsed(start) + ' reason=' + reason);
        throw new MigrationFault(tag + ' ' + reason);
      }
    }
    log(prefix + ' status=ok ms=' + elapsed(fileAt));
  } catch (e) {
    log(prefix + ' status=failed ms=' + elapsed(fileAt));
    throw e;
  }
}

export interface MigrationStep {
  file: string;
  sql: string;
  vars?: Record<string, unknown>;
  /** 055 has configuration substitutions; attest the checked-in template, never hash/log any credentials. */
  accessTemplate?: string;
  accessRendering?: { jwksUrl: string; issuer: string; ownerSubjects?: readonly string[] };
}

// Independently derived from the EXISTING, ordered nonfresh plan at 2450311a:
// 73 checked-in .surql files (including the unrendered 055 template), 51 inline statements.
// A release or plan change requires a newly reviewed upgrade policy, not an automatic re-pin.
// 0.13.97 裁决：新增 077-feedback-triage-alert.surql（仅放宽 ops_alert.source 枚举）与其 schema_version 77
// inline 登记，计划 126 个有序条目；哈希按与 0.13.96 相同的算法对完整有序计划独立复算后登记。
export const CERTIFIED_01397_PLAN_SHA256 = '9e03db0993af5537e128ee00ab89830eb09621f8c8d692c0f63ef718de8e97e9';
// 0.13.103 安全裁决（P0）：055 owner ACCESS 收紧为「签发方 + sub ∈ 老板名单」单行定义，
// 新增 {{OWNER_SUBJECTS}} 动态占位（与 IdP 两项同例：替换值不入哈希）。模板本身变化，
// 摘要按新版本单独登记、不动旧发布共用的 0.13.97 摘要；哈希按同一算法对完整有序计划独立复算。
export const CERTIFIED_013103_PLAN_SHA256 = '92d78b8a45f39542573cad6cc68711145a00e8281f10dc27617ee6b106bea361';
/** 每个 release 独立登记其认证计划哈希；schema 不变的 release 沿用同一哈希（计划逐位相同），
 * schema 变化必须重新独立复算。0.13.98 裁决：schema 无变更，计划与 0.13.97 逐位一致，沿用同一哈希。 */
export const CERTIFIED_PLAN_SHA256_BY_RELEASE: Readonly<Record<string, string>> = {
  '0.13.97': CERTIFIED_01397_PLAN_SHA256,
  '0.13.98': CERTIFIED_01397_PLAN_SHA256,
  '0.13.99': CERTIFIED_01397_PLAN_SHA256,
  '0.13.100': CERTIFIED_01397_PLAN_SHA256,
  '0.13.101': CERTIFIED_01397_PLAN_SHA256,
  '0.13.102': CERTIFIED_01397_PLAN_SHA256,
  '0.13.103': CERTIFIED_013103_PLAN_SHA256,
  '0.13.104': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.105': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.106': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.107': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.108': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.109': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.110': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.111': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.112': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.113': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.114': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.115': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.116': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.117': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.118': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.119': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  // 0.13.120：schema 仍为 078，计划逐位一致，沿用同一哈希（对齐 5f7c700f 补登先例：升版本即须登记）。
  '0.13.120': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  // 0.13.121：schema 仍为 078，计划逐位一致，沿用同一哈希。
  '0.13.121': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.122': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.123': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.124': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.125': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.126': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.127': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.128': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.129': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.130': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.131': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.132': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.133': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
  '0.13.134': '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7',
};
export function assertCertifiedCurrentPlan(steps: MigrationStep[], release: string, installed: number, target: number): void {
  const certified = CERTIFIED_PLAN_SHA256_BY_RELEASE[release];
  const current = release === '0.13.104' || release === '0.13.105' || release === '0.13.106' || release === '0.13.107' || release === '0.13.108' || release === '0.13.109' || release === '0.13.110' || release === '0.13.111' || release === '0.13.112' || release === '0.13.113' || release === '0.13.114' || release === '0.13.115' || release === '0.13.116' || release === '0.13.117' || release === '0.13.118' || release === '0.13.119' || release === '0.13.120' || release === '0.13.121' || release === '0.13.122' || release === '0.13.123' || release === '0.13.124' || release === '0.13.125' || release === '0.13.126' || release === '0.13.127' || release === '0.13.128' || release === '0.13.129' || release === '0.13.130' || release === '0.13.131' || release === '0.13.132' || release === '0.13.133' || release === '0.13.134' ? 78 : 77;
  if (!certified || installed !== current || target !== current) fail('current_schema_release_not_certified');
  const body = steps.map(s => {
    if (s.file !== '055-access.surql') return [s.file, s.sql, s.vars ?? null];
    if (!s.accessTemplate) return fail('current_schema_plan_not_certified');
    // Dynamic IdP substitutions are not logged or hashed. Check that the actual SQL differs ONLY
    // by those authorized substitutions. When disabled, 055 must contain no submitted statement.
    const actual055 = s.accessRendering ? s.accessTemplate
      .replaceAll('{{COMPANY_JWKS_URL}}', () => s.accessRendering!.jwksUrl)
      .replaceAll('{{COMPANY_ISSUER}}', () => s.accessRendering!.issuer)
      .replaceAll('{{OWNER_SUBJECTS}}', () => `[${(s.accessRendering!.ownerSubjects ?? []).map((sub) => `'${sub}'`).join(', ')}]`) : '';
    if (s.sql !== actual055) return fail('current_schema_plan_not_certified');
    return [s.file, s.accessTemplate, s.vars ?? null];
  });
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  if (hash !== certified) fail('current_schema_plan_not_certified');
}

// Exact .4 fork INFO rendering, including permissions; do not normalize away unknown clauses.
const SOURCE_075 = "DEFINE FIELD source ON ops_alert TYPE string ASSERT $value INSIDE ['surreal-ck-server', 'surreal-ck-host'] PERMISSIONS FULL";
const SOURCE_077 = SOURCE_075.replace("'surreal-ck-host']", "'surreal-ck-host', 'company-owner-end']");
const FIELD_INFO = 'RETURN (INFO FOR TABLE ops_alert).fields.source;';
function transactionalDelta(query: MigrationQuery, delta: string, options: MigrationOptions): MigrationQuery {
  return async (statement, vars, signal) => {
    for (let attempt=0;;attempt++) {
      signal?.throwIfAborted();
      try { return await query('BEGIN TRANSACTION;\n'+statement+'\nCOMMIT TRANSACTION;', vars, signal); }
      catch (err) {
        if (attempt >= 2 || !isRetryableConflict(err) || signal?.aborted) throw err;
        options.log?.('migration delta='+delta+' retry=definitive_transaction_conflict attempt='+(attempt+2));
        await new Promise(r => setTimeout(r, [50,150][attempt]));
      }
    }
  };
}

export async function certified077(steps: MigrationStep[], query: MigrationQuery, release: string, installed: number,
  target: number, tables: readonly string[], options: MigrationOptions = {}): Promise<void> {
  if (release === '0.13.98' && installed !== 77) fail('d64_requires_verified_schema_077');
  if (installed !== 76 && installed !== 77) fail('uncertified_forward_start');
  // Certifies every 076 file, the single widening and the trailing marker in exact order.
  assertCertifiedCurrentPlan(steps, release, target, target);
  await verifyCurrentSchemaReadOnly(steps, query, [...new Set([...tables, 'task', 'ops_job', 'ops_audit', 'ops_alert'])], options);
  let field: unknown;
  await runMigrationFile('inline-0', FIELD_INFO, async (sql,v,s) => {
    const out = await query(sql,v,s); field = Array.isArray(out) && out.length === 1 ? out[0] : undefined; return out;
  }, {...options, phase:'preflight'});
  if (field !== SOURCE_077 && (installed !== 76 || field !== SOURCE_075)) fail('ops_alert_source_definition_drift');
  if (installed === 77) { options.log?.('migration status=current_marker_verified_readonly schema_version=77 release='+release); return; }
  // One explicit transaction in one pinned request; neither its body nor COMMIT travels separately.
  const ddl = migrationStatements(steps[steps.length-2]!.sql)[0]!;
  const sql = `IF (SELECT VALUE schema_version FROM ONLY company_meta:installation) = 76 {
    IF (INFO FOR TABLE ops_alert).fields.source = $old { ${ddl}; };
    IF (INFO FOR TABLE ops_alert).fields.source != $next { THROW 'source_drift'; };
    UPDATE company_meta:installation SET schema_version = 77 WHERE schema_version = 76;
    IF (SELECT VALUE schema_version FROM ONLY company_meta:installation) != 77 { THROW 'marker_drift'; };
  } ELSE { THROW 'marker_drift'; };`;
  const submit = transactionalDelta(query, '076_to_077', options);
  await runMigrationFile('077-feedback-triage-alert.surql', sql, submit, {...options, vars:{old:SOURCE_075,next:SOURCE_077}});
  for (const [statement, expected] of [[FIELD_INFO,SOURCE_077], ['SELECT VALUE schema_version FROM ONLY company_meta:installation;',77]] as const) {
    await runMigrationFile('inline-0', statement, async (q,v,s) => {
      const raw = await query(q,v,s);
      if (!Array.isArray(raw) || raw.length !== 1 || raw[0] !== expected) fail('committed_state_readback_mismatch');
      return raw;
    }, {...options,phase:'preflight'});
  }
  options.log?.('migration delta=076_to_077 status=verified schema_version=77');
}

/** Build the effective catalog from the same ordered steps we actually execute. Index identities
 * include their table. A later REMOVE TABLE erases all its earlier definitions, even if the
 * table name is later reused; later definitions supersede earlier ones strictly by position. */
function currentIndexPlan(steps: MigrationStep[]) {
  type Ref = { step: number; stmt: number; sql: string };
  const live = new Map<string, Map<string, Ref>>();
  const retiredTables = new Set<string>();
  for (const [i, step] of steps.entries()) for (const [j, sql] of migrationStatements(step.sql).entries()) {
    if (/^DEFINE\s+INDEX\b/i.test(sql)) {
      const ix = indexSpec(sql);
      if (!ix) return fail('unsupported_expected_index');
      const table = live.get(ix.table) ?? new Map<string, Ref>();
      live.set(ix.table, table);
      table.set(ix.name, { step: i, stmt: j, sql });

    } else if (/^REMOVE\s+TABLE\b/i.test(sql)) {
      const m = /^REMOVE\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)$/i.exec(sql);
      if (!m) return fail('unsupported_table_removal');
      live.delete(m[1]); retiredTables.add(m[1]);
    } else if (/^DEFINE\s+TABLE\b/i.test(sql)) {
      const m = /^DEFINE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+|OVERWRITE\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(sql);
      if (!m) return fail('unsupported_table_definition');
      // Replaying the earlier DROP could erase the *current* table's data/active indexes.
      // Requires an explicit forward-only migration, never patch around the DROP blindly.
      if (retiredTables.has(m[1])) return fail('historical_table_reintroduced_manual_plan table=' + m[1]);
    } else if (/^REMOVE\s+INDEX\b/i.test(sql)) {
      const m = /^REMOVE\s+INDEX\s+(?:IF\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+(?:TABLE\s+)?([A-Za-z_][A-Za-z0-9_]*)$/i.exec(sql);
      if (!m) return fail('unsupported_index_removal');
      live.get(m[2])?.delete(m[1]);

    }
  }
  const current = [...live.values()].flatMap(t => [...t.values()]);
  return { current, retiredTables };
}

async function tableNames(query: MigrationQuery, options: MigrationOptions): Promise<string[]> {
  let names: unknown;
  await runMigrationFile('inline-0', 'RETURN object::keys((INFO FOR DB).tables);', async (s, v, signal) => {
    const raw = await query(s, v, signal);
    names = Array.isArray(raw) && raw.length === 1 ? raw[0] : undefined;
    return raw;
  }, { ...options, phase: 'preflight' });
  if (!Array.isArray(names) || names.some(t => typeof t !== 'string')) return fail('table_catalog_unavailable');
  return names;
}

/** Read-only by construction; read only catalog metadata for the current release, then return.
 * Extra tables (including legacy goal) are not read, removed, recreated or considered required.
 * Only checked-in current index names and release-table names may appear in diagnostics. */
export async function verifyCurrentSchemaReadOnly(steps: MigrationStep[], query: MigrationQuery,
  requiredTables: readonly string[], options: MigrationOptions = {}): Promise<void> {
  const plan = currentIndexPlan(steps);
  const names = await tableNames(query, options);
  for (const name of requiredTables) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) return fail('invalid_release_table_name');
    if (!names.includes(name)) return fail('release_table_missing table=' + name);
  }
  for (const ref of plan.current) {
    await runMigrationFile(steps[ref.step].file, ref.sql, query, { ...options, phase:'preflight',
      statementOffset: ref.stmt, indexAction: () => 'must_exist' });
  }
  options.log?.('migration status=current_schema_verified_readonly verified_indexes=' + plan.current.length
    + ' required_tables=' + requiredTables.length + ' mutation_statements=0');
}

export async function runMigrationPlan(steps: MigrationStep[], query: MigrationQuery, options: MigrationOptions & { mode:'fresh' }): Promise<void> {
  if (options?.mode !== 'fresh') return fail('bootstrap_requires_pristine_database');
  for (const step of steps) await runMigrationFile(step.file, step.sql, query, { ...options, vars: step.vars });
}

// The only writable transition is an existing 077 installation. Never replay 004/060.
// 078 checks the four exact legacy definitions and ownership INSIDE the same transaction.
export async function certified078(steps: MigrationStep[], query: MigrationQuery, release: string, installed: number,
  target: number, tables: readonly string[], options: MigrationOptions = {}): Promise<void> {
  if ((installed !== 77 && installed !== 78) || target !== 78) fail('uncertified_forward_start');
  assertCertifiedCurrentPlan(steps, release, target, target);
  await verifyCurrentSchemaReadOnly(steps, query, tables, options);
  const check = async (sql: string, expected: unknown, error: string) =>
    runMigrationFile('inline-0', sql, async (q,v,s) => {
      const raw = await query(q,v,s);
      if (!Array.isArray(raw) || raw.length !== 1 || raw[0] !== expected) fail(error);
      return raw;
    }, {...options, phase:'preflight'});
  await check(FIELD_INFO, SOURCE_077, 'ops_alert_source_definition_drift');
  if (installed === 77) {
    const step = steps.at(-1)!;
    if (step.file !== '078-retire-score-fields.surql' || migrationStatements(step.sql).length !== 1) fail('invalid_078_plan');
    await runMigrationFile(step.file, step.sql, transactionalDelta(query, '077_to_078', options), options);
  }
  await check('SELECT VALUE schema_version FROM ONLY company_meta:installation;',78,'committed_state_readback_mismatch');
  for (const table of ['employee','employee_def']) {
    await check('RETURN (INFO FOR TABLE '+table+').fields.scored = NONE AND (INFO FOR TABLE '+table+').fields.avg_score = NONE;',true,'retired_score_fields_remain');
  }
  options.log?.('migration delta='+installed.toString().padStart(3,'0')+'_to_078 status=verified schema_version=78 retired_score_definitions=0 mutation_transactions='+(installed === 77 ? 1 : 0));
}
