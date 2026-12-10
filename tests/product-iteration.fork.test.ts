import { createHmac } from 'node:crypto';
import { beforeAll, afterAll, test, expect, setDefaultTimeout } from 'bun:test';
import { DateTime, Duration, RecordId, Surreal } from 'surrealdb';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { Requirements } from '../src/iteration/requirements.ts';
import { feedbackReceiptKey, receiveFeedback, trialReplayMarker } from '../src/iteration/feedback.ts';
import { cleanupTrialApplications, trialExpiresAt } from '../src/iteration/trial-retention.ts';
import { TRIAL_PROJECT } from '../src/iteration/trial-application.ts';
import { handleFeedbackRequest } from '../owner-end/src/feedback.ts';
import { classifyFeedbackWith } from '../owner-end/src/feedback-triage.ts';

setDefaultTimeout(60000);
async function denied(promise:Promise<unknown>,reason:string){const error=await promise.then(()=>'',e=>String(e));expect(error).toContain(reason);}
const run=process.env.RUN_SCK_ITERATION_TESTS==='1'?test:test.skip;
let endpoint:string;
const sessions:Surreal[]=[];
const secret="iteration-fixture-key-0123456789-abcdefgh";
let db:Surreal, store:Requirements, dir:string, server:ReturnType<typeof Bun.spawn>;
beforeAll(async()=>{
  if(process.env.RUN_SCK_ITERATION_TESTS!=='1')return;
  dir=realpathSync(mkdtempSync(join(tmpdir(),'sck-iteration-')));
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ok')});const port=probe.port!;probe.stop(true);
  server=Bun.spawn([join(homedir(),'.surrealdb/surreal'),'start','--bind',`127.0.0.1:${port}`,'--user','root','--pass','fixture','--log','error',`rocksdb:${dir}/db`],{stdout:'ignore',stderr:'ignore'});
  for(let i=0;i<160;i++){try{if((await fetch(`http://127.0.0.1:${port}/health`)).ok)break;}catch{}await Bun.sleep(25);}
  endpoint=`ws://127.0.0.1:${port}/rpc`;db=new Surreal();await db.connect(endpoint);await db.signin({username:'root',password:'fixture'});
  await db.query('DEFINE NAMESPACE iteration; USE NS iteration; DEFINE DATABASE fixture;');await db.use({namespace:'iteration',database:'fixture'});
  await db.query('DEFINE TABLE project SCHEMALESS; CREATE project:sample SET name="测试产品";');
  await db.query(readFileSync(join(import.meta.dir,'../schema/063-product-iteration.surql'),'utf8'));
  await db.query(readFileSync(join(import.meta.dir,'../schema/072-planned-message.surql'),'utf8'));
  await db.query(readFileSync(join(import.meta.dir,'../schema/075-ops-alert.surql'),'utf8'));
  await db.query(readFileSync(join(import.meta.dir,'../schema/076-trial-retention.surql'),'utf8'));
  await db.query(readFileSync(join(import.meta.dir,'../schema/077-feedback-triage-alert.surql'),'utf8'));
  for(const access of ['owner','gateway','runner','automation'])await db.query(`DEFINE ACCESS ${access} ON DATABASE TYPE JWT ALGORITHM HS512 KEY '${secret}';`);
  store=new Requirements(db);
},20000);
afterAll(async()=>{for(const session of sessions)await session.close();if(db)await db.close();if(server){server.kill();await server.exited;}if(dir)rmSync(dir,{recursive:true,force:true});});
const content={project:'sample',title:'反馈检索',problem:'反馈越来越多，需要检索',acceptance:'输入关键字能返回匹配反馈',priority:2};

run('需求独立于任务，配置缺失或验收未填写不能开工',async()=>{
  const r=await store.create(content,'owner');expect(r.state).toBe('pending');
  await expect(store.approve(r.id,1,'owner')).rejects.toThrow('请先启用');
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:['https://sample.example']},'owner');
  const empty=await store.create({...content,acceptance:''},'owner');
  await expect(store.approve(empty.id,1,'owner')).rejects.toThrow('验收标准');
  expect((await store.get(empty.id)).state).toBe('pending');
});
run('陈旧编辑和确认均拒绝，不会把旧文案签为新修订',async()=>{
  const r=await store.create(content,'owner');
  const updated=await store.edit(r.id,1,{title:'反馈全文检索'},'owner');expect(updated.revision).toBe(2);
  await expect(store.edit(r.id,1,{title:'陈旧窗口'},'owner')).rejects.toThrow('需求已被修改');
  await expect(store.approve(r.id,1,'owner')).rejects.toThrow('需求已被修改');
  const approved=await store.approve(r.id,2,'owner');expect(approved.content.title).toBe('反馈全文检索');
  await expect(store.edit(r.id,2,{title:'未重新确认的修改'},'owner')).rejects.toThrow();
});
run('确认快照不可随产品配置漂移，重复确认幂等且审批后尚无任务',async()=>{
  const r=await store.create(content,'owner');const first=await store.approve(r.id,1,'owner');
  await store.configure('sample',{enabled:false,autoRelease:false,feedbackOrigins:[]},'owner');
  expect(await store.approve(r.id,1,'owner')).toEqual(first);
  const req=await store.get(r.id);expect(req.state).toBe('queued');expect(req.root_task).toBeUndefined();
  const [rows]=await db.query<[unknown[]]>('SELECT * FROM requirement_approval WHERE requirement=$id',{id:r.id});expect(rows).toHaveLength(1);
  expect(first.policy.enabled).toBe(true);
});

async function sessionFor(ac:string){
  const now=Math.floor(Date.now()/1000);
  const b64=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString('base64url');
  const head=b64({alg:'HS512',typ:'JWT'}),body=b64({ns:'iteration',db:'fixture',ac,rl:['Editor'],sub:'test-'+ac,iat:now,nbf:now,exp:now+600});
  const token=`${head}.${body}.${createHmac('sha512',secret).update(`${head}.${body}`).digest('base64url')}`;
  const conn=new Surreal();await conn.connect(endpoint);await conn.use({namespace:'iteration',database:'fixture'});await conn.authenticate(token);sessions.push(conn);return conn;
}
run('真实 JWT 身份：员工网关、执行端、自动整理均不能代签；老板也不能改删已签快照',async()=>{
  for(const ac of ['gateway','runner','automation']){
    const conn=await sessionFor(ac);
    await denied(conn.query('CREATE requirement_approval CONTENT {requirement:"forged",revision:1,snapshot:"{}"};'),'requires owner');
    await denied(conn.query('UPDATE product_iteration:sample SET policy="{}";'),'requires owner');
  }
  const owner=await sessionFor('owner');const requirements=new Requirements(owner);
  await requirements.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:[]},'owner');
  const r=await requirements.create(content,'owner');await requirements.approve(r.id,1,'owner');
  await denied(owner.query('UPDATE requirement_approval SET snapshot="forged" WHERE requirement=$id;',{id:r.id}),'immutable');
  await denied(owner.query('DELETE requirement_approval WHERE requirement=$id;',{id:r.id}),'immutable');
});

