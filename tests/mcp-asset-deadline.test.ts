import {afterEach,beforeEach,expect,test} from 'bun:test';
import type {Surreal} from 'surrealdb';
import {installLandscapeSource} from '../src/landscape.ts';
import {runCloudAssetAction,type CloudAssetAuth,type CloudAssetJobRequest} from '../src/mcp-cloud-diagnose.ts';
import {MCP_CLOUD_ASSET_JOB} from '../src/mcp-bound-jobs.ts';
import {executeMcpBoundJob} from '../src/mcp-bound-exec.ts';
import {sha256Hex} from '../src/sha256.ts';

const subject='fixture-agent',project='sck_company',asset='mac-native',scope='product.iterate' as const;
const sessionId='fixture-session',tenantId='fixture-tenant',now=Date.parse('2026-01-01T00:00:00Z');
const result={asset,jobId:'fixture-job',exitCode:0,timedOut:false,stdout:'fixture safe output',stderr:'',truncated:false};
const auth:CloudAssetAuth={subject,projects:[project],roles:['engineering'],sessionId,tenantId,scope,
  enabled:true,tokenExpiresAt:now+600_000};
const args={project,asset,action:'exec',command:'uname',timeoutSec:30};
const job=(expires:number,timeoutSec=30):Record<string,unknown>=>({subject,projects:[project],roles:['engineering'],
  sessionId,tenantId,scope,project,assetId:asset,timeoutSec,expiresAt:new Date(expires).toISOString(),
  plan:{kind:'os-version',pipeline:[]}});
beforeEach(()=>installLandscapeSource(()=>({version:1,updatedAt:'2026-01-01',rules:[],hosts:[
  {id:'mac-native',kind:'mac',baselineUnits:[],compute:{assetId:asset,label:'fixture',kind:'local-runner',
    nodeId:'native:mac-native',projects:[project],scopes:[scope]}}],
  repos:[{id:'company',github:'fixture/test',project,purpose:'synthetic',status:'active'}],services:[{id:'fixture-service',repo:'company',host:'mac-native',kind:'launchd',
     unit:'org.fixture.agent',deploy:'fixture',rollback:'fixture',status:'active',verified:true}]})));
afterEach(()=>installLandscapeSource(undefined));

test('asset admission: 60s queue buffer; token expiry clips window and does not require a full requested timeout',async()=>{
  let clock=now;
  const queued:CloudAssetJobRequest[]=[];
  const deps={db:{} as Surreal,now:()=>clock,beforeExec:async()=>{},exec:{runAsset:async(input:CloudAssetJobRequest)=>{
    queued.push(input);return result;
  }}};
  await runCloudAssetAction(args,auth,deps);
  expect(queued.at(-1)?.expiresAt).toBe(new Date(now+90_000).toISOString());
  await runCloudAssetAction({...args,timeoutSec:120},auth,deps);
  expect(queued.at(-1)?.expiresAt).toBe(new Date(now+180_000).toISOString());
  await runCloudAssetAction(args,{...auth,tokenExpiresAt:now+20_000},deps);
  expect(queued.at(-1)?.expiresAt).toBe(new Date(now+20_000).toISOString());
  expect(queued.at(-1)?.timeoutSec).toBe(30);
  await runCloudAssetAction(args,{...auth,tokenExpiresAt:now+1_001},deps);
  expect(queued.at(-1)?.expiresAt).toBe(new Date(now+1_001).toISOString());
  for(const expired of [now+1000,now,now-1,NaN]){
    await expect(runCloudAssetAction(args,{...auth,tokenExpiresAt:expired},deps)).rejects.toMatchObject({code:'forbidden'});
  }
  expect(queued).toHaveLength(4);
  // Independent delivery fence rejects late results even if a runner
  // mistakenly returns an apparently successful receipt.
  await expect(runCloudAssetAction(args,{...auth,tokenExpiresAt:now+5000},{...deps,
    exec:{runAsset:async()=>{clock+=5000;return result;}}})).rejects.toMatchObject({code:'forbidden'});
});

