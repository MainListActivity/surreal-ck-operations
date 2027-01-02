// A fresh in-process, loopback-only projection for the actual built owner UI.
// No company records, account, signed links, screenshots of the shell or network logs.
import {createHash} from 'node:crypto';
import {lstat,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {ciRecipient,writeSealed} from './stage3a-sealed-proof.js';
export const seat='thread_ci.fixture:3A', stamp='2026-12-30T02:05:00Z';
const hash=text=>createHash('sha256').update(text).digest('hex');
const markers={
  global:'合成全局：先写验收条件。', changed:'合成全局：用真实结果验收。',
  scene:'合成迭代场景：记录发布版本。', project:'合成项目：保存独立回执。',
  conflict:'合成项目：先对照新版本。', other:'合成项目：另一窗口已更新。',
  baseProject:'合成项目：原始默认。',execGlobal:'合成执行者默认规范。',execChanged:'合成执行者：领单核验后交卷。',execProject:'合成执行者项目规范。',
};
export function chromiumFixture(reportId,taskId) {
  const defaults={global:markers.global,scenes:{},projects:{fixture:markers.baseProject},executor:{global:markers.execGlobal,projects:{fixture:markers.execProject}}}, current=structuredClone(defaults);
  let version=0;
  const projectIds=['fixture','fixture-b'];
  const projection=(scope='company.self_upgrade',ids=[],identity='coordinator')=>{
    const layers=identity==='executor'?current.executor:current;
    const md=[layers.global,layers.scenes?.[scope],...[...new Set(ids)].sort().map(p=>layers.projects[p])].filter(Boolean).join('\n\n');
    return {version,hash:hash(md).slice(0,16),updatedAt:version?stamp:null,updatedBy:version?'synthetic-owner':null,current,defaults,projectIds,
      preview:{playbookMarkdown:md,playbookVersion:version,playbookHash:hash(md).slice(0,16)}};
  };
  const ok=r=>Response.json({ok:true,result:r});
  const tasks=[
    {taskId,title:'合成协调任务：核对发布',state:'done',project:'fixture',coordinatorSub:'coord-fixture',coordinatorId:seat,clientKind:'codex',version:3,updatedAt:stamp,hasReport:false},
    {taskId:'fixture-older-task',title:'合成历史任务',state:'done',project:'fixture',coordinatorSub:'coord-fixture',version:1,updatedAt:stamp,hasReport:false},
  ];
  const reports=[{reportId,date:'2026-12-30',title:'合成席位日报',reportMarkdown:'合成正文独有标记',taskIds:[],version:2,updatedAt:stamp,taskCount:0,coordinatorId:seat,coordinatorSub:'coord-fixture'},
    {reportId:'report-older-fixture',date:'2026-12-29',title:'合成历史日报',reportMarkdown:'合成历史记录',taskIds:[],version:1,updatedAt:stamp,taskCount:0,coordinatorSub:'coord-fixture'}];
  const day={date:'2027-01-02',windowStart:'2027-01-02T08:00:00.000Z',windowEnd:'2027-01-03T08:00:00.000Z'};
  const moment='2027-01-03T07:15:20Z';
  reports.push({...day,reportKind:'tenant',reportId:'tenant-day',title:'合成全公司日报',version:2,generatedAt:day.windowEnd,
    updatedAt:'2027-01-03T08:11:12Z',windowHours:24,
    reportMarkdown:['## 项目：fixture','工程事件 **'+moment+'**','<b data-report-probe>原样文字</b>',
      '`'+moment+'` · [固定地址](https://example.invalid/'+moment+')','## 项目：fixture-b','第二项目正文'].join('\n'),
    projects:projectIds,stats:{done:1,owner_cancel:1,awaiting_reply:2},stateCounts:{done:1,cancelled:1},taskCount:2,taskIds:[taskId,'fixture-older-task'],
    byProject:[{project:'fixture',stats:{done:1,owner_cancel:0,awaiting_reply:1},stateCounts:{done:1},taskIds:[taskId]},
      {project:'fixture-b',stats:{done:0,owner_cancel:1,awaiting_reply:1},stateCounts:{cancelled:1},taskIds:['fixture-older-task']}],
    tasks:[{taskId,project:'fixture',title:'日报中的验收任务',state:'done',version:3,latestAction:'accept',latestAt:moment},
      {taskId:'fixture-older-task',project:'fixture-b',title:'日报中的取消任务',state:'done',resolution:'cancelled',latestAction:'owner_cancel',latestAt:moment}]});
  return function project(command,input){
    if(command==='mcp.daily_report.request'){
      if(typeof input.requestKey!=='string'||Object.keys(input).length!==1)return new Response('unexpected fixture args',{status:400});
      return ok({...day,status:'quiet'});
    }
    if(command==='mcp.playbook.get')return ok(projection(input.scope,input.projects,input.identity));
    if(command==='mcp.playbook.set'){
      if(input.expectedVersion!==version)return Response.json({ok:false,error:{code:'conflict',message:'synthetic revision conflict'}},{status:409});
      if(!input.requestKey||!(input.value===null||Object.values(markers).includes(input.value)))return new Response('invalid fixture',{status:400});
      const node=input.identity==='executor'?current.executor:current,base=input.identity==='executor'?defaults.executor:defaults;
      if(input.layer==='global')node.global=input.value??base.global;
      else if(input.layer==='scene'||input.layer==='project'){
        const field=input.layer==='scene'?'scenes':'projects';
        const allowed=input.layer==='scene'?['company.self_upgrade','product.iterate','product.ops']:projectIds;
        if(!allowed.includes(input.key))return new Response('invalid fixture key',{status:400});
        if(!node[field])return new Response('invalid fixture layer',{status:400});
        if(input.value===null&&!Object.hasOwn(base[field],input.key))delete node[field][input.key];
        else node[field][input.key]=input.value??base[field][input.key];
      }else return new Response('invalid fixture layer',{status:400});
      version++;return ok(projection(input.scope,input.projects,input.identity));
    }
    if(command==='mcp.coordination.list'){
      const rows=tasks.filter(t=>(!input.taskId||t.taskId===input.taskId)&&(!input.coordinatorId||(t.coordinatorId??'default')===input.coordinatorId));
      return ok({tasks:rows,counts:{all:rows.length,done:rows.length,open:0,blocked:0,awaiting_reply:0,queued:0,claimed:0}});
    }
    if(command==='mcp.session_roster.list')return ok({sessions:[{sessionId:'cloud:ui-history-fixture'}]});
    if(command==='mcp.session_roster.history'&&input.sessionId==='cloud:ui-history-fixture'){
      const row={eventKey:'fixture:0000000002',taskId,project:'fixture',taskTitle:'会话指令样本',coordinatorId:seat,coordinatorSub:'fixture-coord',action:'dispatch',at:stamp,messageLength:20,messagePreview:'合成指令摘要',hasFullMessage:true};
      if(input.eventKey===row.eventKey)return ok({event:{...row,message:'只在展开后显示的合成正文 <img src=x onerror=unsafe>'}});
      if(input.cursor==='fixture-page-2')return ok({events:[{...row,eventKey:'fixture:0000000001',messagePreview:'第二页合成指令'}],nextCursor:null});
      return ok({events:[row],nextCursor:'fixture-page-2'});
    }
    if(command==='mcp.coordination.audit')return ok({events:[]});
    if(command==='mcp.daily_report.list'){
      if(input.action==='get')return ok({report:reports.find(r=>r.reportId===input.reportId),revisions:[]});
      if(input.action==='requests')return ok({pendingRequests:[],pendingCount:0,coordinators:[]});
      if(input.action==='list')return ok({reports});
    }
    return new Response('unknown fixture projection',{status:404});
  };
}
const proofFiles={
  'playbook-saved.png':['.pb-page',markers.project,'全局、场景、项目分别保存；刷新回显；展示本地时间和拼装全文'],
  'playbook-restored.png':['.pb-page',markers.baseProject,'版本冲突保留草稿；确认仅恢复项目层；刷新回显'],
  'seat-filter.png':['.ct-page','合成协调任务：核对发布','列表按完整协调席位过滤；仅剩目标行'],
  'seat-detail.png':['.ct-summary','thread_ci.fixture:3A','打开过滤后的任务详情；席位ID、客户端和本地时间'],
  'daily-seat.png':['.dr-summary','thread_ci.fixture:3A','打开日报详情；核验归属席位'],
};
export async function checkPlaybookBrowser({expect,wd,sid,waitFor,script,nav,origin,untilText,reportId,taskId,projected}) {
  const elKey='element-6066-11e4-a52e-4f735466cecf';
  const element=async selector=>(await wd('POST',sid+'/element',{using:'css selector',value:selector}))[elKey];
  const clickElement=id=>wd('POST',sid+'/element/'+id+'/click',{});
  const click=async selector=>clickElement(await element(selector));
  const clickText=async(text,tag='button')=>{
    const found=await wd('POST',sid+'/execute/sync',{script:'return [...document.querySelectorAll(arguments[1])].find(e=>e.textContent.trim()===arguments[0]&&!e.disabled)',args:[text,tag]});
    expect(Boolean(found?.[elKey])).toBe(true);
    await clickElement(found[elKey]);
  };
  const field='textarea[aria-label="规范正文"]';
  const readValue=selector=>script('return document.querySelector('+JSON.stringify(selector)+')?.value');
  const waitValue=(sel,value)=>waitFor(async()=>await readValue(sel)===value,'editor value');
  const type=async(selector,text)=>{
    const id=await element(selector);
    await wd('POST',sid+'/element/'+id+'/clear',{});
    await wd('POST',sid+'/element/'+id+'/value',{text,value:Array.from(text)});
  };
  const receipt=v=>untilText('版本 v'+v);
  const save=async(value,v)=>{
    await type(field,value);
    await waitFor(()=>script('return document.querySelector(".pb-markdown")?.innerText.includes('+JSON.stringify(value)+')'),'live draft preview');
    await clickText('保存本层');await receipt(v);
  };
  let total=0;
  const recipient=await ciRecipient(), images=new Map();
  // CI never writes plaintext PNG or tar; only this task's pinned recipient
  // can receive a sealed artifact. Local PNG output is explicitly opt-in.
  const sink=process.env.SCK_PRIVATE_UI_PROOF_DIR;
  const write=Boolean(sink)&&!process.env.GITHUB_ACTIONS&&!process.env.CI;
  if(write){
    if(!isAbsolute(sink))throw new Error('证据目录必须是预先建立的私有绝对路径');
    const dir=await lstat(sink);
    if(!dir.isDirectory()||dir.isSymbolicLink()||(dir.mode&0o077)!==0||dir.uid!==process.getuid())
      throw new Error('证据目录须归属当前测试进程且仅所有者可访问');
  }
  const capture=async(name)=>{
    const [selector,marker,action]=proofFiles[name];
    const verdict=await wd('POST',sid+'/execute/sync',{script:`
      const e=document.querySelector(arguments[0]); if(!e || location.origin!==arguments[2] || location.search ||
        e.querySelector('iframe,img,canvas,input[type=password]'))return false;
      const text=e.innerText+' '+[...e.querySelectorAll('input,textarea')].map(x=>x.value).join(' ');
      return text.includes(arguments[1])&&!/(?:https?:\\/\\/|wss?:\\/\\/|bearer\\s+|eyJ[A-Za-z0-9_-]+\\.|access_token=|X-Amz-|BEGIN [A-Z ]*PRIVATE KEY)/i.test(text);`,
      args:[selector,marker,origin]});
    expect(verdict).toBe(true);
    const png=Buffer.from(await wd('GET',sid+'/element/'+await element(selector)+'/screenshot'),'base64');
    expect(png.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.length).toBeGreaterThan(1000);expect(png.length).toBeLessThanOrEqual(2*1024*1024);
    total+=png.length;expect(total).toBeLessThanOrEqual(10*1024*1024);
    if(recipient)images.set(name,png);
    if(write)await writeFile(join(sink,name),png,{flag:'wx',mode:0o600});
    console.info('stage3a synthetic Chromium | '+name+' | '+action+' | bytes='+png.length+' sha256='+hash(png));
  };
  await wd('POST',sid+'/goog/cdp/execute',{cmd:'Emulation.setTimezoneOverride',params:{timezoneId:'America/New_York'}});
  await nav(origin+'/#coord-tasks');await untilText('合成历史任务');
  expect(await script('return document.querySelectorAll(".ct-task-card").length')).toBe(2);
  expect(await script('return document.querySelector(".ct-list").innerText.includes("default")')).toBe(true);
  await type('input[placeholder="完整会话 ID 或 default"]',seat);await clickText('筛选');
  await waitFor(()=>script('return document.querySelectorAll(".ct-task-card").length===1&&document.querySelector(".ct-task-card .ct-seat code")?.textContent==="'+seat+'"'),'seat filter');
  expect(projected.some(([k,i])=>k==='mcp.coordination.list'&&i.coordinatorId===seat)).toBe(true);
  await capture('seat-filter.png');await click('.ct-card-foot a');await untilText(taskId);
  expect(await script('return document.querySelector(".ct-summary .ct-seat").innerText.includes("Codex")')).toBe(true);
  await untilText('2026-12-29 21:05');await capture('seat-detail.png');
  await clickText('返回列表','a');await untilText('合成协调任务：核对发布');await clickText('协调规范','a');await waitValue(field,markers.global);
  await save(markers.changed,1);
  await clickText('按场景');
  await click('.pb-preview select option[value="product.iterate"]');await waitFor(()=>script('return document.querySelector(".pb-preview select").value==="product.iterate"'),'preview scene');
  await save(markers.scene,2);
  await clickText('按项目');await waitValue(field,markers.baseProject);
  await save(markers.project,3);
  await wd('POST',sid+'/refresh',{});await waitValue(field,markers.project);
  const stitched=[markers.changed,markers.scene,markers.project].join('\n\n');
  expect(await script('return document.querySelector(".pb-markdown").textContent')).toBe(stitched);
  await untilText(hash(stitched).slice(0,16));await untilText('2026-12-29 21:05');await untilText('America/New_York');
  await capture('playbook-saved.png');
  // Genuine optimistic-write race: two independent editor windows retain v3.
  const first=await wd('GET',sid+'/window'), hashRoute=await script('return location.hash');
  const {handle:other}=await wd('POST',sid+'/window/new',{type:'tab'});
  await wd('POST',sid+'/window',{handle:other});await nav(origin+'/'+hashRoute);await waitValue(field,markers.project);
  await save(markers.other,4);
  await wd('DELETE',sid+'/window');await wd('POST',sid+'/window',{handle:first});
  await type(field,markers.conflict);await clickText('保存本层');await untilText('版本冲突');
  await waitValue(field,markers.conflict);expect(await script('return [...document.querySelectorAll("button")].find(x=>x.textContent==="保存本层").disabled')).toBe(true);
  await clickText('读取最新版本并保留草稿');await receipt(4);await waitValue(field,markers.conflict);
  await clickText('保存本层');await receipt(5);await clickText('恢复此层默认');await clickText('确认恢复默认');await receipt(6);
  await wd('POST',sid+'/refresh',{});await waitValue(field,markers.baseProject);
  expect(await script('return document.querySelector(".pb-markdown").textContent')).toBe([markers.changed,markers.scene,markers.baseProject].join('\n\n'));
  await capture('playbook-restored.png');
  expect(projected.filter(([k])=>k==='mcp.playbook.set').map(([,i])=>[i.layer,i.key,i.expectedVersion,i.value])).toEqual([
    ['global',undefined,0,markers.changed],['scene','product.iterate',1,markers.scene],['project','fixture',2,markers.project],
    ['project','fixture',3,markers.other],['project','fixture',3,markers.conflict],['project','fixture',4,markers.conflict],['project','fixture',5,null],
  ]);
  await clickText('执行者');await waitValue(field,markers.execProject);
  expect(await script('return [...document.querySelectorAll(".pb-panel button")].some(b=>b.textContent==="按场景")')).toBe(false);
  await clickText('全局规范');await waitValue(field,markers.execGlobal);await save(markers.execChanged,7);
  await wd('POST',sid+'/refresh',{});await waitValue(field,markers.execChanged);
  expect(projected.some(([k,i])=>k==='mcp.playbook.set'&&i.identity==='executor'&&i.value===markers.execChanged)).toBe(true);
  await clickText('协调者');await waitValue(field,markers.changed);
  await nav(origin+'/#daily-reports');await untilText('合成历史日报');
  expect(await script('return [...document.querySelectorAll(".dr-card .ct-seat code")].map(e=>e.textContent)')).toEqual([seat,'default']);
  await click('.dr-card a');await untilText('合成正文独有标记');await capture('daily-seat.png');
  expect(await script('return location.hash')).toBe('#daily-reports/'+reportId);
  try{await writeSealed(images,recipient);}finally{for(const png of images.values())png.fill(0);images.clear();}
}