run('真实反馈到需求：幂等接收、限流、去掉联系信息、只生成待确认草稿',async()=>{
  const {receiveFeedback}=await import('../src/iteration/feedback.ts');
  const {triageFeedback}=await import('../src/iteration/triage.ts');
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:['https://sample.example']},'owner');
  const input={requestKey:'feedback-test-001',text:'无法保存设置',page:'https://sample.example/settings?secret=hidden',contact:'private@example.com'};
  const receipt=await receiveFeedback(db,'sample','https://sample.example','192.0.2.1',input);
  expect(await receiveFeedback(db,'sample','https://sample.example','192.0.2.1',input)).toEqual(receipt);
  const triage=await triageFeedback(db,async input=>{
    expect(input.feedback.contact).toBe('');expect(input.feedback.page).toBe('https://sample.example/settings');
    return {disposition:'new',category:'bug',reason:'可整理为缺陷',title:'修复保存设置',problem:'点击保存没有生效',acceptance:['保存后刷新保留新值','错误时保留用户输入'],priority:1};
  });
  expect(triage.linked).toBe(1);
  const req=await store.get('feedback-'+receipt.id);expect(req.state).toBe('pending');expect(req.approved_revision).toBeUndefined();
  expect(req.acceptance).toBe('保存后刷新保留新值\n错误时保留用户输入');
  for(let i=1;i<20;i++)await receiveFeedback(db,'sample','https://sample.example','192.0.2.1',{...input,requestKey:`feedback-test-${i+100}`});
  await denied(receiveFeedback(db,'sample','https://sample.example','192.0.2.1',{...input,requestKey:'feedback-too-many'}),'过于频繁');
});

run('确认后规划与执行可恢复，暂停不推进，独立复核后无二次审批合并、生产证据与 QA 完整才闭环',async()=>{
  const {planRequirements}=await import('../src/iteration/planning.ts');
  const {reconcileIterations}=await import('../src/iteration/execution.ts');
  const {RecordId}=await import('surrealdb');
  await db.query("UPDATE product_requirement SET state='paused' WHERE state='queued';");
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:[],releaseInstructions:'按项目发布工作流部署',verifyInstructions:'检查生产版本及保存行为',rollbackInstructions:'回退到上一成功版本'},'owner');
  await db.query('UPDATE product_iteration:sample SET policy=$policy;', {policy:JSON.stringify({enabled:true,autoRelease:false,feedbackOrigins:[],releaseInstructions:'',verifyInstructions:'',rollbackInstructions:''})});
  const req=await store.create(content,'owner');
  let planCalls=0;
  const planner=async()=>{planCalls++;return {steps:[{title:'实现反馈检索',context:'实现检索并添加真实检索测试',acceptance:'检索结果符合输入关键字'}]};};
  let now=Date.now()+1000;
  expect((await planRequirements(db,planner,now)).planned).toBe(0);expect(planCalls).toBe(0);
  await store.approve(req.id,1,'owner');
  const automation=await sessionFor('automation');
  expect((await planRequirements(automation,planner,now)).planned).toBe(1);
  expect((await planRequirements(automation,planner,now+180000)).planned).toBe(0);expect(planCalls).toBe(1);
  const taskIds=new Map<string,string>();const inputs:import('../src/contracts.ts').CreateTask[]=[];let interrupt=true;
  const host={create:async(input:import('../src/contracts.ts').CreateTask)=>{
    let id=taskIds.get(input.idempotencyKey);
    if(!id){inputs.push(input);id=crypto.randomUUID();taskIds.set(input.idempotencyKey,id);await db.query('CREATE $id CONTENT {state:"ready",title:$title};',{id:new RecordId('task',id),title:input.title});}
    if(interrupt){interrupt=false;throw new Error('simulate crash after task creation');}
    return {id};
  }};
  const tick=()=>reconcileIterations(db,host,now+=180000);
  expect((await tick()).failed).toBe(1);expect(taskIds.size).toBe(1);
  expect((await tick()).advanced).toBe(1);expect(taskIds.size).toBe(1);
  await store.control(req.id,1,'pause','owner');await tick();expect(taskIds.size).toBe(1);
  await store.control(req.id,1,'resume','owner');await tick();expect(taskIds.size).toBe(1);
  const finish=async()=>{const id=[...taskIds.values()].at(-1)!;await db.query('UPDATE $id SET state="done";',{id:new RecordId('task',id)});return id;};
  await finish();await tick();expect(taskIds.size).toBe(2);
  // review/返工不能触发合并；完成后即自动推进，无 release approval。
  await db.query('UPDATE $task SET state="review";', {task:new RecordId('task',[...taskIds.values()].at(-1)!)});
  await tick();expect(taskIds.size).toBe(2);
  await finish();
  await db.query('UPSERT $id CONTENT {tasks:$tasks,stage:"awaiting_release"}; UPDATE $req SET state="release_pending";', {id:new RecordId('requirement_execution',`${req.id}:1`),tasks:[...taskIds.values()],req:new RecordId('product_requirement',req.id)});
  await tick();expect(taskIds.size).toBe(3);expect((await store.get(req.id)).state).toBe('release_pending');
  expect(inputs[2]!.title).toContain('合并 PR 与上线核验');
  expect(inputs[2]!.context).toContain('head 改变');
  expect(inputs[2]!.acceptanceEnvironment).toBe('production');
  const [permits]=await db.query<[unknown[]]>('SELECT * FROM requirement_release_approval WHERE requirement=$id;', {id:req.id});expect(permits).toHaveLength(0);
  const deploy=await finish();await tick();expect(taskIds.size).toBe(3);expect((await store.get(req.id)).state).toBe('release_pending');
  const ref=new RecordId('task',deploy);
  await db.query('UPDATE $task SET acceptance_head="abcdef", acceptance_attempt=2; CREATE acceptance_evidence CONTENT { task:$task,verified:true,sha:"wrong",environment:"production",attempt:2,kind:"machine",verifier:"github-actions",source:{conclusion:"success",deployment:{deploymentId:"fixture",status:"success"}} };',{task:ref});
  await tick();expect(taskIds.size).toBe(3);
  await db.query('UPDATE acceptance_evidence SET sha="abcdef" WHERE task=$task; CREATE acceptance_evidence CONTENT {task:$task,verified:true,sha:"abcdef",environment:"production",attempt:2,kind:"human",verifier:"reviewer",source:{}};',{task:ref});
  // 错误 attempt、部署失败、缺独立签署均不能冒充上线。
  await db.query('UPDATE acceptance_evidence SET attempt=1 WHERE task=$task AND kind="human";', {task:ref});
  await tick();expect((await store.get(req.id)).state).toBe('release_pending');
  await db.query('UPDATE acceptance_evidence SET attempt=2 WHERE task=$task AND kind="human"; UPDATE acceptance_evidence SET source.deployment.status="failure" WHERE task=$task AND kind="machine";', {task:ref});
  await tick();expect((await store.get(req.id)).state).toBe('release_pending');
  await db.query('UPDATE acceptance_evidence SET source.deployment.status="success" WHERE task=$task AND kind="machine";', {task:ref});
  await tick();expect((await store.get(req.id)).state).toBe('released');
  await tick();expect(taskIds.size).toBe(3);
});