// Synthetic authorizations drive the actual runner function. No host commands
// are invoked; the separate real-fork suite exercises DB and HTTP boundaries.
function runnerAt(start:number){
  let clock=start,revoked=false,allowed=true,principalEnabled=true,lifecycleDisabled=false,epoch=0;
  const budgets:number[]=[],auditReasons:string[]=[];
  let onAudit:(reason:string)=>void=()=>{},onExecute:()=>void=()=>{};
  const db={
    query:async(sql:string,vars?:Record<string,unknown>)=>{
      if(sql.startsWith('SELECT principals'))return [[{principals:[{sub:subject,enabled:principalEnabled,providers:['cloud-agent'],
        label:'fixture',cloudAgent:{identityKey:subject,tenantId,scope,identity:'executor'}}]}]];
      // Synthetic clock adapter for the production atomic subject + lifecycle + session read.
      // Validate every scope key; unknown transactions remain fail-closed.
      if(sql.includes('record::exists($sid)')&&vars?.sub===subject&&
        (vars.fence as {id?:string})?.id==='mcp_agent_revoke:sub:'+subject&&
        (vars.sid as {id?:string})?.id==='mcp_agent_revoke:session:'+sessionId&&
        (vars.mode as {id?:string})?.id==='agent:enabled:'+sha256Hex(subject))return [{blocked:revoked||lifecycleDisabled||(vars.check_epoch===true&&vars.epoch!==epoch)}];
      if(sql.startsWith('CREATE ops_audit')){
        auditReasons.push(String(vars?.reason));onAudit(String(vars?.reason));return [[]];
      }
      throw new Error('unexpected fixture query');
    },
    select:async(record:{id:string})=>{
      if(String(record.id).startsWith('agent:enabled:'))return lifecycleDisabled?{kind:'agent_enabled',sub:subject,enabled:false,phase:'pending',revision:1}:epoch?{kind:'agent_enabled',sub:subject,enabled:true,phase:'complete',revision:epoch}:undefined;
      if(String(record.id).includes('mcp_agent_revoke:session:'))return revoked?{state:'revoked'}:undefined;
      if(String(record.id).includes('mcp_agent_revoke:sub:'))return undefined;
      return {enabled:true,subject,projects:allowed?[project]:['other'],roles:['engineering']};
    }
  } as unknown as Surreal;
  const run=(input:Record<string,unknown>)=>executeMcpBoundJob(MCP_CLOUD_ASSET_JOB,input,{
    db,now:()=>clock,ops:{mcpBoundCall:async()=>{throw new Error('unexpected legacy broker');}},
    assetExec:{actor:'mcp:'+subject,runnerId:'native:mac-native',execute:async(_asset,_policy,_plan,budget)=>{
      budgets.push(budget);onExecute();return result;
    }}
  });
  return {run,budgets,auditReasons,rotate:()=>{epoch+=2;},
    setClock:(v:number)=>{clock=v;},advance:(v:number)=>{clock+=v;},revoke:()=>{revoked=true;},removeGrant:()=>{allowed=false;},
    disable:()=>{principalEnabled=false;},disableLifecycle:()=>{lifecycleDisabled=true;},onAudit:(fn:(reason:string)=>void)=>{onAudit=fn;},onExecute:(fn:()=>void)=>{onExecute=fn;}};
}
test('queue longer than old allowance: runner computes floor budget and never extends deadline',async()=>{
  // An admitted 90s window has already spent 65.501s (rather than the
  // original 20s allowance), plus 233ms of audit/re-authorization overhead.
  const r=runnerAt(now+65_501);
  r.onAudit(reason=>{if(reason.endsWith(':authorized'))r.advance(233);});
  expect(await r.run(job(now+90_000))).toMatchObject(result);
  expect(r.budgets).toEqual([24]);
  expect(r.auditReasons).toContain('mcp:asset:runner:completed');
  const capped=runnerAt(now);
  await capped.run(job(now+180_000,120));
  await capped.run(job(now+190_000,120));
  expect(capped.budgets).toEqual([120,120]);
  await expect(capped.run(job(now+190_001,120))).rejects.toMatchObject({code:'forbidden'});
  expect(capped.budgets).toHaveLength(2);
});

test('1s inclusive refusal at entry and after audit; 1001ms permits only one second',async()=>{
  const r=runnerAt(now);
  for(const expires of [now-1,now,now+1000])await expect(r.run(job(expires))).rejects.toMatchObject({code:'forbidden'});
  expect(r.budgets).toEqual([]);
  await r.run(job(now+1001));
  expect(r.budgets).toEqual([1]);
  const overhead=runnerAt(now);
  overhead.onAudit(reason=>{if(reason.endsWith(':authorized'))overhead.advance(201);});
  await expect(overhead.run(job(now+1201))).rejects.toMatchObject({code:'forbidden'});
  expect(overhead.budgets).toEqual([]);
});

test('shrinking deadline does not bypass grant, principal or session fences, including delivery and post-audit time',async()=>{
  for(const deny of ['removeGrant','revoke','disable','disableLifecycle'] as const){
    const r=runnerAt(now+65_000);r.onAudit(reason=>{if(reason.endsWith(':authorized'))r[deny]();});
    await expect(r.run(job(now+90_000))).rejects.toMatchObject({code:'forbidden'});
    expect(r.budgets).toEqual([]);
    const after=runnerAt(now+65_000);after.onExecute(after[deny]);
    await expect(after.run(job(now+90_000))).rejects.toMatchObject({code:'forbidden'});
    expect(after.budgets).toEqual([25]);
  }
  const late=runnerAt(now+65_000);late.onExecute(()=>late.setClock(now+90_000));
  await expect(late.run(job(now+90_000))).rejects.toMatchObject({code:'forbidden'});
  const auditLag=runnerAt(now+65_000);
  auditLag.onAudit(reason=>{if(reason.endsWith(':completed'))auditLag.setClock(now+90_001);});
  await expect(auditLag.run(job(now+90_000))).rejects.toMatchObject({code:'forbidden'});
});

test('runner generation is locked at admission through delivery; untouched legacy rows remain compatible',async()=>{
  const r=runnerAt(now),original=job(now+90_000);
  r.rotate();
  await expect(r.run(original)).rejects.toMatchObject({code:'forbidden'});
  expect(r.budgets).toHaveLength(0);
  await expect(r.run({...original,authRevision:2})).resolves.toMatchObject(result);
  r.onExecute(r.rotate);
  await expect(r.run({...original,authRevision:2})).rejects.toMatchObject({code:'forbidden'});
  const afterAudit=runnerAt(now);
  afterAudit.onAudit(x=>{if(x.endsWith(':completed'))afterAudit.rotate();});
  await expect(afterAudit.run(original)).rejects.toMatchObject({code:'forbidden'});
  await expect(runnerAt(now).run(original)).resolves.toMatchObject(result);
});
