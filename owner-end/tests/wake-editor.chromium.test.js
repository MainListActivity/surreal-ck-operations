// Test the real sendEgoExecutorWake entry point, two real child processes and a real Chrome DOM.
// Only a fresh synthetic ProseMirror-shaped contenteditable and disposable local credentials.
// No external network targets, saved browser profiles, ChatGPT or live Ego sessions used.
import { expect, test } from 'bun:test';
import { createPublicKey, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendEgoExecutorWake } from '../../src/runner/executor-wake.ts';

const live=process.env.SCK_UI_CHROMIUM==='1'||(process.env.GITHUB_ACTIONS==='true'&&process.env.RUNNER_OS==='Linux');
(live?test:test.skip)('v182 真实 Chromium：ProseMirror 形态输入框的尾换行/零宽、空 fill 回退和焦点漂移，独立第二次归还 Space',async()=>{
 const old=process.env.SCK_EGO_BROWSER_BIN,dir=mkdtempSync(join(tmpdir(),'sck-wake-editor-browser-'));
 let driver,server,sid='',base='';
 const title='WAKE 182 synthetic',taskId='00000000-0000-4000-8000-000000000182',project='wake_qa',version=3;
 const fixed='【公司MCP自动唤醒】任务 '+taskId+'（v3，项目 wake_qa）已有新的协同指令，请立即调用 work_next(claim=true) 领取并执行。';
 async function wd(method,uri,args){const r=await fetch(base+uri,{method,headers:{'content-type':'application/json'},body:args===undefined?undefined:JSON.stringify(args)});
  const {value}=await r.json();if(!r.ok||value?.error)throw Error('fixture WebDriver '+method+' '+value?.error);return value}
 try{
  const fp=join(dir,'cert.pem'),kp=join(dir,'key.pem');
  const cert=Bun.spawnSync(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=wake-fixture.test','-addext','subjectAltName=DNS:wake-fixture.test','-keyout',kp,'-out',fp],{stdout:'ignore',stderr:'ignore'});
  expect(cert.exitCode).toBe(0);
  const spki=createHash('sha256').update(createPublicKey(readFileSync(fp)).export({type:'spki',format:'der'})).digest('base64');
  server=Bun.serve({hostname:'127.0.0.1',port:0,tls:{cert:Bun.file(fp),key:Bun.file(kp)},fetch(req){
   const mode=new URL(req.url).pathname.slice(1);
   if(!['suffix','noop','throw','focus','draft'].includes(mode))return new Response(null,{status:404});
   const html='<!doctype html><title>'+title+'</title><main><div id="prompt-textarea" class="ProseMirror" contenteditable="true" style="min-height:50px;border:1px solid"></div><textarea id="other"></textarea><button data-testid="send-button">Send</button></main><script>'+
   `const e=document.querySelector('#prompt-textarea'),o=document.querySelector('#other'),mode=${JSON.stringify(mode)};window.sends=[];window.inputs=0;
     if(mode==='draft') e.textContent='private synthetic draft';
     e.onfocus=()=>{if(mode==='focus')o.focus()};
     e.addEventListener('input',ev=>{if(ev.isTrusted)++window.inputs;if(!e.textContent)return;
       const p=document.createElement('p');p.textContent=e.textContent;e.replaceChildren(p,document.createTextNode('\\u200b\\r\\n'));});
     document.querySelector('button').onclick=()=>{window.sends.push(e.textContent);e.replaceChildren()};
   </script>`;
   return new Response(html,{headers:{'content-type':'text/html;charset=utf-8','cache-control':'no-store'}});
  }});
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const port=probe.port;probe.stop(true);
  base='http://127.0.0.1:'+port;
  const executable=Bun.which('chromedriver');if(!executable)throw Error('missing chromedriver');
  driver=Bun.spawn([executable,'--port='+port,'--allowed-ips=127.0.0.1'],{stdout:'ignore',stderr:'ignore'});
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/status')).ok){ready=true;break}}catch{}await Bun.sleep(50)}expect(ready).toBe(true);
  const args=['--headless=new','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--no-proxy-server',
   '--host-resolver-rules=MAP wake-fixture.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--ignore-certificate-errors-spki-list='+spki];
  const opts={...(process.env.SCK_UI_CHROME_BINARY&&process.env.GITHUB_ACTIONS!=='true'?{binary:process.env.SCK_UI_CHROME_BINARY}:{}),args};
  const cap=await wd('POST','/session',{capabilities:{alwaysMatch:{browserName:'chrome','goog:chromeOptions':opts}}});sid='/session/'+cap.sessionId;
  const origin='https://wake-fixture.test:'+server.port;
  const channel={kind:'runner_web_bridge',runnerId:'native:qa-wake',adapter:'ego_browser',spaceName:'QA synthetic',tabTitleIncludes:title,urlPrefix:origin+'/'};
  const child=join(dir,'fake-ego');writeFileSync(child,'#!/usr/bin/env node\n'+readFileSync(join(import.meta.dir,'fixtures','wake-editor-driver.cjs'),'utf8'),{mode:0o700});
  process.env.SCK_EGO_BROWSER_BIN=child;
  for(const scenario of ['suffix','noop','throw','focus','draft']){
   writeFileSync(join(dir,'fixture.json'),JSON.stringify({base,sid,title,scenario}));writeFileSync(join(dir,'owned'),'user');writeFileSync(join(dir,'trace'),'');
   await wd('POST',sid+'/url',{url:origin+'/'+scenario});
   const r=await sendEgoExecutorWake(channel,{taskId,project,version,expiresAt:new Date(Date.now()+15000).toISOString()});
   const actual=await wd('POST',sid+'/execute/sync',{script:'return {sends:window.sends,inputs:window.inputs,other:document.querySelector("#other").value,draft:document.querySelector("#prompt-textarea").textContent}',args:[]});
   const log=readFileSync(join(dir,'trace'),'utf8').trim().split('\n');
   expect(log.at(-1)).toBe('finish-empty');expect(readFileSync(join(dir,'owned'),'utf8')).toBe('user');
   if(scenario==='draft'||scenario==='focus'){
    expect(r.status).not.toBe('sent');expect(actual.sends).toEqual([]);expect(actual.other).toBe('');
    if(scenario==='draft')expect(actual.draft).toBe('private synthetic draft');
   }else{
    expect(r.status).toBe('sent');expect(actual.inputs).toBe(1);
    expect(actual.sends).toEqual([fixed+'\u200b\r\n']);expect(log.filter(x=>x==='send').length).toBe(1);
    expect(log.includes('insert')).toBe(scenario!=='suffix');
   }
   console.log('wake182 chromium | '+JSON.stringify({browser:cap.capabilities?.browserVersion,scenario,status:r.status,input:actual.inputs,sends:actual.sends.length,release:log.at(-1)}));
  }
 }finally{
  if(old===undefined)delete process.env.SCK_EGO_BROWSER_BIN;else process.env.SCK_EGO_BROWSER_BIN=old;
  if(sid)await wd('DELETE',sid).catch(()=>undefined);if(driver){driver.kill();await driver.exited}server?.stop(true);rmSync(dir,{recursive:true,force:true});
 }
},75000);
