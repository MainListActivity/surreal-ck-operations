/** Outgoing company instructions ONLY. Never consult client transcripts, runs, prompts,
 * credentials, task reports or private conversations. All primary keys are bound values. */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { dualDisplayText } from './dual-display-text.ts';
import { MCP_PRINCIPALS_RECORD } from './mcp-principals.ts';
import { sha256Hex } from './sha256.ts';

export const historyActions = ['dispatch','supplement','rework','next','accept','nudge'] as const;
const range = new RecordIdRange('audit',new BoundIncluded('dual:'),new BoundExcluded('dual;'));
const sid = /^(?:cloud:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|paseo:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const key = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}:\d{10}(?::n:[0-9a-f-]{36})?$/;
const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const projectKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const invalid = ():never => { throw new CompanyError('invalid','会话历史查询参数无效'); };
const denied = ():never => { throw new CompanyError('forbidden','不在当前授权范围'); };
const absent = ():never => { throw new CompanyError('not_found','没有可见的指令事件'); };
type Input = Record<string,unknown>;
type Scope = {tenantId:string; scope?:string; projects?:readonly string[]};
type Recipient = {sessionId:string; projects?:readonly string[]};
type Row = {eventKey:string;at:string;taskId:string;project:string;action:string;state?:string;coordinatorId?:string;coordinatorSub:string;message:string;
  meta?:{title?:string;modules?:unknown[];taskType?:string}};
/** Defense in depth over the journal's write-time checks. Apply BEFORE previews, counts and
 * recommendation refs. For ambiguous credentials/encoded assignments fail closed, not partial. */
