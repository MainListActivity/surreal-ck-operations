/** Owner-only cloud enrollment lifecycle. Local deny and issuer revoke are a recoverable saga.
 * No credential, session list or upstream body is written to either the receipt or audit. */
import {RecordId,type Surreal} from 'surrealdb';
import {CompanyError} from './core-errors.ts';
import {coordinationRecord} from './coordination.ts';
import {MCP_PRINCIPALS_RECORD,MCP_PRINCIPAL_SUB} from './mcp-principals.ts';
import {sha256Hex} from './sha256.ts';

type Owner={kind:string;sub:string;tenant:string;ownerSubjects?:readonly string[]};
type Args=Record<string,unknown>;
type Result={sub:string;enabled:boolean;changed:boolean;upstreamRevoked:boolean};
type Receipt={kind:string;digest:string;stage:'pending'|'complete';identityKey:string;result:Result};
const denied=():never=>{throw new CompanyError('forbidden','仅能管理本租户已登记的非老板云 Agent');};
const conflict=():never=>{throw new CompanyError('conflict','主体启停状态已变化；请使用原请求键确认在途操作');};
const unavailable=():never=>{throw new CompanyError('temporarily_unavailable','无法确认启停结果，请用相同参数与请求键重试');};
const modeRef=(sub:string)=>new RecordId('company_meta','agent:enabled:'+sha256Hex(sub));
export const agentModeRecord=modeRef;
export async function loginEnableEpoch(db:Surreal,tenant:string,sub:string):Promise<number>{
  const r=await db.select<{kind:string;tenantId:string;sub:string;enabled:boolean;phase:string;revision:number}>(modeRef(sub));
  if(r==null)return 0;
  if(r.kind!=='agent_enabled'||r.tenantId!==tenant||r.sub!==sub||r.enabled!==true||r.phase!=='complete'||!Number.isSafeInteger(r.revision))return denied();
  return r.revision;
}
// A delayed operation may only execute/deliver in the lifecycle that admitted it.
// Legacy rows have generation zero. A missing generation is never grandfathered after an owner transition.
export async function boundEpochAllowed(db:Surreal,sub:string,revision:number|undefined):Promise<boolean>{
  try {
    const m=await db.select<{kind:string;sub:string;enabled:boolean;phase:string;revision:number}>(modeRef(sub));
    const expected=revision===undefined?0:revision;
    if(!Number.isSafeInteger(expected)||expected<0)return false;
    return m==null?expected===0:m.kind==='agent_enabled'&&m.sub===sub&&m.enabled===true&&m.phase==='complete'&&m.revision===expected;
  }catch{return false;}
}
export async function ownerSetAgentEnabled(db:Surreal,input:Args,owner:Owner,
  revoke:(sub:string,identityKey:string,permit:()=>Promise<void>)=>Promise<void>):Promise<Result>{
  if(owner?.kind!=='owner'||!owner.sub||!owner.tenant)return denied();
  const {sub,enabled,requestKey}=input;
  if(Object.keys(input).some(k=>!['sub','enabled','requestKey'].includes(k))||typeof sub!=='string'||!MCP_PRINCIPAL_SUB.test(sub)||
    typeof enabled!=='boolean'||typeof requestKey!=='string'||!/^[A-Za-z0-9][\w.:-]{0,127}$/.test(requestKey))throw new CompanyError('invalid','需要 sub、enabled 和 requestKey');
  if(sub===owner.sub||owner.ownerSubjects?.includes(sub))return denied();
  const digest=sha256Hex(JSON.stringify([sub,enabled])),tenant=owner.tenant,subject=owner.sub;
  const receipt=new RecordId('company_meta','agent:enabled:req:'+sha256Hex(JSON.stringify([tenant,subject,requestKey])));
  const eventKey=()=>new Date().toISOString()+':'+crypto.randomUUID();
  const vars={reg:MCP_PRINCIPALS_RECORD,grant:coordinationRecord('grant',sub),mode:modeRef(sub),receipt,digest,sub,enabled,tenant,actor:subject,
    fence:new RecordId('company_meta','mcp_agent_revoke:sub:'+sub)};
  const load=async()=>{const r=await db.select<Receipt>(receipt);
    if(r&&(r.kind!=='agent_enabled_receipt'||r.digest!==digest))return conflict();return r;};
  const audit=`CREATE ONLY $event CONTENT {kind:'agent_permission',eventKey:$event_key,action:'set_enabled',outcome:$outcome,actorKind:'owner',
    actorSub:$actor,targetSub:$sub,identityKey:$p.cloudAgent.identityKey,tenantId:$tenant,at:<string>time::now(),before:{enabled:$p.enabled},after:{enabled:$local}};`;
  const read=`LET $all=(SELECT VALUE principals FROM ONLY $reg) ?? [];
    LET $match=$all.filter(|$entry| $entry.sub=$sub); LET $p=$match[0];
    LET $g=SELECT * FROM ONLY $grant; LET $m=SELECT * FROM ONLY $mode;
    IF array::len($match)!=1 OR $p.cloudAgent.tenantId!=$tenant OR !type::is_string($p.cloudAgent.identityKey)
      OR ($p.cloudAgent.identity!=NONE AND $p.cloudAgent.identity NOT IN ['executor','coordinator'])
      OR $p.cloudAgent.scope NOT IN ['company.self_upgrade','product.iterate','product.ops'] OR $g.subject!=$sub OR 'owner' IN ($g.roles ?? [])
      OR !type::is_bool($p.enabled) OR $g.enabled!=$p.enabled { THROW 'toggle denied' };`;
  const local=`UPDATE ONLY $reg SET principals=$all.map(|$entry| IF $entry.sub=$sub {object::extend($entry,{enabled:$local,lifecycleManaged:!$local,updated_at:<string>time::now()})} ELSE {$entry});
    UPDATE ONLY $grant SET enabled=$local,lifecycleManaged=(!$local),dualFence=(dualFence ?? 0)+1;`;
  const attempt=crypto.randomUUID();
  async function tx(sql:string){
    const ek=eventKey();
    try{await db.query(sql,{...vars,attempt,event_key:ek,event:new RecordId('audit','agent_permission:'+ek)});}
    catch(e){const m=e instanceof Error?e.message:'';
      if(m.includes('toggle denied'))return denied();
      if(m.includes('toggle conflict')||/already exists|transaction.*conflict|read or write conflict/i.test(m))return conflict();
      return unavailable();}
  }
  let r=await load();
  if(!r){
    try {await tx(`BEGIN; ${read}
      IF $m.phase='pending' {THROW 'toggle conflict'};
      IF $m!=NONE AND ($m.kind!='agent_enabled' OR $m.tenantId!=$tenant OR $m.sub!=$sub OR $m.identityKey!=$p.cloudAgent.identityKey OR $m.enabled!=$p.enabled) {THROW 'toggle conflict'};
      IF $p.enabled=false AND ($m.enabled!=false OR $m.phase!='complete' OR $m.upstreamRevoked!=true OR $p.lifecycleManaged!=true OR $g.lifecycleManaged!=true) {THROW 'toggle denied'};
      LET $noop=($enabled=$p.enabled AND ($enabled=true OR $m.upstreamRevoked=true));
      LET $local=IF $noop {$p.enabled} ELSE {false};
      LET $outcome=IF $noop {'unchanged'} ELSE {'pending'};
      IF !$noop {
        ${local}
        UPSERT ONLY $mode SET kind='agent_enabled',tenantId=$tenant,sub=$sub,identityKey=$p.cloudAgent.identityKey,
          revision=($m.revision ?? 0)+1,enabled=false,phase='pending',activeRequest=$receipt,upstreamRevoked=false;
      };
      CREATE ONLY $receipt CONTENT {kind:'agent_enabled_receipt',digest:$digest,identityKey:$p.cloudAgent.identityKey,
        stage:IF $noop {'complete'} ELSE {'pending'},result:{sub:$sub,enabled:$enabled,changed:!$noop,upstreamRevoked:($m.upstreamRevoked=true)}};
      ${audit} COMMIT;`);}
    catch(e){if(e instanceof CompanyError&&e.code==='conflict'){r=await load();if(!r)throw e;}else throw e;}
    r=await load();
  }
  if(!r)return unavailable();
  if(r.stage==='complete')return r.result;
  if(r.stage!=='pending'||!r.identityKey)return unavailable();
  // A new enable also repeats issuer revoke while local access stays denied, covering late login attempts.
  // Serialize external calls by making them safe to repeat; never call the issuer again for a completed receipt.
  // A concurrent retry must not revoke sessions created *after* a later enable.
  // Fence one bounded issuer call; on an uncertain outcome stay locally disabled.
  try {await tx(`BEGIN;
    LET $m=SELECT * FROM ONLY $mode;
    IF $m.phase!='pending' OR $m.activeRequest!=$receipt OR ($m.attemptUntil!=NONE AND $m.attemptUntil>time::now()) {THROW 'toggle conflict'};
    UPDATE ONLY $mode SET attempt=$attempt,attemptUntil=time::now()+2m;
    COMMIT;`);}catch(e){const after=await load();if(after?.stage==='complete')return after.result;throw e;}
  try{await revoke(sub,r.identityKey,async()=>{await tx(`BEGIN;
    LET $m=SELECT * FROM ONLY $mode;
    IF $m.phase!='pending' OR $m.activeRequest!=$receipt OR $m.attempt!=$attempt {THROW 'toggle conflict'};
    UPDATE ONLY $mode SET attemptUntil=time::now()+2m;
    COMMIT;`);});}catch(e){
    await db.query('UPDATE ONLY $mode SET attemptUntil=NONE WHERE phase="pending" AND attempt=$attempt AND activeRequest=$receipt;', {...vars,attempt});
    throw e;
  }
  try{await tx(`BEGIN; ${read}
    LET $receipt_row=SELECT * FROM ONLY $receipt;
    IF $receipt_row.stage!='pending' OR $receipt_row.digest!=$digest OR $m.phase!='pending' OR $m.activeRequest!=$receipt OR $m.attempt!=$attempt
      OR $m.identityKey!=$p.cloudAgent.identityKey OR $p.enabled!=false OR $p.lifecycleManaged!=true OR $g.lifecycleManaged!=true {THROW 'toggle conflict'};
    IF $enabled AND (SELECT * FROM ONLY $fence)!=NONE AND (SELECT VALUE state FROM ONLY $fence)!='confirmed' {THROW 'toggle conflict'};
    LET $local=$enabled; LET $outcome='applied';
    ${local}
    UPDATE ONLY $mode SET enabled=$enabled,phase='complete',upstreamRevoked=true,activeRequest=NONE,attempt=NONE,attemptUntil=NONE;
    UPDATE ONLY $receipt SET stage='complete',result.upstreamRevoked=true;
    ${audit} COMMIT;`);}catch(e){const after=await load();if(after?.stage==='complete')return after.result;throw e;}
  const after=await load();if(after?.stage!=='complete')return unavailable();return after.result;
}
