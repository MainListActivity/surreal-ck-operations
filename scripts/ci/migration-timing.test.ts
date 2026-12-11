import { test, expect } from 'bun:test';
import { fixtureTiming } from './migration-timing.ts';

test('emits numeric positions and bounded subphase durations, not raw inputs', async () => {
  const diag = fixtureTiming(async () => []);
  diag.log('migration file=015-fixture.surql statement=5 table=task index=fixture status=start');
  for(let i=0; i<15; i++) await diag.query('arbitrary private data', { password:'private' });
  await diag.query('RETURN (INFO FOR TABLE private).indexes;');
  await diag.query('DEFINE INDEX IF NOT EXISTS private');
  await diag.query('RETURN (INFO FOR TABLE private).indexes;');
  const rows=diag.diagnostics();
  expect(rows).toHaveLength(12);
  expect(rows.slice(-3).map(row => row.split(' ')[3])).toEqual(['phase=index_lookup','phase=index_create','phase=index_readback']);
  for (const row of rows) expect(row).toMatch(/^fixture step=15 statement=5 phase=(statement|index_lookup|index_create|index_readback) result=ok elapsed_ms=\d+$/);
});

test('aborted request is never retried or marked successful, underlying error remains intact', async () => {
  const c=new AbortController(), err=new Error('sensitive'), calls: AbortSignal[]=[];
  const diag=fixtureTiming(async (_,__,signal) => { calls.push(signal!); c.abort(); throw err; });
  await expect(diag.query('sensitive',{},c.signal)).rejects.toBe(err);
  expect(calls).toEqual([c.signal]);
  expect(diag.diagnostics()).toHaveLength(1);
  expect(diag.diagnostics()[0]).toMatch(/result=aborted_unknown elapsed_ms=\d+$/);
});