run('多个接收者并发重放同一反馈只落一条；整理失败有上限且可人工恢复',async()=>{
  const {receiveFeedback}=await import('../src/iteration/feedback.ts');
  const {triageFeedback}=await import('../src/iteration/triage.ts');
  const {retryFeedback}=await import('../src/iteration/inspection.ts');
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:['https://sample.example']},'owner');
  const input={requestKey:'parallel-feedback-001',text:'并发反馈',page:'https://sample.example/'};
  const replies=await Promise.all(Array.from({length:4},()=>receiveFeedback(db,'sample','https://sample.example','192.0.2.44',input)));
  expect(new Set(replies.map(r=>r.id)).size).toBe(1);
  await db.query("UPDATE product_feedback SET state='dismissed' WHERE request_key!=$key;",{key:input.requestKey});
  for(let i=0;i<3;i++)await triageFeedback(db,async()=>{throw new Error('upstream failure');});
  const [rows]=await db.query<[Array<{id:import('surrealdb').RecordId;state:string;attempts:number;diagnostic:unknown}>]>('SELECT * FROM product_feedback WHERE request_key=$key;',{key:input.requestKey});
  expect(rows[0]?.state).toBe('failed');expect(rows[0]?.attempts).toBe(3);
  expect(rows[0]?.diagnostic).toMatchObject({stage:'model',code:'unexpected_error'});
  expect(JSON.stringify(rows[0]?.diagnostic)).not.toContain('upstream failure');
  const [alerts]=await db.query<[Array<{source:string;key:string;severity:string;title:string;detail:Record<string,unknown>}>]>(
    'SELECT * FROM ops_alert WHERE key=$key;',{key:`feedback-failed-${String(rows[0]!.id.id)}`});
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({source:'company-owner-end',severity:'warning'});
  expect(alerts[0]!.title).toContain('sample.example');
  expect(alerts[0]!.title).not.toContain('@');
  expect(alerts[0]!.title.startsWith('[P0]')).toBe(false);
  expect(alerts[0]!.detail).toMatchObject({attempts:3,retryable:true});
  await retryFeedback(db,String(rows[0]!.id.id),'owner');
  const [retried]=await db.query<[Array<{diagnostic?:unknown}>]>('SELECT diagnostic FROM product_feedback WHERE request_key=$key;',{key:input.requestKey});
  expect(retried[0]?.diagnostic).toBeUndefined();
  const out=await triageFeedback(db,async()=>({disposition:'dismiss',category:'noise',reason:'测试反馈'}));expect(out.dismissed).toBe(1);
});

run('规划错误只记录安全诊断，老板重试和成功后清除旧错误',async()=>{
  const {planRequirements}=await import('../src/iteration/planning.ts');
  await db.query("UPDATE product_requirement SET state='paused' WHERE state='queued';");
  const req=await store.create(content,'owner');await store.approve(req.id,1,'owner');
  const now=Date.now();
  await planRequirements(db,async()=>{throw new SyntaxError('private-model-body');},now-180000);
  const failed=await store.get(req.id) as unknown as Record<string,any>;
  expect(failed.planning_diagnostic.stage).toBe('model');
  expect(failed.planning_diagnostic.code).toBe('invalid_json');
  expect(JSON.stringify(failed)).not.toContain('private-model-body');
  await store.control(req.id,1,'retry','owner');
  expect((await store.get(req.id) as any).planning_diagnostic).toBeUndefined();
  await planRequirements(db,async()=>({steps:[{title:'核对记录',context:'读取记录并验证关联',acceptance:'记录核对结果'}]}),now);
  expect((await store.get(req.id) as any).planned).toBe(true);
  expect((await store.get(req.id)).planning_error).toBeUndefined();
});