export function historyText(value:string):string {
  const inspect=(s:string)=>{
    let n=s.normalize('NFKC');
    for(let i=0;i<3;i++){
      const decoded=n.replace(/%([\da-f]{2})/gi,(_,h:string)=>String.fromCharCode(parseInt(h,16))).replace(/&(?:amp|#38|#x26);/gi,'&');
      if(decoded===n)break;
      n=decoded;
    }
    return n;
  };
  const credential=/\b(?:proxy[-_]authorization|authorization|set[-_]cookie|cookies?|session[-_]cookie|user[-_]session|(?:[a-z0-9]+[_-])*(?:api[_-]?key|(?:access|secret)[_-]?key(?:[_-]?id)?|client[_-]?secret|private[_-]?key|session[_-]?(?:key|token)|signing[_-]?key|auth[_-]?key|encryption[_-]?key|token|password|passwd|secret|credential|code[_-]?verifier|login[_-]?url))\b["']?\s*[:=]|(?:密钥|私钥|口令|密码|令牌|会话凭据|授权码|登录票据)[\s"']*[:=]|\b(?:Bearer|Basic)\s+[\w.+/=-]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY|\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|(?:github_pat_|gh[pousr]_|sk-(?:ant-)?|xox[abpsr]-|glpat-|npm_)[\w-]{8,})|\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@|[?&](?:code|ticket|x-amz-[\w-]+)=|\/api\/(?:agent-login|mcp\/g\/)/i;
  const sensitive=(s:string)=>credential.test(s)||dualDisplayText(s)!==s;
  const normalized=inspect(value),mask='[redacted]';
  // Structured/multiline keys, encoded data with embedded newlines and a credential split
  // across lines do not have a safe field boundary. Mask those entire records.
  if(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/i.test(normalized))return mask;
  const lines=value.split(/\r\n|[\r\n\u2028\u2029]/);
  let folded=false,masked=false;
  const safe:string[]=[];
  for(const line of lines){
    const text=inspect(line);
    if(sensitive(text)){
      if(/[\r\n]/.test(text)||/[:=]\s*["'[{]?\s*$/.test(text))return mask;
      if(!folded)safe.push(mask);
      folded=masked=true;continue;
    }
    // An indented continuation of Cookie/Authorization can carry the remainder.
    if(folded&&/^\s/.test(line))continue;
    folded=false;safe.push(line);
  }
  if(!masked&&sensitive(normalized))return mask;
  return safe.join('\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'');
}
function summary(row:Row){
  const text=historyText(row.message),chars=Array.from(text);
  return {eventKey:row.eventKey,at:row.at,taskId:row.taskId,project:historyText(row.project),
    coordinatorId:historyText(row.coordinatorId??'default'),coordinatorSub:historyText(row.coordinatorSub),action:row.action,
    ...(typeof row.state==='string'?{state:historyText(row.state)}:{}),...(typeof row.meta?.title==='string'?{taskTitle:historyText(row.meta.title)}:{}),
    ...(Array.isArray(row.meta?.modules)?{modules:row.meta.modules.filter((v):v is string=>typeof v==='string').slice(0,32).map(historyText)}:{}),
    ...(typeof row.meta?.taskType==='string'?{taskType:historyText(row.meta.taskType)}:{}),
    messagePreview:chars.length>144?chars.slice(0,143).join('')+'…':text,messageLength:chars.length,hasFullMessage:true as const};
}
const sameEvent = "kind='dual_event' AND tenantId=$tenant AND project=$p AND scope=$sc AND coordinatorSub=$author AND taskId=$tid AND type::is_string(eventKey) AND record::id(id)='dual:'+eventKey AND string::starts_with(eventKey,$tid+':')";
// For pool dispatch a list of eligible slots is NOT delivery. Only an actual claim before
// the next instruction can attribute it. Reclaims in that same interval count for both actual
// recipients. Older cloud-only events with no logical ID may use the unambiguous registered sub.
const attributable = `IF executorSessionId!=NONE {executorSessionId=$logical}
  ELSE IF $legacy_sub!=NONE AND recipientSessions=NONE AND (recipientSub=$legacy_sub OR (action='accept' AND executorSub=$legacy_sub)) {true}
  ELSE IF action IN ['dispatch','supplement','rework','next'] AND (recipientSessions=NONE OR $logical IN recipientSessions) {
    LET $tid=taskId; LET $v=version; LET $p=project; LET $sc=scope; LET $author=coordinatorSub;
    LET $start='dual:'+$tid+':'; LET $end='dual:'+$tid+';';
    LET $journal=type::record('audit',$start..$end);
    LET $until=(SELECT VALUE version FROM $journal WHERE ${sameEvent} AND version>$v
      AND action IN ['dispatch','supplement','rework','next','accept'] ORDER BY version LIMIT 1)[0] ?? 9007199254740991;
    RETURN array::len((SELECT id FROM $journal WHERE ${sameEvent} AND version>$v AND version<$until AND action='claim' AND actor=executorSub
      AND (executorSessionId=$logical OR (executorSessionId=NONE AND $legacy_sub!=NONE AND actor=$legacy_sub)) LIMIT 1))>0;
  } ELSE {false}`;
// One database roundtrip, bounded page per recipient; no full body is returned to an API
// consumer except one explicitly requested event. Re-check tenant/project/scope even on exact PK.
async function readRows(db:Surreal,s:Scope,recipients:Recipient[],filter:{project?:string;eventAction?:string;eventKey?:string;at?:string;after?:string;count:number}){
  if(!recipients.length)return [];
  const result=await db.query<[unknown,Row[][]]>(`
    LET $compat=((SELECT VALUE principals FROM ONLY $reg) ?? []).filter(|$p| $p.cloudAgent.tenantId=$tenant AND $p.cloudAgent.identity='executor'
      AND ('cloud:'+$p.cloudAgent.identityKey) IN $targets.map(|$t| $t.sessionId)).map(|$p| {subject:$p.sub,slot:'cloud:'+$p.cloudAgent.identityKey});
    RETURN $targets.map(|$target| {
      LET $logical=$target.sessionId;
      LET $matches=$compat.filter(|$entry| $entry.slot=$logical);
      LET $legacy_sub=IF array::len($matches)=1 {$matches[0].subject} ELSE {NONE};
      RETURN (SELECT eventKey,at,taskId,project,action,state,coordinatorId,coordinatorSub,message,
        { LET $tid=taskId; LET $p=project; LET $sc=scope;
          RETURN (SELECT title,affinity.modules AS modules,affinity.taskType AS taskType FROM ONLY type::record('company_meta','dual:task:'+$tid)
            WHERE kind='dual_task' AND taskId=$tid AND tenantId=$tenant AND project=$p AND scope=$sc);
        } AS meta
        FROM $source
        WHERE kind='dual_event' AND tenantId=$tenant AND ($scene=NONE OR scope=$scene)
          AND ($target.projects=NONE OR project IN $target.projects) AND ($project=NONE OR project=$project)
          AND type::is_string(taskId) AND type::is_string(at) AND type::is_string(eventKey) AND record::id(id)='dual:'+eventKey AND string::starts_with(eventKey,taskId+':')
          AND type::is_string(coordinatorSub) AND actor=coordinatorSub AND type::is_string(message) AND string::len(message)>0
          AND action IN $actions AND ($filter_action=NONE OR action=$filter_action)
          AND ($when=NONE OR at<$when OR (at=$when AND eventKey<$after))
          AND (${attributable})
        ORDER BY at DESC,eventKey DESC LIMIT $count);
    });`,{reg:MCP_PRINCIPALS_RECORD,tenant:s.tenantId,scene:s.scope,targets:recipients,actions:[...historyActions],source:filter.eventKey?new RecordId('audit','dual:'+filter.eventKey):range,
      project:filter.project,filter_action:filter.eventAction,when:filter.at,after:filter.after,count:filter.count});
  if(!Array.isArray(result[1])||result[1].length!==recipients.length||result[1].some(r=>!Array.isArray(r)))throw new CompanyError('unavailable','会话指令投影暂不可用');
  for(const rows of result[1])for(const r of rows){
    // These two opaque keys and timestamp go into navigation and cursors, not the prose
    // scrubber. A malformed/credential-shaped stored key must never be reflected there.
    if(!key.test(r.eventKey)||r.eventKey.split(':',1)[0]!==r.taskId||historyText(r.taskId)!==r.taskId||
       !stamp.test(r.at)||!Number.isFinite(Date.parse(r.at)))throw new CompanyError('unavailable','历史审计的数据格式不完整');
  }
  return result[1];
}
export async function sessionHistory(db:Surreal,s:Scope,sessionId:unknown,args:Input){
  if(typeof sessionId!=='string'||!sid.test(sessionId))return invalid();
  const {project,eventAction,eventKey,cursor}=args,limit=args.limit??20;
  if(project!==undefined&&(typeof project!=='string'||!projectKey.test(project)))return invalid();
  if(project!==undefined&&s.projects&&!s.projects.includes(project as string))return denied();
  if(eventAction!==undefined&&!historyActions.some(v=>v===eventAction))return invalid();
  if(eventKey!==undefined&&(typeof eventKey!=='string'||!key.test(eventKey)||cursor!==undefined||args.limit!==undefined))return invalid();
  if(!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>100)return invalid();
  const tag=sha256Hex(JSON.stringify([s.tenantId,s.scope??null,[...(s.projects??[])].sort(),sessionId,project??null,eventAction??null])).slice(0,24);
  let at:string|undefined,after:string|undefined;
  if(cursor!==undefined){
    if(typeof cursor!=='string'||cursor.length>320)return invalid();
    const [t,a,k,extra]=cursor.split('|');
    if(t!==tag||!a||!k||extra!==undefined||!stamp.test(a)||!key.test(k))return invalid();
    at=a;after=k;
  }
  const [rows=[]]=await readRows(db,s,[{sessionId,projects:s.projects}],{project:project as string|undefined,eventAction:eventAction as string|undefined,
    eventKey:eventKey as string|undefined,at,after,count:eventKey?1:Number(limit)+1});
  if(eventKey){const row=rows[0];if(!row||row.eventKey!==eventKey)return absent();return {event:{...summary(row),message:historyText(row.message)}};}
  const events=rows.slice(0,Number(limit)).map(summary),last=events.at(-1);
  return {events,nextCursor:rows.length>Number(limit)&&last?[tag,last.at,last.eventKey].join('|'):null};
}
export async function recentSessionEvidence(db:Surreal,s:Scope,recipients:Recipient[],project?:string){
  const groups=await readRows(db,s,recipients,{project,count:3});
  return groups.map(rows=>rows.map(r=>{
    const {eventKey,at,taskId,project,action,messagePreview}=summary(r);
    return {eventKey,at,taskId,project,action,messagePreview};
  }));
}
