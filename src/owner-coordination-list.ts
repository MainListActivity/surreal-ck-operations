/** Boss-only, bounded projection of dual-identity tasks. Never query the employee task table.
 * Count in the DB and return just a page; no report body, lease ID, OAuth session or signed URL leaves
 * this endpoint. The existing owner audit command renders one requested task's report on demand. */
import { BoundExcluded, BoundIncluded, RecordId, RecordIdRange, type Surreal } from 'surrealdb';
import { CompanyError } from './core-errors.ts';
import { isLogicalSessionId } from './dual-session-access.ts';
import { dualDisplayText } from './dual-display-text.ts';
import { MCP_PRINCIPALS_RECORD } from './mcp-principals.ts';
import { sha256Hex } from './sha256.ts';

const states = ['blocked','awaiting_reply','claimed','queued','open','done'] as const;
type State = typeof states[number];
type Task = {taskId:string; title:string; state:State; version:number; project:string; scope:string; resolution?:string;
  coordinatorId?:string; clientKind?:string; coordinatorSub:string; executorSub?:string; executorSessionId?:string; updatedAtText:string; reportId?:string};
type Latest = {taskId:string; action:string; chars:number; at?:string};
type Profile = {sub:string; label?:string; identityKey?:string};
const id = /^[\w.:-]{1,128}$/;
const invalid = (name:string):never => {throw new CompanyError('invalid',name+' 无效');};
const option = (field:string,v:unknown,max=128) => {
  if(v===undefined) return undefined;
  if(typeof v!=='string'||!v.trim()||v.length>max||/[\x00-\x1f\x7f]/.test(v)) return invalid(field);
  return v.trim();
};
const taskRange = new RecordIdRange('company_meta',new BoundIncluded('dual:task:'),new BoundExcluded('dual:task;'));
const reportRange = (taskId:string) => new RecordIdRange('audit',new BoundIncluded('dual:'+taskId+':'),new BoundExcluded('dual:'+taskId+';'));
const timeText = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;

// Cursors are opaque keysets, not capabilities. Validate every component on decode; the
// filter tag prevents a stale cursor from silently skipping another filter's first page.
const encodeCursor=(value:string)=>btoa(value).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
function decodeCursor(value:string):string {
  if(!/^[A-Za-z0-9_-]+$/.test(value))return invalid('after');
  let raw:string;try{raw=atob(value.replaceAll('-','+').replaceAll('_','/'));}catch{return invalid('after');}
  if(encodeCursor(raw)!==value)return invalid('after');
  return raw;
}