run('完整公司 schema 与真实 core：幂等建规划单、真实租约提交评审、工程任务建立及消息恢复',async()=>{
  const {CompanyDatabase}=await import('../src/database.ts');
  const {SurrealCompanyCore}=await import('../src/core.ts');
  const {LocalEnrollmentAdmin}=await import('../src/enrollment.ts');
  const {OutboundMessageStore}=await import('../src/outbound-messages.ts');
  const {reconcileIterations,createIterationTask}=await import('../src/iteration/execution.ts');
  const {planRequirements}=await import('../src/iteration/planning.ts');
  const database=new CompanyDatabase({url:endpoint,rootUser:'root',rootPassword:'fixture',namespace:'iteration_core',database:'fixture'});
  try{
    await database.connect();await database.bootstrap();
    const core=new SurrealCompanyCore(database),enrollment=new LocalEnrollmentAdmin(database),messages=new OutboundMessageStore(database.db);
    const owner=await enrollment.enroll('fixture-owner','owner',['execute','review','manage']);
    const product=await enrollment.enroll('fixture-product','product',['execute','review']);
    const qa=await enrollment.enroll('fixture-qa','qa',['execute','review']);
    await database.db.query('CREATE project:sample CONTENT { name:"产品", repo_path:$repo, default_branch:"main" };',{repo:process.cwd()});
    const requirements=new Requirements(database.db);
    await requirements.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:[]},'owner');
    const req=await requirements.create(content,'owner');await requirements.approve(req.id,1,'owner');
    let now=Date.now();await planRequirements(database.db,async()=>({steps:[{title:'实现检索测试',context:'为检索实现增加测试',acceptance:'检索用例通过'}]}),now);
    const host={create:(input:import('../src/contracts.ts').CreateTask,planned?:import('../src/iteration/execution.ts').PlannedStep)=>createIterationTask(core,messages,owner,input,planned)};
    // 消息链预排：一张任务都还没建时，三步（核对计划、实施、合并上线）的执行与复核消息已经按规划排好。
    const {readMessageChains,planMessage}=await import('../src/message-chain.ts');
    const before=(await readMessageChains(database.db)).find(c=>c.requirement===req.id)!;
    expect(before.id).toBe(`requirement:${req.id}`);
    expect(before.rows.map(r=>`${r.status}:${r.plan!.index}:${r.step}:${r.role}`)).toEqual(['planned:0:execute:product','planned:0:review:qa','planned:1:execute:engineering','planned:1:review:qa','planned:2:execute:engineering','planned:2:review:qa']);
    expect(before.rows[2]!.body).toContain('前置任务：{前置任务}');expect(before.rows[2]!.fixed).toBe(false);
    // 老板提前改写第 2 步的执行消息并要求建出后先扣住；规划里没有的步骤拒绝。
    await planMessage(database.db,{requirement:req.id,revision:1,index:1,step:'execute',body:'老板改写：先看前置任务 {前置任务} 的结论再动手，不要合并 PR。',hold:true},'owner');
    await denied(planMessage(database.db,{requirement:req.id,revision:1,index:3,step:'execute',hold:true},'owner'),'规划里没有这一步');
    expect((await reconcileIterations(database.db,host,now+=180000)).failed).toBe(0);
    const planning=(await requirements.get(req.id)).root_task!;expect(planning).toBeTruthy();
    // 第 1 步的任务建出后：链以它为根，它的两条草稿在前（执行被扣住、复核靠后），后两步仍是预排，老板的改写带着。
    const mid=(await readMessageChains(database.db)).find(c=>c.requirement===req.id)!;
    expect(mid.id).toBe(planning);
    expect(mid.rows.map(r=>`${r.status}:${r.step}`)).toEqual(['held:execute','later:review','planned:execute','planned:review','planned:execute','planned:review']);
    expect(mid.rows[0]).toMatchObject({holdReason:'新需求的首次派工',when:'系统扣住：新需求的首次派工'});
    expect(mid.rows[2]).toMatchObject({fixed:true,hold:true,body:'老板改写：先看前置任务 {前置任务} 的结论再动手，不要合并 PR。'});
    await denied(planMessage(database.db,{requirement:req.id,revision:1,index:0,step:'execute',hold:true},'owner'),'这一步的任务已经建出');
    // 新需求的第一条派工消息按规则扣住并写明原因；复核草稿不扣。
    const firstDrafts=await messages.list(planning,false);
    expect(firstDrafts.find(m=>m.step==='execute')).toMatchObject({hold:true,holdReason:'新需求的首次派工'});
    expect(firstDrafts.find(m=>m.step==='review')!.hold).toBe(false);
    const claim=await core.claim(product,planning);
    await core.submit(product,{taskId:planning,deliveryId:claim.deliveryId,fence:claim.fence,expectedVersion:claim.task.version},{text:'测试 fixture 核对计划符合验收，仓库与测试入口已确认',idempotencyKey:'iteration-plan-submit'});
    const review=await core.claim(qa,planning);
    await core.accept(qa,{taskId:planning,deliveryId:review.deliveryId,fence:review.fence,expectedVersion:review.task.version},{text:'测试 fixture 独立复核通过：计划覆盖验收要求，测试入口与仓库已核对',idempotencyKey:'iteration-plan-review'});
    const advance=await reconcileIterations(database.db,host,now+=180000);expect(advance.failed).toBe(0);expect(advance.advanced).toBe(1);
    const tasks=await core.listTasks(owner);expect(tasks.length).toBe(1);expect((await core.getTask(owner,planning)).state).toBe('done');
    const engineering=tasks.find(t=>t.executorRole==='engineering')!;expect(engineering.parent).toBe(planning);expect(engineering.workIntent?.kind).toBe('code');expect(engineering.projectOverlay).toBe('sample');
    const drafts=await messages.list(engineering.id);expect(drafts).toHaveLength(2);expect(drafts.find(m=>m.step==='execute')?.body).toContain('不要合并 PR');
    // 老板提前的安排落在刚建出的草稿上：占位换成真实编号、算老板改过的正文、先扣住；复核消息没安排，照规划生成。
    expect(drafts.find(m=>m.step==='execute')).toMatchObject({body:`老板改写：先看前置任务 ${planning} 的结论再动手，不要合并 PR。`,hold:true,state:'held'});
    expect(drafts.find(m=>m.step==='review')!.hold).toBe(false);
    // 套用后记下已套用；建单成功但套用中断（没记上）时，同一业务键回放会补套，已套过的不重复。
    const {RecordId:Rid}=await import('surrealdb');
    const [stamp]=await database.db.query<[Array<{applied_at?:unknown}>]>('SELECT applied_at FROM $id;',{id:new Rid('planned_message',`${req.id}:1:1:execute`)});expect(stamp[0]!.applied_at).toBeTruthy();
    const heldDraft=drafts.find(m=>m.step==='execute')!;await messages.setHold(heldDraft.id,false,'owner');
    const replayInput=(await import('../src/iteration/execution.ts')).iterationStep(JSON.parse((await database.db.query<[Array<{snapshot:string}>]>('SELECT snapshot FROM $id;',{id:new Rid('requirement_approval',`${req.id}:1`)}))[0][0]!.snapshot),{steps:[{title:'实现检索测试',context:'为检索实现增加测试',acceptance:'检索用例通过'}]},1,[planning]).input;
    let stamped=0;
    await createIterationTask(core,messages,owner,replayInput,{execute:{hold:true},applied:async()=>{stamped++;}});
    expect((await messages.list(engineering.id,false)).find(m=>m.step==='execute')!.hold).toBe(true);expect(stamped).toBe(1);expect((await core.listTasks(owner)).length).toBe(1);
    const after=(await readMessageChains(database.db)).find(c=>c.requirement===req.id)!;
    expect(after.rows.filter(r=>r.taskId===engineering.id).map(r=>`${r.status}:${r.step}:${r.fixed}`)).toEqual(['held:execute:true','later:review:false']);
    expect(after.rows.filter(r=>r.status==='planned').map(r=>r.plan!.index)).toEqual([2,2]);
    await database.db.query("UPDATE outbound_message SET state='sent' WHERE task=$task;",{task:new (await import('surrealdb')).RecordId('task',engineering.id)});
    await messages.createTaskDrafts(engineering.id,'engineering','qa',true,{includeSent:true});expect(await messages.list(engineering.id)).toHaveLength(2);
  }finally{await database.close();}
});

run('公开反馈 HTTP：来源隔离、预检、JSON 与体积限制、仅返回收件号',async()=>{
  const {handleFeedbackRequest}=await import('../owner-end/src/feedback.ts');
  const origin='https://sample.example';
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:[origin]},'owner');
  const send=(method:string,source:string,body?:string,contentType='application/json')=>handleFeedbackRequest(new Request('https://company.example/api/feedback/sample',{method,headers:{origin:source,'content-type':contentType,'cf-connecting-ip':'192.0.2.55'},body}),db,'sample');
  expect((await send('OPTIONS','https://other.example')).status).toBe(403);
  const preflight=await send('OPTIONS',origin);expect(preflight.status).toBe(204);expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
  expect((await send('POST',origin,'not-json')).status).toBe(400);
  expect((await send('POST',origin,'{}','text/plain')).status).toBe(400);
  expect((await send('POST',origin,'x'.repeat(32001))).status).toBe(400);
  const response=await send('POST',origin,JSON.stringify({requestKey:'public-endpoint-test',text:'页面无法保存',page:origin+'/settings?private=yes'}));
  expect(response.status).toBe(202);const body=await response.json();expect(Object.keys(body.result)).toEqual(['id']);
  const wrong=await send('POST','https://other.example',JSON.stringify({requestKey:'public-endpoint-test',text:'页面无法保存'}));expect(wrong.status).toBe(403);expect(wrong.headers.get('access-control-allow-origin')).toBeNull();
});

