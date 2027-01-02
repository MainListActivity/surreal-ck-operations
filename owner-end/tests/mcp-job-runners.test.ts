import { describe, expect, test } from 'bun:test';
import type { RecordId, Surreal } from 'surrealdb';
import { installLandscapeSource } from '../../src/landscape.ts';
import type { CloudAssetJobRequest } from '../../src/mcp-cloud-diagnose.ts';
import { sealMcpTicket } from '../../src/mcp-ticket-seal.ts';
import { createMcpJobRunners } from '../src/mcp-job-runners.ts';
import { installMcpRunners, mcpRunnersOf } from '../src/mcp-runner-host.ts';

// These legacy subjects have never been enabled/disabled; all other reads must be explicit.
async function noLifecycle(id: RecordId) {
  if (id.table.name === 'company_meta' && String(id.id).startsWith('agent:enabled:')) return undefined;
  throw new Error('unexpected fixture record');
}

describe('mcp-job-runners / host', () => {
  test('installMcpRunners 登记后可被 mcpRunnersOf 读出；未登记为空', () => {
    installMcpRunners({});
    expect(mcpRunnersOf().verifyAuthTicket).toBeUndefined();
    expect(mcpRunnersOf().cloudDiagnose).toBeUndefined();

    const runners = createMcpJobRunners({
      db: async () => {
        throw new Error('db should not be touched in this test');
      },
    });
    installMcpRunners(runners);
    expect(mcpRunnersOf().verifyAuthTicket).toBe(runners.verifyAuthTicket);
    expect(mcpRunnersOf().cloudDiagnose).toBe(runners.cloudDiagnose);
    installMcpRunners({}); // 复位，避免污染其它用例
  });

  test('createMcpJobRunners：执行端超时 → temporarily_unavailable', async () => {
    const jobs = new Map<string, { state: string; result?: unknown; error?: unknown; command?: string }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    const db = {
      select: noLifecycle,
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          jobs.set(idOf(vars), { state: 'queued' });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          return [[row ? { ...row, id: key, command: 'mcp.verify_auth.issue' } : undefined].filter(Boolean)];
        }
        if (sql.includes('SET result')) return [[]];
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 50,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    await expect(runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    })).rejects.toMatchObject({ code: 'temporarily_unavailable' });
  });

  test('createMcpJobRunners：密封回执可打开且 scrub 后作业无明文', async () => {
    const jobs = new Map<string, { state: string; result?: unknown; error?: unknown; input?: string }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    let scrubbed: unknown;
    const db = {
      select: noLifecycle,
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          const id = idOf(vars);
          const content = vars?.content as { input?: string };
          const input = JSON.parse(String(content?.input ?? '{}')) as { deliverySeal: Parameters<typeof sealMcpTicket>[1] };
          const sealedTicket = sealMcpTicket('synth-ticket-body', input.deliverySeal);
          jobs.set(id, {
            state: 'done',
            input: content?.input,
            result: JSON.stringify({
              username: 'mcp_synth_verify',
              expiresAt: '2099-01-01T00:00:00.000Z',
              env: 'production',
              sealedTicket,
            }),
          });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          if (!row) return [[]];
          return [[{
            id: key,
            command: 'mcp.verify_auth.issue',
            state: row.state,
            result: row.result,
          }]];
        }
        if (sql.includes('SET result')) {
          scrubbed = vars?.result;
          return [[]];
        }
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 2_000,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    const issued = await runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    });
    expect(issued.ticket).toBe('synth-ticket-body');
    expect(issued.username).toBe('mcp_synth_verify');
    expect(String(scrubbed)).not.toContain('synth-ticket-body');
    expect(String(scrubbed)).not.toContain('sealedTicket');
  });

  test('createMcpJobRunners：执行端若回落明文 ticket → forbidden', async () => {
    const jobs = new Map<string, { state: string; result?: unknown }>();
    const idOf = (vars?: Record<string, unknown>) => String((vars?.job as { id?: string })?.id ?? '');
    const db = {
      select: noLifecycle,
      query: async (sql: string, vars?: Record<string, unknown>) => {
        if (sql.includes('CREATE $job')) {
          const id = idOf(vars);
          jobs.set(id, {
            state: 'done',
            result: JSON.stringify({
              ticket: 'plaintext-leak',
              username: 'u',
              expiresAt: '2099-01-01T00:00:00.000Z',
            }),
          });
          return [[]];
        }
        if (sql.includes('SELECT * FROM $job')) {
          const key = idOf(vars);
          const row = jobs.get(key);
          return [[row ? { ...row, id: key, command: 'mcp.verify_auth.issue' } : undefined].filter(Boolean)];
        }
        return [[]];
      },
    } as unknown as Surreal;

    const runners = createMcpJobRunners({
      db: async () => db,
      waitMs: 500,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    await expect(runners.verifyAuthTicket.issue({
      project: 'ops',
      alias: 'MCP_SYNTH_VERIFY',
      subject: 'mcp-grant:g_test',
      roles: ['qa'],
    })).rejects.toMatchObject({ code: 'forbidden' });
  });
});


