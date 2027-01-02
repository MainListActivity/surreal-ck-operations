import {legacyOwnerTask} from './fixtures/legacy-owner-task.ts';
/** Independent QA for protocol roundtrips through actual HTTP + company fork.
 * All principals, grants, signing materials, tasks and endpoints are synthetic. */
import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {createHmac,randomBytes} from 'node:crypto';
import {createMcpEventsHost,type EventTransportPorts} from '../src/mcp-events-host.ts';
import {RecordId,Surreal} from 'surrealdb';
import {CompanyDatabase} from '../../src/database.ts';
import {installNodeHost} from '../../src/host-node.ts';
import {coordinationRecord} from '../../src/coordination.ts';
import {MCP_PRINCIPALS_RECORD} from '../../src/mcp-principals.ts';
import {ownerDailyReporterConfig} from '../../src/daily-reporter.ts';
import {dailyReportWindow,dailyDbNow,DAILY_DUE_EVENT,dailyJournalRef} from '../../src/daily-report-clock.ts';
import {tickTenantDailyReport,requestTenantDailyReport,listTenantDailyRequests} from '../../src/daily-report-schedule.ts';
import {ownerOpen} from '../../src/dual-queue.ts';
import {manageAgentPermissions} from '../../src/mcp-agent-permissions.ts';
import {mcpAgentOwnerCommand} from '../../src/mcp-agent-access.ts';
import {createMcpJobRunners} from '../src/mcp-job-runners.ts';
import {MCP_EXECUTOR_WAKE_JOB} from '../../src/mcp-bound-jobs.ts';
import {keyFixture,signToken,testConfig,type KeyFixture} from './_support.ts';
import {handleCompanyMcp,type McpDeps} from '../src/mcp.ts';

const enabled=process.env.RUN_COORDINATION_FORK_TESTS==='1',run=test.skipIf(!enabled);
const project='alpha',foreign='beta',tenant='event-qa-tenant',ns='qa_events_fork',scope='product.iterate';
const password='synthetic-only-events-fork';
const standard='2026-07-28',legacy='2025-11-25',extension='io.modelcontextprotocol/events',name='dual.task.available';
const subjects=[
 {sub:'coordinator-qa',identity:'coordinator',projects:[project,foreign]},
 {sub:'executor-one',identity:'executor',projects:[project],lanes:['red']},
 {sub:'executor-two',identity:'executor',projects:[project],lanes:['red']},
 {sub:'executor-wrong-project',identity:'executor',projects:[foreign],lanes:['red']},
 {sub:'executor-wrong-lane',identity:'executor',projects:[project],lanes:['blue']},
 {sub:'executor-static-webhook',identity:'executor',projects:[project],lanes:['red']},
 {sub:'executor-ttl',identity:'executor',projects:[project],lanes:['red']},
 {sub:'executor-rotation',identity:'executor',projects:[project],lanes:['red']},
 {sub:'executor-daily-fixture',identity:'executor',projects:['sck_company']},
 {sub:'executor-daily-peer',identity:'executor',projects:['sck_company']},
];
const c=subjects[0].sub, e1=subjects[1].sub, e2=subjects[2].sub, x=subjects[3].sub, y=subjects[4].sub;
let db:Surreal,company:CompanyDatabase,proc:ReturnType<typeof Bun.spawn>,dir:string,url:string,key:KeyFixture,origin:string;
let gateway:ReturnType<typeof Bun.serve>;
const cfg=testConfig({IDP_TENANT_ID:tenant,GATEWAY_CLIENT_ID:'synthetic-gateway',GATEWAY_CLIENT_SECRET:'synthetic-gateway-only'});
const sessions=new Map<string,string>(),tokens=new Map<string,string>(),deniedSessions=new Set<string>();
const nowKey=()=>crypto.randomUUID();
let deps:McpDeps;
const signingKey=randomBytes(32),fixtureSecret='whsec_'+signingKey.toString('base64');
const received:{id:string;subscription:string;endpoint:string;body:any;sigOK:boolean}[]=[];
let fallbackCalls=0, staticSends=0, resolved=0,posts=0;
const syntheticURL=(path:string)=>'https://'+path+'.callback.example.com/'+path+'?w=synthetic-callback-private-981';
const host=createMcpEventsHost(randomBytes(32).toString('hex'),{
 resolve:async(hostname:string)=>{resolved++;return hostname==='private.fixture.invalid'?[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]:[{address:'8.8.4.4',family:4}];},
 post:async(u,p,h,raw)=>{posts++;
  if(p.address!=='8.8.4.4')throw Error('wrong pin fixture');
  const body=JSON.parse(raw),id=h['webhook-id']!,ts=h['webhook-timestamp']!,sid=h['X-MCP-Subscription-Id']!;
  const computed='v1,'+createHmac('sha256',signingKey).update(id+'.'+ts+'.'+raw).digest('base64');
  const sigOK=typeof sid==='string'&&computed===h['webhook-signature']&&Math.abs(Number(ts)-Date.now()/1000)<30;
  received.push({id,subscription:sid,endpoint:u.pathname,body,sigOK});if(u.pathname==='/redirect')return {status:302,body:''};
  if(body.type==='verification')return {status:u.pathname==='/no-echo'?204:201,body:u.pathname==='/no-echo'?'':u.pathname==='/wrong'?JSON.stringify({challenge:'different'}):JSON.stringify({challenge:body.challenge})};
  return {status:204,body:''};
 }
} satisfies EventTransportPorts);
const fallbackWakeTrap={run:async()=>{fallbackCalls++;return {status:'sent' as const,at:new Date().toISOString()}}};