run('页面展示的发布策略发生变化时拒绝确认，员工不能伪造需求批准或计划',async()=>{
  const policy=await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:[]},'owner');
  const req=await store.create(content,'owner');
  await store.configure('sample',{...policy,autoRelease:true,releaseInstructions:'受控发布',verifyInstructions:'生产验证',rollbackInstructions:'回退版本'},'owner');
  await denied(store.approve(req.id,1,'owner',policy as unknown as Record<string,unknown>),'策略已变更');
  expect((await store.get(req.id)).state).toBe('pending');
  for(const ac of ['gateway','runner','automation']){
    const conn=await sessionFor(ac);
    await denied(conn.query('CREATE requirement_approval CONTENT {requirement:"forged",revision:1,snapshot:"{}"};'),'requires owner');
    if(ac!=='automation')await denied(conn.query('CREATE requirement_plan CONTENT {body:"{}"};'),'requires automation');
  }
  const before=await store.policy('sample');
  const results=await Promise.allSettled(Array.from({length:3},()=>store.approve(req.id,1,'owner',before as unknown as Record<string,unknown>)));
  expect(results.every(r=>r.status==='fulfilled')).toBe(true);
  const [approvals]=await db.query<[unknown[]]>('SELECT * FROM requirement_approval WHERE requirement=$id;',{id:req.id});expect(approvals).toHaveLength(1);
});

run('停用产品不占住反馈整理与需求规划的扫描名额',async()=>{
  const {receiveFeedback}=await import('../src/iteration/feedback.ts');
  const {triageFeedback}=await import('../src/iteration/triage.ts');
  const {planRequirements}=await import('../src/iteration/planning.ts');
  await db.query("UPDATE product_requirement SET state='paused' WHERE state='queued'; UPDATE product_feedback SET state='dismissed' WHERE state='new'; CREATE project:disabled CONTENT {name:'停用测试'};");
  await store.configure('disabled',{enabled:true,autoRelease:false,feedbackOrigins:['https://disabled.example']},'owner');
  const disabled=await store.create({...content,project:'disabled',priority:0},'owner');await store.approve(disabled.id,1,'owner');
  for(let i=0;i<3;i++)await receiveFeedback(db,'disabled','https://disabled.example','192.0.2.8',{requestKey:`disabled-feedback-${i}`,text:'停用产品反馈'});
  await store.configure('disabled',{enabled:false,autoRelease:false,feedbackOrigins:[]},'owner');
  await store.configure('sample',{enabled:true,autoRelease:false,feedbackOrigins:['https://sample.example']},'owner');
  const enabled=await store.create(content,'owner');await store.approve(enabled.id,1,'owner');
  const planning=await planRequirements(db,async approval=>{expect(approval.requirement).toBe(enabled.id);return {steps:[{title:'实施需求',context:'实现需求并完成测试',acceptance:'符合验收标准'}]};});expect(planning.planned).toBe(1);
  await receiveFeedback(db,'sample','https://sample.example','192.0.2.8',{requestKey:'enabled-feedback-001',text:'启用产品反馈'});
  const triage=await triageFeedback(db,async input=>{expect(input.feedback.text).toBe('启用产品反馈');return {disposition:'dismiss',category:'noise',reason:'测试反馈'};});expect(triage.dismissed).toBe(1);
});

run('兼容已派出的旧版上线回归：不重复建单、不越过未完成复核、不改写确认快照',async()=>{
  const {RecordId}=await import('surrealdb');
  const {reconcileIterations}=await import('../src/iteration/execution.ts');
  await db.query("UPDATE product_requirement SET state='paused' WHERE state IN ['queued','implementing','release_pending'];");
  await store.configure('sample',{enabled:true,feedbackOrigins:[]},'owner');
  const req=await store.create(content,'owner');const approval=await store.approve(req.id,1,'owner');
  const ids=Array.from({length:4},()=>crypto.randomUUID());
  for(const [i,id] of ids.entries())await db.query('CREATE $id CONTENT {state:$state,acceptance_head:"merge-sha",acceptance_attempt:1};',{id:new RecordId('task',id),state:i===3?'review':'done'});
  await db.query('CREATE $plan CONTENT {body:$body,requirement:$requirement,revision:1,approval:$approval}; CREATE $execution CONTENT {tasks:$tasks,stage:"verifying"}; UPDATE $req SET planned=true,state="release_pending";',{
    requirement:req.id,approval:new RecordId('requirement_approval',`${req.id}:1`),plan:new RecordId('requirement_plan',`${req.id}:1`),body:JSON.stringify({steps:[{title:'旧实施步骤',context:'已存在的旧版任务',acceptance:'验收通过'}]}),execution:new RecordId('requirement_execution',`${req.id}:1`),tasks:ids,req:new RecordId('product_requirement',req.id)});
  const deploy=new RecordId('task',ids[2]!);
  await db.query('CREATE acceptance_evidence CONTENT {task:$task,verified:true,sha:"merge-sha",environment:"production",attempt:1,kind:"machine",verifier:"github-actions",source:{conclusion:"success",deployment:{deploymentId:"fixture",status:"success"}}}; CREATE acceptance_evidence CONTENT {task:$task,verified:true,sha:"merge-sha",environment:"production",attempt:1,kind:"human",verifier:"reviewer",source:{}};',{task:deploy});
  let now=Date.now(),created=0;
  const tick=()=>reconcileIterations(db,{create:async()=>{created++;throw Error('不应新增任务');}},now+=180000);
  await tick();expect((await store.get(req.id)).state).toBe('release_pending');
  await db.query('UPDATE $last SET state="done"; UPDATE $first SET state="blocked";',{last:new RecordId('task',ids[3]!),first:new RecordId('task',ids[0]!)});
  await tick();expect((await store.get(req.id)).state).toBe('implementing');
  await db.query('UPDATE $first SET state="done";',{first:new RecordId('task',ids[0]!)});
  await tick();expect((await store.get(req.id)).state).toBe('released');expect(created).toBe(0);
  expect(await store.approve(req.id,1,'owner')).toEqual(approval);
});