export async function ownerCoordinationList(db:Surreal,input:Record<string,unknown>,trustedTenant?:string) {
  const limit=input.limit??20;
  if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>50) return invalid('limit 范围 1..50');
  const state=option('state',input.state), project=option('project',input.project), taskId=option('taskId',input.taskId),
    coordinator=option('coordinatorSub',input.coordinatorSub), executor=option('executorSub',input.executorSub),
    keyword=option('keyword',input.keyword), after=option('after',input.after,320);
  if(state && !states.includes(state as State)) return invalid('state');
  if(project && !id.test(project)) return invalid('project');
  if(taskId && !id.test(taskId)) return invalid('taskId');
  const seat=input.coordinatorId;
  if(seat!==undefined&&(typeof seat!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/.test(seat)))return invalid('coordinatorId');
  const fingerprint=sha256Hex(JSON.stringify([trustedTenant??'',seat??'',state??'',project??'',taskId??'',coordinator??'',executor??'',keyword??''])).slice(0,16);
  let at:string|undefined, cursorId:string|undefined;
  if(after) {
    const parts=decodeCursor(after).split('|');
    if(parts.length!==3||!timeText.test(parts[0]!)||!Number.isFinite(Date.parse(parts[0]!))||!id.test(parts[1]!)||parts[2]!==fingerprint)return invalid('after');
    [at,cursorId]=parts;
  }
  // One snapshot for the counts and the page. Filter expressions are server constants;
  // all input values are typed bindings. Grouping produces at most six rows.
  const where=["kind = 'dual_task' AND state IN $states"];
  if(trustedTenant!==undefined)where.push('tenantId = $owner_tenant');
  if(seat)where.push("(coordinatorId ?? 'default') = $seat_id");
  if(project)where.push('project = $project_id');
  if(coordinator)where.push('(coordinatorSub = $coordinator OR coordinatorSub IN $coord_subs)');
  if(executor)where.push('($executor IN (participants ?? []) OR target = $executor OR lease.sub = $executor OR lastExecutor = $executor OR target IN $exec_subs OR lease.sub IN $exec_subs OR lastExecutor IN $exec_subs OR array::len(array::intersect(participants ?? [], $exec_subs)) > 0)');
  if(keyword)where.push('(string::contains(string::lowercase(title), $keyword) OR string::contains(string::lowercase(taskId), $keyword))');
  const predicate=where.join(' AND ');
  const identities=(name:'coordinator'|'executor',names:'coord_subs'|'exec_subs') =>
    'LET $'+names+' = $directory.filter(|$p| $p.cloudAgent.identity = "'+name+'" AND ($owner_tenant = NONE OR $p.cloudAgent.tenantId=$owner_tenant) AND ($p.label = $'+name+' OR $p.cloudAgent.identityKey = $'+name+')).map(|$p| $p.sub);';
  const pageWhere=predicate+(state?' AND state = $state':'')+(after?' AND (updatedAt < <datetime>$cursor_at OR (updatedAt = <datetime>$cursor_at AND taskId > $cursor_id))':'');
  const results=await db.query<unknown[]>(`
    BEGIN;
    ${coordinator||executor?'LET $directory = (SELECT VALUE principals FROM ONLY $directory_record) ?? [];':''}
    ${coordinator?identities('coordinator','coord_subs'):''}
    ${executor?identities('executor','exec_subs'):''}
    RETURN {
      counts:(SELECT state,count() AS n FROM $tasks WHERE ${predicate} GROUP BY state),
      tasks:(SELECT taskId,title,state,resolution,version,project,scope,coordinatorSub,coordinatorId,clientKind,(lease.sub ?? target ?? lastExecutor) AS executorSub,executorSessionId,reportId,
        updatedAt,<string>updatedAt AS updatedAtText FROM $tasks WHERE ${pageWhere} ORDER BY updatedAt DESC,taskId ASC LIMIT $page_limit)
    };
    COMMIT;`,{tasks:taskId?new RecordId('company_meta','dual:task:'+taskId):taskRange,states:[...states],project_id:project,
      directory_record:MCP_PRINCIPALS_RECORD,owner_tenant:trustedTenant,seat_id:seat,coordinator,executor,keyword:keyword?.toLowerCase(),state,cursor_at:at,cursor_id:cursorId,page_limit:limit+1});
  const snapshot=results.find(r=>!!r && typeof r==='object' && 'counts' in r && 'tasks' in r) as {counts:{state:State;n:number}[];tasks:Task[]}|undefined;
  if(!snapshot || !Array.isArray(snapshot.tasks)||!Array.isArray(snapshot.counts))throw new CompanyError('unavailable','无法读取协调任务概览');
  const counts={all:0,blocked:0,awaiting_reply:0,claimed:0,queued:0,open:0,done:0};
  for(const group of snapshot.counts) if(states.includes(group.state)) {counts[group.state]=Number(group.n);counts.all+=Number(group.n);}
  const page=snapshot.tasks.slice(0,limit);
  if(!page.length)return {tasks:[],counts};
  const subjects=[...new Set(page.flatMap(r=>r.executorSub?[r.coordinatorSub,r.executorSub]:[r.coordinatorSub]))];
  // At most one newest event record per row, two projected names per row, one project name
  // per row. A per-task key range (LIMIT 1) finds old reports even AFTER rework cleared reportId.
  const noCurrent=page.filter(r=>!r.reportId);
  const lookups=await db.query<unknown[]>(`
    SELECT taskId,action,string::len(message ?? '') AS chars,at FROM $latest WHERE kind='dual_event';
    RETURN ((SELECT VALUE principals FROM ONLY $directory_record) ?? []).filter(|$p| $p.sub IN $subjects AND ($owner_tenant=NONE OR $p.cloudAgent.tenantId=$owner_tenant))
      .map(|$p| {sub:$p.sub,label:$p.label,identityKey:$p.cloudAgent.identityKey});
    SELECT id,name FROM $projects;
    ${noCurrent.map((_,i)=>`SELECT VALUE taskId FROM $history${i} WHERE kind='dual_event' AND action='report' LIMIT 1;`).join('\n')}
  `,{latest:page.map(r=>new RecordId('audit','dual:'+r.taskId+':'+String(r.version).padStart(10,'0'))),directory_record:MCP_PRINCIPALS_RECORD,subjects,owner_tenant:trustedTenant,
      projects:[...new Set(page.map(r=>r.project))].map(p=>new RecordId('project',p)),...Object.fromEntries(noCurrent.map((r,i)=>['history'+i,reportRange(r.taskId)]))});
  const latest=new Map((lookups[0] as Latest[]).map(e=>[e.taskId,e]));
  const people=new Map((lookups[1] as Profile[]).map(p=>[p.sub,p]));
  const projects=new Map((lookups[2] as {id:RecordId;name?:string}[]).map(p=>[String(p.id.id),p.name]));
  const older=new Set(lookups.slice(3).flatMap(result=>result as string[]));
  const label=(value:string|undefined)=>typeof value==='string'&&value.trim()?dualDisplayText(value):undefined;
  const tasks=page.map(r=>{
    const c=people.get(r.coordinatorSub),e=r.executorSub?people.get(r.executorSub):undefined,last=latest.get(r.taskId);
    return {taskId:r.taskId,title:dualDisplayText(r.title),state:r.state,...(r.resolution==='cancelled'?{resolution:r.resolution}:{}),version:r.version,project:r.project,projectLabel:label(projects.get(r.project)),
      scope:r.scope,coordinatorId:r.coordinatorId??'default',...(r.clientKind?{clientKind:r.clientKind}:{}),coordinatorSub:r.coordinatorSub,coordinatorLabel:label(c?.label),coordinatorIdentityKey:label(c?.identityKey),
      executorSub:r.executorSub,...(isLogicalSessionId(r.executorSessionId)?{executorSessionId:r.executorSessionId}:{}),executorLabel:label(e?.label),executorIdentityKey:label(e?.identityKey),updatedAt:r.updatedAtText,
      latestAction:last?{action:last.action,...(last.at?{at:last.at}:{}),
        ...(last.chars?{message:(last.action==='report'?'已交测试报告':'已记录正文')+' · '+last.chars+' 字，点击查看详情'}:{})}:null,
      hasReport:!!r.reportId||older.has(r.taskId)};
  });
  const last=page[page.length-1]!;
  return {tasks,counts,...(snapshot.tasks.length>limit?{nextCursor:encodeCursor([last.updatedAtText,last.taskId,fingerprint].join('|'))}:{})};
}
