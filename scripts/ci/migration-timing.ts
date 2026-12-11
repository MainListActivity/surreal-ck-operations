// Synthetic CI only. Keep the last bounded timings; never retain SQL, bindings or errors.
import type { MigrationQuery } from '../../src/schema-migration.ts';

export function fixtureTiming(query: MigrationQuery) {
  let file = -1, statement = 0, created = false;
  const rows: string[] = [];
  function record(row: string) {
    if (rows.length === 12) rows.shift();
    rows.push(row);
  }
  return {
    log(message: string) {
      const start = /^migration file=(\d{3})-[a-z0-9-]+\.surql (?:phase=[a-z_]+ )?statement=(\d+)(?: table=[a-z0-9_]+ index=[a-z0-9_]+)? status=start$/.exec(message);
      if (start) { file = Number(start[1]); statement = Number(start[2]); created = false; }
      else if (message.endsWith(' status=start')) { file = -1; statement = 0; created = false; }
    },
    async query(sql: string, vars?: Record<string, unknown>, signal?: AbortSignal) {
      const phase = /^RETURN \(INFO FOR TABLE .*\)\.indexes;$/.test(sql)
        ? (created ? 'index_readback' : 'index_lookup')
        : /^DEFINE INDEX IF NOT EXISTS /.test(sql) ? 'index_create' : 'statement';
      if (phase === 'index_create') created = true;
      const tag = 'fixture step=' + file + ' statement=' + statement + ' phase=' + phase;
      const t = performance.now();
      let done = false;
      const end = (result: string) => {
        if (!done) record(tag+' result='+result+' elapsed_ms='+Math.round(performance.now()-t));
        done = true;
      };
      const abort = () => end('aborted_unknown');
      signal?.addEventListener('abort', abort, { once: true });
      try {
        signal?.throwIfAborted();
        const value = await query(sql, vars, signal);
        end('ok'); return value;
      } catch (err) { end(signal?.aborted ? 'aborted_unknown' : 'error'); throw err; }
      finally { signal?.removeEventListener('abort', abort); }
    },
    diagnostics: () => [...rows],
  };
}