const trialOrigin = 'https://www.maplayer.top';
const trialBody = (path = '/zh/trial/') => ({
  requestKey: crypto.randomUUID(),
  page: trialOrigin + path,
  text: '官网试用申请\n机构：测试机构\n场景：债权人会议',
  contact: '联系人：测试人员\n联系方式：trial@example.invalid',
  version: '',
});
const magpieFixture = (respond: (messages: Array<{ role: string; content: string }>) => object): typeof fetch =>
  Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(respond(body.messages)) } }] });
  }, { preconnect: () => undefined });
const trialModel = { baseUrl: 'https://magpie.example.invalid/v1', model: 'fixture', apiKey: 'fixture-only' };

async function seedTrialFeedback(body: ReturnType<typeof trialBody>, received?: DateTime | string, project = TRIAL_PROJECT) {
  const id = new RecordId('product_feedback', await feedbackReceiptKey(project, body.requestKey));
  await db.query(`CREATE $id CONTENT { project: $project, body: $body, request_key: $key,
    state: 'dismissed', attempts: 0, created_at: $received, updated_at: time::now() };`,
    { id, project, body: JSON.stringify(body), key: body.requestKey, received });
  return id;
}

run('申请留存：按 UTC 闰日边界分页扫描，默认演练，只删除明确到期的官网申请', async () => {
  const old = new DateTime('2023-01-31T12:00:00Z');
  const historical = await seedTrialFeedback(trialBody('/trial/'), old);
  const english = await seedTrialFeedback(trialBody('/early-access/'), new DateTime('2024-02-29T12:00:00.123456789Z'));
  const recent = await seedTrialFeedback(trialBody(), new DateTime('2026-01-31T12:00:00Z'));
  const noTime = await seedTrialFeedback(trialBody());
  const untrusted = await seedTrialFeedback(trialBody(), '2023-01-31T12:00:00Z');
  const future = await seedTrialFeedback(trialBody(), new DateTime('2027-01-01T00:00:00Z'));
  const ordinary = await seedTrialFeedback({ ...trialBody(), text: '中文申请页打不开' }, old);
  const otherProduct = await seedTrialFeedback(trialBody(), old, 'sample');
  const otherOrigin = await seedTrialFeedback({ ...trialBody(), page: 'https://sample.example/zh/trial/' }, old);
  await db.query('INSERT INTO product_feedback $rows RETURN NONE;', {
    rows: Array.from({ length: 100 }, (_, i) => ({
      id: new RecordId('product_feedback', `-普通反馈-${i}`), project: TRIAL_PROJECT, request_key: `ordinary-${i}`,
      state: 'dismissed', attempts: 0, body: JSON.stringify({ text: '普通反馈' }), created_at: old,
    })),
  });
  const automation = await sessionFor('automation');
  const due = new Date('2026-02-28T12:00:00.124Z');
  expect(await cleanupTrialApplications(automation, { now: new Date(due.getTime() - 1) })).toEqual({
    eligible: 1, deleted: 0, needsReview: 3, failed: 0,
  });
  expect(await cleanupTrialApplications(automation, { now: due })).toEqual({ eligible: 2, deleted: 0, needsReview: 3, failed: 0 });
  expect(await db.select(historical)).toBeDefined();
  expect(await db.select(english)).toBeDefined();
  const [markers] = await db.query<[unknown[]]>('SELECT id FROM product_trial_replay;');
  expect(markers).toHaveLength(0);

  const live = { now: due, deleteExpired: true };
  expect(await cleanupTrialApplications(automation, live)).toEqual({ eligible: 2, deleted: 2, needsReview: 3, failed: 0 });
  expect(await cleanupTrialApplications(automation, live)).toEqual({ eligible: 0, deleted: 0, needsReview: 3, failed: 0 });
  expect(await db.select(historical)).toBeUndefined();
  expect(await db.select(english)).toBeUndefined();
  for (const id of [recent, noTime, untrusted, future, ordinary, otherProduct, otherOrigin]) {
    expect(await db.select(id)).toBeDefined();
  }
  const [remaining] = await db.query<[unknown[]]>(
    "SELECT id FROM product_feedback WHERE project = $project AND string::starts_with(request_key, 'ordinary-');",
    { project: TRIAL_PROJECT },
  );
  expect(remaining).toHaveLength(100);
  await db.query('DELETE product_feedback WHERE project = $project;', { project: TRIAL_PROJECT });
});

run('申请留存：防重放标记写入中途失败，回滚对应删除，重试接续且并发重复执行安全', async () => {
  const old = new DateTime('2023-03-31T17:00:00Z');
  const ids = await Promise.all([seedTrialFeedback(trialBody(), old), seedTrialFeedback(trialBody('/early-access/'), old)]);
  const [first, second] = ids.sort((a, b) => String(a.id).localeCompare(String(b.id))) as [RecordId, RecordId];
  const failedMarker = await trialReplayMarker(String(second.id));
  await db.query(`DEFINE EVENT fixture_replay_failure ON TABLE product_trial_replay
    WHEN $event = 'CREATE' AND $after.id = ${failedMarker} THEN { THROW '试验记录写入中断'; };`);
  const automation = await sessionFor('automation');
  const live = { now: new Date('2025-03-31T17:00:00Z'), deleteExpired: true };
  try {
    expect(await cleanupTrialApplications(automation, live)).toEqual({ eligible: 2, deleted: 1, needsReview: 0, failed: 1 });
    expect(await db.select(first)).toBeUndefined();
    expect(await db.select(second)).toBeDefined();
    expect(await db.select(failedMarker)).toBeUndefined();
  } finally {
    await db.query('REMOVE EVENT fixture_replay_failure ON TABLE product_trial_replay;');
  }
  const retries = await Promise.all([cleanupTrialApplications(automation, live), cleanupTrialApplications(await sessionFor('automation'), live)]);
  expect(retries.reduce((deleted, result) => deleted + result.deleted, 0)).toBe(1);
  expect(retries.every(result => result.failed === 0)).toBe(true);
  expect(await db.select(second)).toBeUndefined();
  expect(await db.select(failedMarker)).toEqual({ id: failedMarker });
  expect(await cleanupTrialApplications(automation, live)).toEqual({ eligible: 0, deleted: 0, needsReview: 0, failed: 0 });
});