async function connect(){
 const db=new Surreal();await db.connect(url);await db.signin({username:'root',password});
 await db.use({namespace:ns,database:'main'});return db;
}
beforeAll(async()=>{
 if(!enabled)return;
 installNodeHost();dir=mkdtempSync(join(tmpdir(),'sck-independent-events-qa-'));
 const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});
 const port=probe.port!;probe.stop(true);
 proc=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
 let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break}}catch{}await Bun.sleep(40);}
 if(!ready)throw new Error('company fixture fork unavailable');
 url='ws://127.0.0.1:'+port+'/rpc';
 company=new CompanyDatabase({url,rootUser:'root',rootPassword:password,namespace:ns,database:'main'});
 await company.connect();db=company.db;await db.use({namespace:ns,database:'main'});await company.bootstrap();
 for(const p of [project,foreign])await db.query("UPSERT ONLY $p CONTENT {name:$name,repo_path:'fixture/repo',default_branch:'main',release:'fixture',rollback:'fixture',red_lines:[],runbooks:[]};",{p:new RecordId('project',p),name:p});
 await db.query('UPSERT ONLY $row SET principals=$principals;',{row:MCP_PRINCIPALS_RECORD,principals:subjects.map(a=>({
  sub:a.sub,label:a.sub,providers:[a.identity==='coordinator'?'company-coordinator':'cloud-agent'],enabled:true,
  cloudAgent:{identityKey:a.sub,tenantId:tenant,scope,identity:a.identity,...(a.lanes?{lanes:a.lanes}:{}),
   ...(a.sub===e1?{wakeChannel:{kind:'runner_web_bridge',runnerId:'native:fixture-no-real-runner',adapter:'ego_browser',spaceName:'synthetic',tabTitleIncludes:'synthetic',urlPrefix:'https://fixture.invalid/'}}:{})}
 }))});
 for(const a of subjects)await db.query('CREATE ONLY $row CONTENT $grant;',{row:coordinationRecord('grant',a.sub),
  grant:{subject:a.sub,enabled:true,projects:a.projects,tasks:[],roles:['engineering','qa'],codeProjects:a.projects}});
 key=await keyFixture();
 const introspect=async(input:RequestInfo|URL,init?:RequestInit)=>{
  const request=new Request(input,init),raw=await request.formData(),sid=sessions.get(String(raw.get('token')));
  return Response.json(sid&&!deniedSessions.has(sid)?{active:true,session_id:sid}:{active:false});
 };
 deps={cfg,keys:key.keys,sessions:{gateway:connect,owner:connect,automation:connect,viewer:connect},fetch:introspect as unknown as typeof fetch,executorWake:fallbackWakeTrap,
   eventsHost:{...host,staticWebhook:async()=>{staticSends++;return {status:'sent' as const,at:new Date().toISOString()};}}} as McpDeps;
 gateway=Bun.serve({hostname:'127.0.0.1',port:0,fetch:(request)=>handleCompanyMcp(request,deps)});
 origin='http://127.0.0.1:'+gateway.port;
 for(const subject of subjects) {
   const jwt=await signToken(key,{sub:subject.sub,ac:'agent',scope,identity:'untrusted',sessionId:'untrusted-session'},{audience:origin+'/api/mcp'});
   tokens.set(subject.sub,jwt);sessions.set(jwt,subject.sub+'-session');
 }
 await successCall(c,'coordination_seat',{action:'open',coordinatorId:'events_qa_seat',scope,projects:[project,foreign],requestKey:nowKey()});
},90000);
afterAll(async()=>{if(!enabled)return;gateway?.stop(true);await company?.close().catch(()=>{});proc?.kill();await proc?.exited;if(dir)rmSync(dir,{recursive:true,force:true});});

