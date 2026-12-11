import { test, expect } from 'bun:test';
import { CompanyError } from '../../src/core-errors.ts';
import { documentAudit, documentAuditName } from '../src/docs-audit.ts';
import type { AuditEntry } from '../../src/command-guard.ts';
const marker = 'SYNTHETIC_CONTENT_DO_NOT_LOG';
const commands = ['mcp.docs_search','mcp.docs_get','mcp.docs_put','docs.list_drafts','docs.publish','docs.retract'];
for (const command of commands) test(command + ' releases data only to caller', async () => {
  const rows: AuditEntry[] = [];
  const result = new Proxy({ body: marker }, { ownKeys() { throw Error('result enumerated'); }});
  expect(await documentAudit(command,'agent','fixture',async row => { rows.push(row); },async () => result)).toBe(result);
  expect(rows).toHaveLength(2);
  expect(rows.map(r => r.command)).toEqual(['docs.intent',command]);
  expect(rows[0]!.summary).toBe(rows[1]!.summary);
  expect(rows[0]!.summary!.startsWith(command+':')).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(marker);
  for(const r of rows) expect(r).toMatchObject({actorKind:'agent',actor:'fixture',args:{},outcome:'ok'});
});
test('denials and exceptions have stable audit and wire messages', async () => {
  for (const error of [new CompanyError('forbidden',marker,false,{trace:marker}),new Error(marker)]) {
    const rows: AuditEntry[] = [];
    let caught: unknown;
    try { await documentAudit(commands[0]!,'agent','fixture',async row => {rows.push(row);}, async () => {throw error;}); }
    catch (failure) {caught = failure;}
    expect(caught).toBeInstanceOf(CompanyError);
    expect((caught as Error).message).not.toContain(marker);
    expect(JSON.stringify(rows)).not.toContain(marker);
    expect(rows[1]?.reason).toBe(error instanceof CompanyError ? 'forbidden' : 'unavailable');
  }
});
test('unknown names never echo the supplied suffix; audit outage withholds response', async () => {
  expect(documentAuditName('task_current')).toBeUndefined();
  let ran=false; const rows: AuditEntry[]=[];
  await expect(documentAudit('docs.'+marker,'owner','fixture',async r => {rows.push(r);},async () => {ran=true;})).rejects.toThrow('文档请求无效');
  expect(ran).toBe(false); expect(rows[1]?.command).toBe('docs.unknown');
  await expect(documentAudit(commands[0]!,'agent','fixture',async () => {throw Error(marker);},async () => marker)).rejects.toThrow('文档审计不可用');
});

test('failed attempt audit prevents handler execution; failed completion does not release content', async()=>{
  let executed=0;
  const run=async()=>{executed++;return marker;};
  await expect(documentAudit('mcp.docs_put','agent','fixture',async()=>{throw new Error(marker)},run)).rejects.toThrow('文档审计不可用');
  expect(executed).toBe(0);
  await expect(documentAudit('mcp.docs_get','agent','fixture',async row=>{if(row.command!=='docs.intent') throw new Error(marker)},run)).rejects.toThrow('文档审计不可用');
  expect(executed).toBe(1);
});