run('官网申请接收、运营查看和回执兼容：首次时间固定，迁移与删除后重放均不延长期限', async () => {
  const { feedbackList } = await import('../src/iteration/inspection.ts');
  const { triageFeedback } = await import('../src/iteration/triage.ts');
  await db.query('CREATE project:surreal_ck SET name = "官网测试产品";');
  await store.configure(TRIAL_PROJECT, { enabled: true, feedbackOrigins: [trialOrigin] }, 'owner');
  const gateway = await sessionFor('gateway');
  const automation = await sessionFor('automation');
  const body = trialBody();
  const send = (input = body) => handleFeedbackRequest(new Request('https://company.example/api/feedback/surreal_ck', {
    method: 'POST', headers: { origin: trialOrigin, 'content-type': 'application/json' }, body: JSON.stringify(input),
  }), gateway, TRIAL_PROJECT);
  const accepted = await send();
  expect(accepted.status).toBe(202);
  const receipt = await accepted.json() as { ok: true; result: { id: string } };
  const id = new RecordId('product_feedback', receipt.result.id);
  const [initial] = await db.query<[Array<{ first_received_at: DateTime; created_at: DateTime }>]>(
    'SELECT first_received_at, created_at FROM $id;', { id });
  const firstReceived = initial[0]!.first_received_at;
  expect(firstReceived).toEqual(initial[0]!.created_at);
  expect((await send({ ...body, text: body.text + '已修改' })).status).toBe(409);

  const triaged = await triageFeedback(automation, async () => {
    throw new Error('官网申请整理不得调用模型');
  });
  expect(triaged.linked).toBe(1);
  expect((await db.select(new RecordId('product_requirement', `feedback-${receipt.result.id}`))) as Record<string, unknown>)
    .toMatchObject({ title: '官网申请待处理', state: 'pending' });
  expect((await feedbackList(db, TRIAL_PROJECT))[0]?.body).toEqual(body);

  await denied(db.query('UPDATE $id SET created_at += 7d;', { id }), 'readonly');
  await denied(db.query('UPDATE $id SET first_received_at = time::now() + 7d;', { id }), 'readonly');
  // 模拟迁到空表，迁移工具重写通用时间时，独立的首次收件时间仍然保留。
  const [rows] = await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $id;', { id });
  const migrated = { ...rows[0], created_at: firstReceived.add(new Duration('7d')) };
  await db.query('DELETE $id; CREATE $id CONTENT $migrated;', { id, migrated });
  const repeat = await send();
  expect(repeat.status).toBe(202);
  expect(await repeat.json()).toEqual(receipt);
  const [afterReplay] = await db.query<[Array<{ first_received_at: DateTime }>]>(
    'SELECT first_received_at FROM $id;', { id });
  expect(afterReplay[0]?.first_received_at).toEqual(firstReceived);

  const now = new Date(trialExpiresAt(firstReceived).toDate().getTime() + 1);
  expect(await cleanupTrialApplications(automation, { now, deleteExpired: true })).toMatchObject({ deleted: 1, failed: 0 });
  const replayed = await send();
  expect(replayed.status).toBe(202);
  expect(await replayed.json()).toEqual(receipt);
  expect(await db.select(id)).toBeUndefined();
  expect(await feedbackList(db, TRIAL_PROJECT)).toEqual([]);
});

run('两类官网申请不调用模型直接生成草稿，衍生草稿保留通用内容', async () => {
  const { feedbackList } = await import('../src/iteration/inspection.ts');
  const { triageFeedback } = await import('../src/iteration/triage.ts');
  await db.query('UPSERT project:surreal_ck SET name = "官网测试产品";');
  await store.configure(TRIAL_PROJECT, { enabled: true, feedbackOrigins: [trialOrigin] }, 'owner');
  const applications = [
    trialBody(),
    { ...trialBody('/early-access/'), text: '官网试用申请\n机构：合成英文机构\n场景：Private Cloud deployment' },
  ];
  await store.create({
    project: TRIAL_PROJECT, title: '历史申请的合成机构', problem: applications[0]!.text, acceptance: '', priority: 2,
  }, 'owner');
  const receipts = [];
  for (const body of applications) receipts.push(await receiveFeedback(db, TRIAL_PROJECT, trialOrigin, '192.0.2.71', body));

  const requests: Array<{ role: string; content: string }> = [];
  const classify = classifyFeedbackWith(trialModel, magpieFixture(messages => {
    requests.push(...messages);
    return {
      disposition: 'new', category: 'question', reason: '测试机构', title: '测试机构',
      problem: '合成英文机构，Private Cloud deployment', acceptance: '联系 trial@example.invalid', priority: 2,
    };
  }));
  expect((await triageFeedback(await sessionFor('automation'), classify)).linked).toBe(2);
  expect(requests).toHaveLength(0);
  const inbox = await feedbackList(db, TRIAL_PROJECT);
  for (const [index, receipt] of receipts.entries()) {
    const draft = await store.get(`feedback-${receipt.id}`);
    const row = inbox.find(feedback => feedback.id === receipt.id);
    expect(row?.body).toEqual(applications[index]);
    for (const fragment of ['测试机构', '合成英文机构', 'Private Cloud deployment', 'trial@example.invalid']) {
      expect(JSON.stringify(draft)).not.toContain(fragment);
      expect(row?.reason).not.toContain(fragment);
    }
  }
});

run('同一官网页面的普通反馈仍把反馈正文与候选需求交给 Magpie 整理', async () => {
  const { triageFeedback } = await import('../src/iteration/triage.ts');
  await db.query('UPSERT project:surreal_ck SET name = "官网测试产品";');
  await store.configure(TRIAL_PROJECT, { enabled: true, feedbackOrigins: [trialOrigin] }, 'owner');
  const candidate = await store.create({
    project: TRIAL_PROJECT, title: '修复帮助入口', problem: '用户反馈帮助链接无法加载', acceptance: '', priority: 2,
  }, 'owner');
  const feedback = { ...trialBody(), text: '试用页帮助链接无法加载', version: '1.0' };
  const receipt = await receiveFeedback(db, TRIAL_PROJECT, trialOrigin, '192.0.2.73', feedback);
  const requests: unknown[] = [];
  const classify = classifyFeedbackWith(trialModel, magpieFixture(messages => {
    requests.push(JSON.parse(messages.find(message => message.role === 'user')!.content));
    return { disposition: 'existing', category: 'bug', reason: '已有同一问题', requirementId: candidate.id };
  }));
  expect((await triageFeedback(await sessionFor('automation'), classify)).linked).toBe(1);
  expect(requests).toEqual([{
    feedback: { ...feedback, contact: '' },
    candidates: expect.arrayContaining([{ id: candidate.id, title: candidate.title, problem: candidate.problem }]),
  }]);
  expect(await db.select(new RecordId('product_feedback', receipt.id))).toMatchObject({
    requirement: candidate.id, reason: '已有同一问题', state: 'linked',
  });
});