test('asset polling respects the absolute authorization deadline, not a new window from enqueue',async()=>{
  const start=Date.now(),project='sck_company';
  installLandscapeSource(()=>({version:1,updatedAt:'2026-01-01',rules:[],hosts:[
    {id:'mac-native',kind:'mac',baselineUnits:[],compute:{assetId:'mac-native',label:'fixture',kind:'local-runner',
      nodeId:'native:mac-native',projects:[project],scopes:['product.iterate']}}],
    repos:[{id:'company',github:'fixture/test',project,purpose:'synthetic',status:'active'}],services:[{id:'fixture-service',repo:'company',host:'mac-native',kind:'launchd',
     unit:'org.fixture.agent',deploy:'fixture',rollback:'fixture',status:'active',verified:true}]}));
  try{
    let clock=start,cancelled=0,created=0,closed=0;
    const input:CloudAssetJobRequest={subject:'fixture-agent',projects:[project],roles:['engineering'],sessionId:'fixture-session',
      tenantId:'fixture-tenant',scope:'product.iterate',project,assetId:'mac-native',plan:{kind:'os-version',pipeline:[]},
      timeoutSec:30,expiresAt:new Date(start+90_000).toISOString()};
    let afterEnqueue=65_000,afterRead=70_000;
    const db={select:noLifecycle,query:async(sql:string)=>{
      if(sql.startsWith('CREATE $job')){created++;clock=start+afterEnqueue;return [[]];}
      if(sql.startsWith('SELECT * FROM $job')){clock=start+afterRead;return [[{state:'done',result:JSON.stringify({
        asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:'fixture receipt',stderr:''})}]];}
      if(sql.startsWith('UPDATE ONLY $job')){cancelled++;return [[]];}
      throw new Error('unexpected fixture SQL');
    },close:async()=>{closed++;}} as unknown as Surreal;
    const runner=createMcpJobRunners({db:async()=>db,now:()=>new Date(clock)}).cloudAssetExec;
    expect(await runner.runAsset(input)).toMatchObject({exitCode:0,timedOut:false,stdout:'fixture receipt'});
    // Same apparently successful DB result, but fetched after the original expiry.
    clock=start;afterRead=90_000;
    await expect(runner.runAsset(input)).rejects.toMatchObject({code:'temporarily_unavailable'});
    expect(cancelled).toBe(1);
    clock=start;afterEnqueue=90_000;
    await expect(runner.runAsset(input)).rejects.toMatchObject({code:'temporarily_unavailable'});
    expect(cancelled).toBe(2);
    clock=start+89_000;
    await expect(runner.runAsset(input)).rejects.toMatchObject({code:'forbidden'});
    expect(created).toBe(3);
    expect(closed).toBe(4);
  }finally{installLandscapeSource(undefined);}
});