type Profile='legacy'|'formal'|'chatgpt-modern';
async function rpc(sub:string,method:string,params:Record<string,unknown>={},profile:Profile='formal',extra:Record<string,string|null>={}){
 const auth=tokens.get(sub);if(!auth)throw Error('No synthetic identity');
 const headers=new Headers({authorization:'Bearer '+auth,accept:'application/json,text/event-stream','content-type':'application/json'});
 const data={...params};
 if(profile!=='legacy'){
  headers.set('MCP-Protocol-Version',standard);headers.set('Mcp-Method',method);
  if(typeof params.name==='string')headers.set('Mcp-Name',params.name);
  data._meta={'io.modelcontextprotocol/protocolVersion':standard,'io.modelcontextprotocol/clientInfo':{name:'independent-fixture',version:'1.0'},
   'io.modelcontextprotocol/clientCapabilities':profile==='formal'?{extensions:{[extension]:{}}}:{events:{}},...params._meta as Record<string,unknown>};
 }else if(method!=='initialize')headers.set('MCP-Protocol-Version',legacy);
 for(const [k,v] of Object.entries(extra)){if(v===null)headers.delete(k);else headers.set(k,v);}
 const r=await fetch(origin+'/api/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:data})});
 const raw=await r.text(),body=raw?JSON.parse(raw):{};
 return {status:r.status,body};
}
function result(r:any){expect(r.status).toBe(200);expect(r.body.error).toBeUndefined();return r.body.result;}
function expectDenied(r:any){expect(r.status>=400||r.body.error!==undefined||r.body.result?.isError===true).toBe(true);}
async function successCall(sub:string,tool:string,args:Record<string,unknown>,profile:Profile='legacy'){
 const r=result(await rpc(sub,'tools/call',{name:tool,arguments:args},profile));
 expect(r.isError).not.toBe(true);return r.structuredContent;
}
let tasks:string[]=[];
async function createTask(sub=e1,p=project,lane='red'){
 const t=await ownerOpen(db,{project:p,coordinatorSub:c,coordinatorId:'events_qa_seat',title:'合成 QA 工单',message:'合成老板指令，不能出现在事件',requestKey:nowKey()},'fixture-owner') as any;
 await legacyOwnerTask(db,t.taskId);
 tasks.push(t.taskId);
 const a={taskId:t.taskId,coordinatorId:'events_qa_seat',expectedVersion:t.version,action:'dispatch',executorSub:sub,lane,message:'UNSAFE-FIXTURE-BODY-7782',requestKey:nowKey()};
 const q=await successCall(c,'coordination_dispatch',a);expect(q.state).toBe('queued');
 return {t,q,a};
}
const poll=(sub:string,cursor?:string|null,filter:Record<string,unknown>={project,lane:'red'},rest:Record<string,unknown>={})=>rpc(sub,'events/poll',{name,arguments:filter,cursor,...rest});
const snap=(taskId:string)=>db.select(new RecordId('company_meta','dual:task:'+taskId));
function minimal(e:any){
 expect(e.name).toBe(name);expect(typeof e.eventId).toBe('string');expect(Number.isFinite(Date.parse(e.timestamp))).toBe(true);
 expect(typeof e.data.taskId).toBe('string');
 expect(Object.keys(e.data).every(k=>['taskId','version','project','eventKind','lane','at'].includes(k))).toBe(true);
 expect(JSON.stringify(e)).not.toContain('UNSAFE-FIXTURE-BODY-7782');
 expect(e.cursor).toBeUndefined();
}

run('wire-level real HTTP: mutually compatible discovery, tool regressions and audience/role checks',async()=>{
 const old=result(await rpc(e1,'initialize',{protocolVersion:legacy,capabilities:{},clientInfo:{name:'legacy-client',version:'1.0'}},'legacy'));
 expect(old.protocolVersion).toBe(legacy);expect(old.capabilities.events).toEqual({});
 const modern=result(await rpc(e1,'server/discover'));expect(modern.resultType).toBe('complete');
 expect(modern.supportedVersions).toContain(standard);expect(modern.capabilities.extensions[extension]).toBeDefined();
 const chap=result(await rpc(e1,'server/discover',{},'chatgpt-modern'));expect(chap.capabilities.events).toEqual({});
 const oldTools=result(await rpc(e1,'tools/list',{},'legacy')).tools.map((t:any)=>t.name).sort();
 const newTools=result(await rpc(e1,'tools/list')).tools.map((t:any)=>t.name).sort();
 expect(newTools).toEqual(oldTools);expect(oldTools).toContain('work_next');expect(oldTools).not.toContain('coordination_dispatch');
 expect((await successCall(e1,'work_next',{claim:false,project},'formal')).status).toBe('idle');
 const defs=result(await rpc(e1,'events/list'));
 const d=defs.events.find((v:any)=>v.name===name);expect(d).toBeDefined();expect(d.delivery.sort()).toEqual(['poll','webhook']);
 expect(Object.keys(d.payloadSchema.properties).sort()).toEqual(['at','eventKind','lane','project','taskId','version']);
 expect(Object.keys(d.inputSchema.properties).sort()).toEqual(['lane','project']);
 const openai=result(await rpc(e1,'events/list',{},'legacy'));
 expect(openai.events.find((v:any)=>v.name===name).delivery).toContain('webhook');
 const nonExec=await rpc(c,'server/discover');expect(nonExec.body.result?.capabilities?.events).toBeUndefined();
 expect(nonExec.body.result?.capabilities?.extensions?.[extension]).toBeUndefined();
 const cList=await rpc(c,'events/list');expect(cList.body.error!==undefined||cList.body.result?.events?.length===0).toBe(true);
 const badName=await rpc(e1,'events/poll',{name,arguments:{project},cursor:null},'formal',{'Mcp-Name':'unrelated'});
 expect(badName.status).toBe(400);expect(badName.body.error.code).toBe(-32020);
 const wrongMethod=await rpc(e1,'events/list',{},'formal',{'Mcp-Method':'tools/list'});
 expect(wrongMethod.status).toBe(400);expect(wrongMethod.body.error.code).toBe(-32020);
},90000);

run('poll: true fork atomic dispatch, privacy, monotonic cursor, target and lane fences, no lease or side effects',async()=>{
 const r0=result(await poll(e1,null));expect(r0.events).toEqual([]);expect(typeof r0.cursor).toBe('string');
 const other0=result(await poll(e2,null));expect(other0.events).toEqual([]);
 const wrong0=result(await poll(y,null,{project,lane:'blue'}));expect(wrong0.events).toEqual([]);
 const foreign0=result(await poll(x,null,{project:foreign,lane:'red'}));expect(foreign0.events).toEqual([]);
 expectDenied(await poll(x,null,{project,lane:'red'}));expectDenied(await poll(y,null,{project,lane:'red'}));
 const a=await createTask(),b=await createTask();
 const before=await snap(a.t.taskId);
 const first=result(await poll(e1,r0.cursor,{project,lane:'red'},{maxEvents:1}));
 expect(first.events).toHaveLength(1);expect(first.hasMore).toBe(true);minimal(first.events[0]);
 expect(first.cursor).not.toBe(r0.cursor);
 const last=result(await poll(e1,first.cursor,{project,lane:'red'},{maxEvents:1}));
 expect(last.events).toHaveLength(1);minimal(last.events[0]);expect(last.events[0].eventId).not.toBe(first.events[0].eventId);
 expect(new Set([first.events[0].data.taskId,last.events[0].data.taskId])).toEqual(new Set([a.t.taskId,b.t.taskId]));
 expect(result(await poll(e1,last.cursor)).events).toEqual([]);
 expect(result(await poll(e2,other0.cursor)).events).toEqual([]);
 expect(result(await poll(y,wrong0.cursor,{project,lane:'blue'})).events).toEqual([]);
 expect(result(await poll(x,foreign0.cursor,{project:foreign,lane:'red'})).events).toEqual([]);
 expect(await snap(a.t.taskId)).toEqual(before);
 expectDenied(await rpc(e1,'tools/call',{name:'coordination_task',arguments:{taskId:a.t.taskId}}));
 const replay=result(await poll(e1,r0.cursor,{project,lane:'red'},{maxEvents:1}));expect(replay.events).toEqual(first.events);
},90000);

const eventOnly=()=>received.filter(r=>r.body.name===name);
const args=(u:string,ttlMs?:number)=>({name,arguments:{project,lane:'red'},delivery:{mode:'webhook',url:u,secret:fixtureSecret},cursor:null,...(ttlMs!==undefined?{ttlMs}:{})});
const subscribe=(sub:string,u:string,profile:Profile='formal',ttlMs?:number)=>rpc(sub,'events/subscribe',args(u,ttlMs),profile);
const unsubscribe=(sub:string,u:string,profile:Profile='formal')=>rpc(sub,'events/unsubscribe',{name,arguments:{project,lane:'red'},delivery:{url:u}},profile);
const matching=(taskId:string)=>eventOnly().filter(r=>r.body.data.taskId===taskId);
async function awaitEvents(taskId:string,count:number){
 const stop=Date.now()+10000;let rows=matching(taskId);
 while(rows.length<count&&Date.now()<stop){await Bun.sleep(40);rows=matching(taskId)}
 expect(rows).toHaveLength(count);return rows;
}
const allData=async()=>JSON.stringify(await db.query('SELECT * FROM company_meta;SELECT * FROM audit;SELECT * FROM ops_audit;SELECT * FROM ops_job;'));
run('actual HTTP subscribe on both profiles, challenge, signing, audience/key isolation, no old bridge or plaintext',async()=>{
 const beforeBad=posts;
 for(const target of ['http://callback.example.com/','https://127.0.0.1/','https://169.254.169.254/','https://[::1]/','https://private.fixture.invalid/']){
   expectDenied(await subscribe(e1,target));
 }
 expect(posts).toBe(beforeBad);
 for(const path of ['wrong','redirect','no-echo']){
   const r=await subscribe(e1,syntheticURL(path));expectDenied(r);expect(r.body.error?.code).toBe(-32027);
 }
 expectDenied(await rpc(e1,'events/subscribe',{...args(syntheticURL('foreign')),'arguments':{project:foreign,lane:'red'}}));
 const draftForbidden=await rpc(e1,'events/subscribe',{...args(syntheticURL('foreign-draft')),'arguments':{project:foreign,lane:'red'}},'legacy');
 expectDenied(draftForbidden);expect(draftForbidden.body.error.code).toBe(-32012);
 expectDenied(await rpc(y,'events/subscribe',{...args(syntheticURL('foreign')),'arguments':{project,lane:'red'}}));
 const a=result(await subscribe(e1,syntheticURL('formal-a')));
 const b=result(await subscribe(e1,syntheticURL('formal-b')));
 const openai=result(await subscribe(e1,syntheticURL('openai'),'legacy'));
 expect(new Set([a.id,b.id,openai.id]).size).toBe(3);
 const refreshed=result(await subscribe(e1,syntheticURL('formal-a')));expect(refreshed.id).toBe(a.id);
 expect(Number.isFinite(Date.parse(a.refreshBefore))).toBe(true);
 const old=fallbackCalls,staticBefore=staticSends;
 const t=await createTask(),rows=await awaitEvents(t.t.taskId,3);
 expect(fallbackCalls).toBe(old);expect(staticSends).toBe(staticBefore);
 expect(rows.every(r=>r.sigOK)).toBe(true);
 expect(rows.every(r=>Object.keys(r.body.data).every(k=>['taskId','version','project','eventKind','lane','at'].includes(k)))).toBe(true);
 expect(rows.every(r=>!JSON.stringify(r.body).includes('UNSAFE-FIXTURE-BODY-7782'))).toBe(true);
 const formal=rows.filter(r=>r.endpoint.startsWith('/formal'));
 expect(formal).toHaveLength(2);
 expect(formal[0].body.eventId).toBe(formal[1].body.eventId);
 expect(formal[0].id).not.toBe(formal[1].id);expect(formal.every(r=>r.id!==r.body.eventId)).toBe(true);
 const chap=rows.find(r=>r.endpoint==='/openai')!;
 expect(chap.id).toBe(chap.body.eventId);
 const dbText=await allData();
 expect(dbText.includes(fixtureSecret)).toBe(false);
 expect(dbText.includes('synthetic-callback-private-981')).toBe(false);
 expect(dbText.includes('.callback.example.com/')).toBe(false);
 expect(received.every(r=>r.sigOK)).toBe(true);
 const [jobs]=await db.query<[any[]]>("SELECT * FROM ops_job WHERE command CONTAINS 'wake';");expect(jobs).toHaveLength(0);
 result(await unsubscribe(e1,syntheticURL('formal-a')));result(await unsubscribe(e1,syntheticURL('formal-b')));result(await unsubscribe(e1,syntheticURL('openai'),'legacy'));
 const missing=await unsubscribe(e1,syntheticURL('formal-a'));
 expect(missing.body.error?.code).toBe(-32023);expect(missing.body.error?.data?.kind).toBe('subscription');
 expect(result(await unsubscribe(e1,syntheticURL('openai'),'legacy'))).toEqual({});
 const [receipts]=await db.query<[any[]]>('SELECT wakeRoute FROM company_meta WHERE result.taskId=$tid AND eventKey!=NONE;',{tid:t.t.taskId});
 expect(receipts.some(r=>r.wakeRoute==='events')).toBe(true);
 const replayed=await successCall(c,'coordination_dispatch',t.a);
 expect(replayed.version).toBe(t.q.version);expect(replayed.wake?.status).toBe('sent');
 expect(fallbackCalls).toBe(old);expect(matching(t.t.taskId)).toHaveLength(3);
 const later=await createTask();await Bun.sleep(1200);expect(matching(later.t.taskId)).toHaveLength(0);
 // A legacy registration remains authorized for pull and Events, never the retired fallback.
 expect(fallbackCalls).toBe(old);expect(later.q.wake).toBeUndefined();
 const nudge=await successCall(c,'coordination_dispatch',{taskId:later.t.taskId,coordinatorId:'events_qa_seat',
  expectedVersion:later.q.version,action:'nudge',requestKey:nowKey()});
 expect(nudge.wake).toMatchObject({attempted:false,status:'pull_only',channelKind:'pull_only'});
 expect(fallbackCalls).toBe(old);
},90000);

run('TTL, subject fence (confirmed), grant narrowing and session revoke cannot deliver stale subscriptions',async()=>{
 const ttlActor=subjects[6].sub;
 const short=syntheticURL('short');
 result(await subscribe(ttlActor,short,'formal',100));
 await Bun.sleep(150);
 const after=await createTask(ttlActor);await Bun.sleep(150);
 expect(matching(after.t.taskId)).toHaveLength(0);
 // Temporarily withdraw the previously approved lane and dispatch an otherwise
 // matching event after a real grant change. Reinstating a lane must not revive a
 // subscription that was invalidated by the intervening permission change.
 result(await subscribe(e2,syntheticURL('narrow-before')));
 const setProjects=(values:string[])=>manageAgentPermissions(db,{action:'update',sub:e2,projects:values,codeProjects:values,requestKey:nowKey()},{kind:'owner',sub:'fixture-owner'},
   {tenantId:tenant,provision:async()=>{throw Error('unexpected provisioning');},issueLogin:async()=>{throw Error('unexpected login issuance');}});
 await setProjects([foreign]);
 expectDenied(await poll(e2,null));
 // A direct targeted dispatch should reject after rights narrow; no event or lease side effect.
 await expect(createTask(e2)).rejects.toThrow();
 const unrelated=await createTask(ttlActor);await Bun.sleep(100);expect(matching(unrelated.t.taskId)).toHaveLength(0);
 await setProjects([project]);
 const restored=await createTask(e2);await Bun.sleep(200);
 expect(matching(restored.t.taskId)).toHaveLength(0);
 const restoreLease=await successCall(e2,'work_next',{claim:true,project,lane:'red'});
 expect(restoreLease.next.taskId).toBe(restored.t.taskId);
 await successCall(e2,'task_submit',{taskId:restored.t.taskId,leaseId:restoreLease.next.leaseId,reportMarkdown:'Synthetic finished.',requestKey:nowKey()});
 result(await subscribe(ttlActor,syntheticURL('subject-revoke')));
 // Actual owner revocation command with a synthetic IdP, including confirmed sub
 // fence and then individual session fence. No real account/API.
 const adminFetch=async(input:RequestInfo|URL,init?:RequestInit)=>{
  const req=new Request(input,init),path=new URL(req.url).pathname;
  if(path.endsWith('/revoke-all')){
   deniedSessions.add(ttlActor+'-session');return Response.json({revoked:true,user_id:ttlActor,sessions_revoked:1});
  }
  const sid=ttlActor+'-fresh-session';
  if(path.endsWith('/sessions/'+sid+'/revoke')){
   deniedSessions.add(sid);return Response.json({revoked:true,session_id:sid});
  }
  if(path.endsWith('/sessions/'+sid))return Response.json({session:{session_id:sid,user_id:ttlActor,tenant_id:tenant,status:'active',created_at:new Date(Date.now()-60_000).toISOString(),expires_at:new Date(Date.now()+600_000).toISOString()}});
  return Response.json({error:'fixture-route-not-found'},{status:404});
 };
 const admin={adminBase:'https://synth-idp.invalid',tenantId:tenant,adminToken:randomBytes(16).toString('hex'),fetch:adminFetch as typeof fetch};
 expect(await mcpAgentOwnerCommand(db,'mcp.session.revoke',{sub:ttlActor},admin,'fixture-owner')).toMatchObject({revoked:true});
 const t=await createTask(ttlActor);await Bun.sleep(200);expect(matching(t.t.taskId)).toHaveLength(0);
 // Newly authenticated session after completed sub revoke must not revive old subscription.
 const fresh=await signToken(key,{sub:ttlActor,ac:'agent',scope},{audience:origin+'/api/mcp'});tokens.set(ttlActor,fresh);sessions.set(fresh,ttlActor+'-fresh-session');
 const b=await createTask(ttlActor);await Bun.sleep(200);expect(matching(b.t.taskId)).toHaveLength(0);
 result(await subscribe(ttlActor,syntheticURL('fresh-after-revoke')));
 const active=await createTask(ttlActor);await awaitEvents(active.t.taskId,1);
 expect(await mcpAgentOwnerCommand(db,'mcp.session.revoke',{sessionId:ttlActor+'-fresh-session'},admin,'fixture-owner')).toMatchObject({revoked:true});
 expect((await poll(ttlActor,null)).status).toBe(401);
 const inactive=await createTask(ttlActor);await Bun.sleep(200);expect(matching(inactive.t.taskId)).toHaveLength(0);
},90000);

run('transactional nudge has one event per effective cooldown, preserves task version and exact leases, pump never sends text',async()=>{
 const base=result(await poll(e2,null));const t=await createTask(e2);
 const held=await successCall(e2,'work_next',{claim:true,project,lane:'red'});
 expect(held.next.taskId).toBe(t.t.taskId);
 const prior=await snap(t.t.taskId);
 const input={taskId:t.t.taskId,coordinatorId:'events_qa_seat',expectedVersion:held.next.version,action:'nudge',message:'UNSAFE-FIXTURE-BODY-7782',requestKey:nowKey()};
 const n1=await successCall(c,'coordination_dispatch',input);
 expect(await snap(t.t.taskId)).toEqual(prior);
 const n2=await successCall(c,'coordination_dispatch',{...input,requestKey:nowKey()});
 expect(await snap(t.t.taskId)).toEqual(prior);
 expect(n2.wake?.status).toBe('cooldown');
 expect(await successCall(c,'coordination_dispatch',input)).toEqual(n1);
 const logs=result(await poll(e2,base.cursor)).events.filter((e:any)=>e.data.taskId===t.t.taskId);
 expect(logs.map((e:any)=>e.data.eventKind)).toEqual(['dispatch','nudge']);
 for(const e of logs)minimal(e);
 expect((await snap(t.t.taskId)) as any).toMatchObject({state:'claimed',lease:{id:held.next.leaseId},version:held.next.version});
 const final=await successCall(e2,'task_submit',{taskId:t.t.taskId,leaseId:held.next.leaseId,reportMarkdown:'QA 合成报告，任务 lease 完整。',requestKey:nowKey()});expect(final.state).toBe('awaiting_reply');
},60000);

run('retention on actual transaction and truncated=true: seed only synthetic over-cap history then trigger real append',async()=>{
 const floor=result(await poll(e2,null));const record=new RecordId('company_meta','dual:events:'+tenant);
 const previous:any=await db.select(record);expect(previous.entries.length).toBeGreaterThan(0);
 const old=previous.entries.at(-1);
 const seeded=Array.from({length:512},(_,i)=>({...old,seq:previous.seq+i+1,key:'synthetic-retention:'+i,recipient:e2,data:{...old.data,taskId:'retained-fixture-'+i}}));
 await db.query('UPDATE ONLY $r SET seq=$seq,entries=$entries;',{r:record,seq:previous.seq+512,entries:seeded});
 const target=await createTask(e2);
 const after:any=await db.select(record);expect(after.entries.length).toBeLessThanOrEqual(512);expect(after.seq).toBe(previous.seq+513);
 expect(after.entries.at(-1).data.taskId).toBe(target.t.taskId);
 const r=result(await poll(e2,floor.cursor,{project,lane:'red'},{maxEvents:100}));
 expect(r.truncated).toBe(true);expect(r.events.length).toBeLessThanOrEqual(100);
 expect(r.hasMore).toBe(true);
 expectDenied(await poll(x,floor.cursor,{project:foreign,lane:'red'}));
},60000);

run('static wakeChannel owner-configured, same real queue via VPS-only runner no native route or job, request replay',async()=>{
 const sx=subjects[5].sub;
 await manageAgentPermissions(db,{action:'update',sub:sx,wakeChannel:{kind:'webhook',url:syntheticURL('old-static')},requestKey:nowKey()},
  {kind:'owner',sub:'fixture-owner'},{tenantId:tenant,provision:async()=>{throw Error('unexpected creation');},issueLogin:async()=>{throw Error('unexpected login');}});
 const recorded:any[]=[];
 const runner=createMcpJobRunners({db:connect,cloudWebhook:async(channel,metadata,_expires)=>{
  recorded.push({taskId:metadata.taskId,version:metadata.version,project:metadata.project,kind:metadata.event,wakeId:metadata.wakeId,
   safe:Object.keys(metadata).every(k=>['taskId','version','project','event','wakeId','at','expiresAt'].includes(k))});
  return {status:'sent' as const,at:new Date().toISOString()};
 }}).executorWake;
 const original=deps.executorWake;deps.executorWake=runner;
 try{
 const subscriptionUrl=syntheticURL('static-event');
 result(await subscribe(sx,subscriptionUrl));
 const eventTask=await createTask(sx);const matches=await awaitEvents(eventTask.t.taskId,1);
 expect(matches[0].sigOK).toBe(true);expect(recorded).toHaveLength(0);
 expect(eventTask.q.wake).toMatchObject({attempted:true,status:'sent'});
 result(await unsubscribe(sx,subscriptionUrl));
 const {t,q,a}=await createTask(sx);
 expect(recorded).toHaveLength(1);expect(recorded[0]).toMatchObject({taskId:t.taskId,version:q.version,project,kind:'dispatch',safe:true});
 expect(q.wake).toMatchObject({attempted:true,channelKind:'webhook',status:'sent'});
 const rec:any=await db.select(new RecordId('company_meta','dual:wake:'+recorded[0].wakeId));
 expect(rec.runnerClaim).toBe('cloud:webhook');
 const [jobs]=await db.query<[any[]]>("SELECT * FROM ops_job WHERE command=$cmd;",{cmd:MCP_EXECUTOR_WAKE_JOB});expect(jobs).toHaveLength(0);
 expect(await successCall(c,'coordination_dispatch',a)).toEqual(q);expect(recorded).toHaveLength(1);
 }finally{deps.executorWake=original;}
},60000);

run('HTTP refresh challenge cache exact binding, secret rotate dual-sign, rejected rollover keeps prior key, expiry and fresh session',async()=>{
 const subject=subjects[7].sub,u=syntheticURL('rotation');
 const keys=[randomBytes(32),randomBytes(32),randomBytes(32)],secrets=keys.map(k=>'whsec_'+k.toString('base64'));
 const challenges:number[][]=[],eventsReceived:{taskId:string;ids:number[];signCount:number}[]=[];
 const receiver=createMcpEventsHost(randomBytes(32).toString('hex'),{
   resolve:async()=>[{address:'8.8.4.4',family:4}],
   post:async(_url,pin,h,raw)=>{
    expect(pin.address).toBe('8.8.4.4');
    const body=JSON.parse(raw),timestamp=h['webhook-timestamp']!,id=h['webhook-id']!;
    const header=h['webhook-signature']!.split(' ');
    const ids=keys.flatMap((k,i)=>header.includes('v1,'+createHmac('sha256',k).update(id+'.'+timestamp+'.'+raw).digest('base64'))?[i]:[]);
    if(body.type==='verification'){
      challenges.push(ids);return {status:200,body:JSON.stringify({challenge:ids.includes(2)?'wrong':body.challenge})};
    }
    eventsReceived.push({taskId:body.data.taskId,ids,signCount:header.length});return {status:204,body:''};
   }
 });
 const original=deps.eventsHost;deps.eventsHost={...receiver};
 const renew=(keyIndex:number,ttlMs=60_000)=>rpc(subject,'events/subscribe',{...args(u,ttlMs),delivery:{mode:'webhook',url:u,secret:secrets[keyIndex]}});
 const eventFor=async(tid:string)=>{
   const expiry=Date.now()+5000;while(!eventsReceived.some(r=>r.taskId===tid)&&Date.now()<expiry)await Bun.sleep(20);
   return eventsReceived.find(r=>r.taskId===tid);
 };
 try{
   const first=result(await renew(0));expect(challenges).toEqual([[0]]);
   const again=result(await renew(0));expect(again.id).toBe(first.id);expect(challenges).toEqual([[0]]);
   const wide=result(await rpc(subject,'events/subscribe',{...args(u,60_000),arguments:{project},delivery:{mode:'webhook',url:u,secret:secrets[0]}}));
   expect(wide.id).not.toBe(first.id);expect(challenges).toEqual([[0]]);
   result(await rpc(subject,'events/unsubscribe',{name,arguments:{project},delivery:{url:u}}));
   const rotated=result(await renew(1));expect(rotated.id).toBe(first.id);expect(challenges).toEqual([[0],[1]]);
   const afterRotate=await createTask(subject);expect(await eventFor(afterRotate.t.taskId)).toMatchObject({ids:[0,1],signCount:2});
   expectDenied(await renew(2));expect(challenges).toEqual([[0],[1],[2]]);
   const afterFailed=await createTask(subject);expect(await eventFor(afterFailed.t.taskId)).toMatchObject({ids:[0,1],signCount:2});
   const dir=new RecordId('company_meta','dual:eventsubs:'+tenant);
   const previous:any=await db.select(dir);
   const row=previous.items.find((r:any)=>r.id===first.id);
   expect(row.previous.expiresAt).toBeLessThanOrEqual(row.expiresAt);
   const dbText=await allData();
   expect(secrets.some(k=>dbText.includes(k))).toBe(false);expect(dbText.includes(u)).toBe(false);
   // Advance only synthetic DB expiry fields, independent of wall clock.
   await db.query('UPDATE ONLY $r SET items=$items;',{r:dir,items:previous.items.map((item:any)=>item.id===first.id?{...item,previous:{...item.previous,expiresAt:1},verifiedUntil:1}:item)});
   const afterGrace=await createTask(subject);expect(await eventFor(afterGrace.t.taskId)).toMatchObject({ids:[1],signCount:1});
   result(await renew(1));expect(challenges).toEqual([[0],[1],[2],[1]]);
   // Fresh authenticated session with same identity/URL/key must not inherit previous verification.
   const fresh=await signToken(key,{sub:subject,ac:'agent',scope,nonce:nowKey()},{audience:origin+'/api/mcp'});
   tokens.set(subject,fresh);sessions.set(fresh,subject+'-fresh-session');
   result(await renew(1));expect(challenges).toEqual([[0],[1],[2],[1],[1]]);
   result(await unsubscribe(subject,u));
 }finally{deps.eventsHost=original;}
},60000);

test('daily scheduling uses fixed UTC−8 across US DST, year rollover and independent manual window',()=>{
  for(const [now,date] of [['2027-03-15T08:00:00.000Z','2027-03-14'],['2027-11-08T08:00:00.000Z','2027-11-07'],['2027-01-01T08:00:00.000Z','2026-12-31'],['2028-03-01T08:00:09.000Z','2028-02-29']]){
    const w=dailyReportWindow(new Date(now!));expect(w.date).toBe(date!);expect(w.windowStart).toBe(date+'T08:00:00.000Z');expect(Date.parse(w.windowEnd)-Date.parse(w.windowStart)).toBe(86_400_000);
  }
  expect(dailyReportWindow(new Date('2027-01-03T07:59:59.999Z')).date).toBe('2027-01-01');
  expect(dailyReportWindow(new Date('2027-01-03T08:00:00Z')).date).toBe('2027-01-02');
  expect(dailyReportWindow(new Date('2027-01-03T08:00:00Z'),0,'manual')).toMatchObject({date:'2027-01-03',windowEnd:'2027-01-03T08:00:00.000Z'});
  expect(dailyReportWindow(new Date('2027-01-03T09:29:59.999Z'),90).date).toBe('2027-01-01');
  expect(dailyReportWindow(new Date('2027-01-03T09:30:00Z'),90).date).toBe('2027-01-02');
});

run('separate opt-in, real fork scheduler and HTTP MCP daily due: silent day, same-day recovery, one receipt, expiry and revoke',async()=>{
 const reporter='executor-daily-fixture',peer='executor-daily-peer',p='sck_company';
 const delivery={mode:'webhook',url:syntheticURL('daily-only'),secret:fixtureSecret};
 const params={name:DAILY_DUE_EVENT,arguments:{project:p},delivery};
 const ordinary={...params,name};
 const first=received.length;
 expect((await tickTenantDailyReport(db,tenant,host)).scheduled.status).toBe('no_reporter');
 expect(result(await rpc(reporter,'events/list')).events.map((x:any)=>x.name)).toEqual([name]);
 expectDenied(await rpc(reporter,'events/subscribe',params));
 const taskSub=result(await rpc(reporter,'events/subscribe',ordinary)); // explicit, prior coding subscription must remain intact
 const grant=await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:reporter,expectedRevision:0,requestKey:nowKey()},tenant,'fixture-owner');
 expect(grant.bindingRevision).toBe(1);
 expect(result(await rpc(reporter,'events/list')).events.map((x:any)=>x.name)).toContain(DAILY_DUE_EVENT);
 expect(result(await rpc(peer,'events/list')).events.map((x:any)=>x.name)).not.toContain(DAILY_DUE_EVENT);
 expectDenied(await rpc(peer,'events/subscribe',params));expectDenied(await rpc(reporter,'events/subscribe',{...params,arguments:{project:p,lane:'red'}}));
 const pollQ={name:DAILY_DUE_EVENT,arguments:{project:p}};
 const reportStart=result(await rpc(reporter,'events/poll',pollQ)).cursor, codeStart=result(await rpc(reporter,'events/poll',{name,arguments:{project:p}})).cursor;
 expectDenied(await rpc(reporter,'events/poll',{...pollQ,cursor:codeStart}));
 expectDenied(await rpc(reporter,'events/poll',{name,arguments:{project:p},cursor:reportStart}));
 const scheduled=dailyReportWindow(await dailyDbNow(db));
 const stamp=new Date(Date.parse(scheduled.windowStart)+60_000).toISOString();
 const seed=async(action:string,at:string)=>db.query('CREATE ONLY $ref CONTENT $row;',{
  ref:new RecordId('audit','dual:synthetic-due:'+nowKey()),row:{kind:'dual_event',tenantId:tenant,project:p,taskId:'synthetic-daily-fixture',action,at}});
 await seed('nudge',stamp);await seed('heartbeat',stamp);
 expect((await tickTenantDailyReport(db,tenant,host)).scheduled.status).toBe('quiet');
 expect(received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT)).toHaveLength(0);
 // Move the fixture only into a new evaluation window after an empty day.
 await db.query('UPDATE ONLY $ref UNSET quietCut;', {ref:dailyJournalRef(tenant)});
 await seed('claim',stamp);
 const [l,r]=await Promise.all([tickTenantDailyReport(db,tenant,host),tickTenantDailyReport(db,tenant,host)]);
 expect(l.scheduled.idempotencyKey).toBe(r.scheduled.idempotencyKey);
 expect(l.scheduled.status).toBe('pending');expect(r.scheduled.status).toBe('pending');
 expect(received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT)).toHaveLength(0); // code-only subscriber never woke
 expect((await listTenantDailyRequests(db,tenant)).items).toHaveLength(1);
 const dailySub=result(await rpc(reporter,'events/subscribe',params));
 expect(dailySub.id).not.toBe(taskSub.id);
 const verify=received.slice(first).filter(x=>x.endpoint==='/daily-only'&&x.body.type==='verification');
 expect(verify.length).toBe(2); // same endpoint/key; separate confirmation for a new event type
 expect(verify.every(x=>x.sigOK)).toBe(true);
 await tickTenantDailyReport(db,tenant,host);
 const receipts=received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT);
 expect(receipts).toHaveLength(1);
 expect(receipts[0]!.subscription).toBe(dailySub.id);expect(receipts[0]!.sigOK).toBe(true);
 expect(receipts[0]!.body.data).toEqual({project:p,eventKind:DAILY_DUE_EVENT,mode:'scheduled',date:scheduled.date,windowStart:scheduled.windowStart,
   windowEnd:scheduled.windowEnd,idempotencyKey:l.scheduled.idempotencyKey});
 const state=(await listTenantDailyRequests(db,tenant)).items;
 expect(state[0]?.status).toBe('delivered');
 const duePoll=result(await rpc(reporter,'events/poll',{...pollQ,cursor:reportStart}));expect(duePoll.events).toHaveLength(1);
 const codePoll=result(await rpc(reporter,'events/poll',{name,arguments:{project:p},cursor:codeStart}));expect(codePoll.events).toHaveLength(0);
 const again=await tickTenantDailyReport(db,tenant,host);expect(again.scheduled.status).toBe('delivered');
 expect(received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT)).toHaveLength(1);
 await seed('dispatch',new Date(Date.now()-1000).toISOString());
 const id=nowKey(),man=await requestTenantDailyReport(db,tenant,undefined,id),dup=await requestTenantDailyReport(db,tenant,undefined,id);
 expect(man).toEqual(dup);expect(man.mode).toBe('manual');expect(man.status).toBe('pending');
 // Simulate downtime past its deadline in the private test DB; expired events
 // are never sent/replayed, including via a later refresh/poll.
 await db.query(`UPDATE ONLY $ref SET entries=entries.map(|$e| IF $e.key=$key {
   object::extend($e,{expiresAt:'2001-01-01T00:00:00.000Z'}) } ELSE { $e });`,{ref:dailyJournalRef(tenant),key:man.idempotencyKey});
 expect((await listTenantDailyRequests(db,tenant)).items.some(x=>x.idempotencyKey===man.idempotencyKey)).toBe(false);
 await tickTenantDailyReport(db,tenant,host);expect(received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT)).toHaveLength(1);
 const next=await requestTenantDailyReport(db,tenant,undefined,nowKey());expect(next.status).toBe('pending');
 await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:null,expectedRevision:grant.revision,requestKey:nowKey()},tenant,'fixture-owner');
 expectDenied(await rpc(reporter,'events/poll',pollQ));expectDenied(await rpc(reporter,'events/subscribe',params));
 expect((await tickTenantDailyReport(db,tenant,host)).scheduled.status).toBe('no_reporter');
 expect(received.slice(first).filter(x=>x.body.name===DAILY_DUE_EVENT)).toHaveLength(1);
 expect(result(await rpc(reporter,'events/subscribe',ordinary)).id).toBe(taskSub.id);
 // Transfer a delivered-but-not-archived round to a new writer. Its coding
 // subscription and the former writer's acknowledgement do not authorize delivery.
 const active=await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:peer,expectedRevision:grant.revision+1,requestKey:nowKey()},tenant,'fixture-owner');
 const changed=await tickTenantDailyReport(db,tenant,host);
 expect(changed.scheduled.status).toBe('pending');expect(changed.scheduled.idempotencyKey).not.toBe(l.scheduled.idempotencyKey);
 expect(changed.scheduled.windowEnd).toBe(l.scheduled.windowEnd);expect(changed.delivered).toBe(0);
 const peerId=result(await rpc(peer,'events/subscribe',params)).id;expect(peerId).not.toBe(dailySub.id);
 expect((await tickTenantDailyReport(db,tenant,host)).delivered).toBe(1);
 const last=()=>received.filter(x=>x.body.name===DAILY_DUE_EVENT).at(-1)!;
 expect(last().subscription).toBe(peerId);expect(last().body.data.idempotencyKey).toBe(changed.scheduled.idempotencyKey);
 // Revoke then restore the *same subject*. The previous grant's opt-in does not
 // become live again. New confirmation is required at the exact same HTTPS endpoint.
 const cleared=await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:null,expectedRevision:active.revision,requestKey:nowKey()},tenant,'fixture-owner');
 const renewed=await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:peer,expectedRevision:cleared.revision,requestKey:nowKey()},tenant,'fixture-owner');
 const againChanged=await tickTenantDailyReport(db,tenant,host);expect(againChanged.delivered).toBe(0);expect(againChanged.scheduled.status).toBe('pending');
 expect(againChanged.scheduled.idempotencyKey).not.toBe(changed.scheduled.idempotencyKey);
 const renewedId=result(await rpc(peer,'events/subscribe',params)).id;expect(renewedId).not.toBe(peerId);
 await tickTenantDailyReport(db,tenant,host);expect(last().subscription).toBe(renewedId);expect(last().body.data.idempotencyKey).toBe(againChanged.scheduled.idempotencyKey);
 // Reassign *during* delivery: an old recipient's in-flight 2xx cannot mark the
 // new idempotency key/sequence delivered, even for the very same manual slot.
 const collision=nowKey(),oldDue=await requestTenantDailyReport(db,tenant,undefined,collision);
 let replacement:string|undefined,swapped=false;
 const racingHost:typeof host={...host,deliverAttempt:async(...args)=>{
   const outcome=await host.deliverAttempt!(...args);
   const sent=args[4] as {data?:{idempotencyKey:string}};
   if(sent.data?.idempotencyKey===oldDue.idempotencyKey&&!swapped){
    swapped=true;
    await ownerDailyReporterConfig(db,'mcp.daily_report.config.set',{reporterSub:reporter,expectedRevision:renewed.revision,requestKey:nowKey()},tenant,'fixture-owner');
    replacement=(await requestTenantDailyReport(db,tenant,undefined,collision)).idempotencyKey;
   }
   return outcome;
 }};
 await tickTenantDailyReport(db,tenant,racingHost);
 expect(swapped).toBe(true);expect(replacement).toBeString();expect(replacement).not.toBe(oldDue.idempotencyKey);
 expect((await listTenantDailyRequests(db,tenant)).items.find(e=>e.idempotencyKey===replacement)?.status).toBe('pending');
 expect((await tickTenantDailyReport(db,tenant,host)).delivered).toBe(0);
 const newId=result(await rpc(reporter,'events/subscribe',params)).id;expect(newId).not.toBe(dailySub.id);
 await tickTenantDailyReport(db,tenant,host);
 expect((await listTenantDailyRequests(db,tenant)).items.find(e=>e.idempotencyKey===replacement)?.status).toBe('delivered');
 expect(received.filter(x=>x.body.name===DAILY_DUE_EVENT&&x.body.data.idempotencyKey===replacement).map(x=>x.subscription)).toEqual([newId]);
},90_000);