run('历史申请脱敏脚本先只读演练，显式写入后保留业务记录，重复运行零变更', async () => {
  const organization = '合成留存核对事务所';
  const contact = 'redaction-check@example.invalid';
  const body = {
    ...trialBody('/trial/'),
    text: `官网试用申请\n机构：${organization}\n场景：债权人会议`,
    contact: `联系人：合成核对人\n联系方式：${contact}`,
  };
  const source = await seedTrialFeedback(body);
  const generated = new RecordId('product_requirement', `feedback-${source.id}`);
  const linked = new RecordId('product_requirement', 'linked-redaction-fixture');
  const unrelated = new RecordId('product_requirement', 'unrelated-redaction-fixture');
  const approval = new RecordId('requirement_approval', `${generated.id}:1`);
  const plan = new RecordId('requirement_plan', `${generated.id}:1`);
  const execution = new RecordId('requirement_execution', `${generated.id}:1`);
  const task = new RecordId('task', 'redaction-fixture-task');
  const tagged = new RecordId('task', 'redaction-fixture-tagged-task');
  const shared = new RecordId('task', 'redaction-fixture-shared-task');
  const message = new RecordId('outbound_message', 'redaction-fixture-message');
  const planned = new RecordId('planned_message', `${generated.id}:1:0:execute`);
  const style = new RecordId('owner_style_memory', 'redaction-fixture-style');
  const replay = new RecordId('idempotency', 'redaction-fixture-task-replay');
  const text = `保留操作说明。联系${organization}（${contact}），核对债权人会议。保留验收步骤。`;
  const fields = { project: TRIAL_PROJECT, title: organization, problem: text, acceptance: '保留验收步骤。', priority: 2 };
  const snapshot = { requirement: generated.id, revision: 1, actor: '审批测试', content: fields, policy: {} };
  await db.query(`
    UPDATE $source SET requirement = $linked_key, reason = $text;
    CREATE $generated, $linked, $unrelated CONTENT $fields;
    CREATE $approval CONTENT { requirement: $generated_key, revision: 1, actor: '审批测试', snapshot: $snapshot };
    CREATE $plan CONTENT { requirement: $generated_key, revision: 1, approval: $approval, body: $plan_body };
    CREATE $execution CONTENT { requirement: $generated_key, revision: 1, tasks: [$task_key], stage: 'running' };
    CREATE $task CONTENT { title: $text, context: $text, requirement: $text, state: 'done' };
    CREATE $tagged CONTENT { title: $text, state: 'ready', project: $project_id, tag: $linked_tag };
    CREATE $shared CONTENT { title: '修复债权人会议入口', state: 'ready', project: $project_id, tag: $linked_tag };
    CREATE $message CONTENT { task: $task, step: 'execute', role: 'engineering', body: $text, state: 'sent',
      sent_body: $text, translated_text: $text, sent_to: '合成执行者' };
    CREATE $planned CONTENT { requirement: $generated_key, revision: 1, index: 0, step: 'execute', body: $text, hold: true };
    CREATE $style CONTENT { task: $task, before_body: $text, after_body: $text };
    CREATE $replay CONTENT { result: (SELECT * FROM ONLY $task), payload_digest: '原业务摘要' };`, {
    source, generated, linked, unrelated, linked_key: linked.id, generated_key: generated.id,
    fields: { ...fields, state: 'paused', revision: 1 }, text, approval, plan, snapshot: JSON.stringify(snapshot),
    plan_body: JSON.stringify({ steps: [{ title: fields.title, context: text, acceptance: fields.acceptance }] }),
    execution, task, task_key: task.id, tagged, shared, project_id: new RecordId('project', TRIAL_PROJECT),
    linked_tag: `requirement:${linked.id}`,
    message, planned, style, replay,
  });
  const tables = [source, generated, linked, unrelated, approval, plan, execution, task, tagged, shared, message, planned, style, replay];
  const rows = async () => (await db.query<[Array<Record<string, unknown>>]>('SELECT * FROM $ids;', { ids: tables }))[0];
  const before = await rows();
  const ownerCredentials = join(dir, 'redaction-writer.json');
  const viewerCredentials = join(dir, 'redaction-reader.json');
  await db.query(`
    DEFINE USER fixture_redactor ON DATABASE PASSWORD 'isolated-redaction-fixture' ROLES OWNER;
    DEFINE USER fixture_reader ON DATABASE PASSWORD 'isolated-redaction-fixture' ROLES VIEWER;`);
  writeFileSync(ownerCredentials, JSON.stringify({ username: 'fixture_redactor', password: 'isolated-redaction-fixture' }), { mode: 0o600 });
  writeFileSync(viewerCredentials, JSON.stringify({ username: 'fixture_reader', password: 'isolated-redaction-fixture' }), { mode: 0o600 });
  const script = async (apply = false) => {
    const proc = Bun.spawn([process.execPath, '--no-env-file', 'scripts/redact-trial-application-derivatives.ts',
      '--url', endpoint, '--namespace', 'iteration', '--database', 'fixture',
      '--credentials', apply ? ownerCredentials : viewerCredentials, ...(apply ? ['--apply'] : [])],
    { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' });
    const [code, output, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    for (const value of [organization, contact, String(generated.id), String(task.id)]) expect(output).not.toContain(value);
    return JSON.parse(output);
  };
  const counts = {
    product_feedback: 1, product_requirement: 2, requirement_approval: 1, requirement_plan: 1, task: 2,
    planned_message: 1, outbound_message: 1, owner_style_memory: 1, idempotency: 1,
  };
  expect(await script()).toMatchObject({ matched: counts, updated: 0, failed: 0 });
  expect(await rows()).toEqual(before);
  expect(await script(true)).toMatchObject({ matched: counts, updated: 11, failed: 0 });
  const after = await rows();
  const find = (id: RecordId) => after.find(row => String(row.id) === String(id));
  expect(after).toHaveLength(before.length);
  expect(find(source)?.body).toBe(JSON.stringify(body));
  expect(find(unrelated)).toEqual(before.find(row => String(row.id) === String(unrelated)));
  expect(find(shared)).toEqual(before.find(row => String(row.id) === String(shared)));
  expect(find(approval)).toMatchObject({ revision: 1, actor: '审批测试' });
  expect(find(plan)).toMatchObject({ approval, revision: 1 });
  expect(find(task)).toMatchObject({ state: 'done' });
  expect(find(message)).toMatchObject({ state: 'sent', sent_to: '合成执行者' });
  expect(find(planned)).toMatchObject({ hold: true });
  expect(find(replay)).toMatchObject({ payload_digest: '原业务摘要' });
  for (const id of [generated, linked, approval, plan, task, tagged, message, planned, style, replay]) {
    const content = JSON.stringify(find(id));
    expect(content).not.toContain(organization);
    expect(content).not.toContain(contact);
    expect(content).not.toContain('债权人会议');
    if (!id.equals(tagged)) expect(content).toContain('保留');
    expect(content).toContain('官网申请信息已脱敏');
  }
  expect(await script(true)).toMatchObject({
    matched: Object.fromEntries(Object.keys(counts).map(table => [table, 0])), updated: 0, failed: 0,
  });
  expect(await rows()).toEqual(after);
});
