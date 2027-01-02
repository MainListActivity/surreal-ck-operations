// Real browser integration, never a production credential. GitHub's Linux image
// supplies Chrome and WebDriver; locally opt in with SCK_UI_CHROMIUM=1.
import { expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { jwtVerify, SignJWT } from 'jose';
import { checkTenantDailyBrowser } from './fixtures/tenant-daily-chromium.js';
import { chromiumFixture, checkPlaybookBrowser } from './fixtures/playbook-chromium.js';

const live = process.env.SCK_UI_CHROMIUM === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_OS === 'Linux');
const root = resolve(import.meta.dir, '..');
const cspFromHeader = (await Bun.file(resolve(root,'public/_headers')).text()).match(/^  Content-Security-Policy: (.*)$/m)?.[1];
const probeJs = `window.__loginSeen=false;window.__cspViolations=[];
window.addEventListener('securitypolicyviolation', e=>window.__cspViolations.push(e.effectiveDirective));
const check=()=>{if([...document.querySelectorAll("button")].some(x=>x.textContent.includes("用 ma_hono 账号登录")))window.__loginSeen=true};
new MutationObserver(records=>{check();for(const r of records)for(const n of r.addedNodes)if(n.textContent?.includes("用 ma_hono 账号登录"))window.__loginSeen=true}).observe(document.documentElement,{childList:true,subtree:true,characterData:true});`;

(live ? test : test.skip)('真实 Chromium：冷 PKCE 回跳、关旧标签后持久会话直达、双标签无 WebLocks 静默旋转、全标签退出；3A 规范保存/刷新/CAS/恢复、席位过滤详情与日报截图', async () => {
  const driver = Bun.which('chromedriver');
  if (!driver) throw Error('此验收需要 GitHub Linux 镜像中的 chromedriver');
  const build = Bun.spawn([process.execPath, '--no-env-file', 'scripts/build-ui.ts'], { cwd:root, stdout:'ignore', stderr:'inherit' });
  expect(await build.exited).toBe(0);
  const reportId='report-e2e-2026', taskId='task-e2e-2026', secret=randomBytes(32);
  const projectFixture=chromiumFixture(reportId,taskId);
  let origin, authorizations=0, exchanges=0, meChecks=0, refreshes=0;
  const challenges=new Map(), projected=[];
  const ok=result=>Response.json({ok:true,result});
  const granted=new Map(), refreshGrants=new Set();
  const srv=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    const {pathname:p,searchParams:q}=new URL(req.url);
    if(p==='/api/config')return Response.json({issuer:origin+'/fixture',clientId:'e2e-owner',authorizeUrl:origin+'/fixture/authorize',tokenUrl:origin+'/fixture/token',audience:'fixture-owner'});
    if(p==='/fixture/authorize'){
      const c=q.get('code_challenge'),state=q.get('state'),red=q.get('redirect_uri');
      if(!c||!state||red!==origin+'/auth/callback'||q.get('code_challenge_method')!=='S256')return new Response('bad fixture request',{status:400});
      const code=crypto.randomUUID();challenges.set(code,c);authorizations++;
      return Response.redirect(red+'?'+new URLSearchParams({code,state}),302);
    }
    if(p==='/fixture/token'){
      const form=new URLSearchParams(await req.text()), code=form.get('code'),c=challenges.get(code);challenges.delete(code);
      if(form.get('grant_type')==='refresh_token'){
        const r=form.get('refresh_token');
        if(!refreshGrants.delete(r))return Response.json({error:'invalid_grant'},{status:400});
        refreshes++;await Bun.sleep(900);
      }else{
        if(!c||form.get('grant_type')!=='authorization_code'||form.get('redirect_uri')!==origin+'/auth/callback'||
          createHash('sha256').update(form.get('code_verifier')??'').digest('base64url')!==c)return new Response('invalid fixture grant',{status:400});
        exchanges++;
      }
      const exp=Math.floor(Date.now()/1000)+600,sub='synthetic-local-owner';
      const access=await new SignJWT({sub,ac:'owner',rl:['Owner']}).setProtectedHeader({alg:'HS256'}).setIssuer(origin).setAudience('fixture-owner').setExpirationTime(exp).sign(secret);
      granted.set(access,{sub,exp,roles:['Owner']});
      const refresh_token=crypto.randomUUID();refreshGrants.add(refresh_token);
      return Response.json({access_token:access,token_type:'Bearer',expires_in:600,refresh_token});
    }
    if(p==='/api/me'||p==='/api/cmd'){
      const access=(req.headers.get('authorization')??'').replace(/^Bearer /,'');
      const me=granted.get(access); if(!me)return new Response('unauthorized',{status:401});
      try{ await jwtVerify(access,secret,{algorithms:['HS256'],issuer:origin,audience:'fixture-owner'}); }catch{return new Response('unauthorized',{status:401});}
      if(p==='/api/me'){meChecks++;return ok(me);}
      const {command,input}=await req.json();projected.push([command,input]);
      return projectFixture(command,input);
    }
    if(p==='/fixture/probe.js')return new Response(probeJs,{headers:{'Content-Type':'application/javascript'}});
    if(p==='/fixture/blank')return new Response('<!doctype html><title>fixture</title>',{headers:{'Content-Type':'text/html'}});
    if(p==='/'||p==='/auth/callback'){
      const html=await Bun.file(resolve(root,'public/index.html')).text();
      if(!cspFromHeader)throw Error('production CSP header missing');
      const probe='<script src="/fixture/probe.js"></script>';
      return new Response(html.replace('</head>',probe+'</head>'),{headers:{'Content-Type':'text/html','Content-Security-Policy':cspFromHeader}});
    }
    if(/^\/(?:app\.(?:js|css)|chunks\/[a-zA-Z0-9_-]+\.js)$/.test(p))return new Response(Bun.file(resolve(root,'public','.'+p)));
    return new Response('not found',{status:404});
  }});
  origin=srv.url.origin;
  const portProbe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
  const port=portProbe.port;portProbe.stop(true);
  const base='http://127.0.0.1:'+port;
  const proc=Bun.spawn([driver,'--port='+port,'--allowed-ips=127.0.0.1'],{stdout:'ignore',stderr:'ignore'});
  let sid='';
  async function wd(method,path,payload){
    const r=await fetch(base+path,{method,headers:{'content-type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload)}), v=(await r.json()).value;
    if(!r.ok||v?.error)throw Error('WebDriver '+method+' '+path.split('/').pop()+' '+r.status+' '+(v?.error??''));
    return v;
  }
  async function waitFor(check,what){
    const end=Date.now()+14000;
    while(Date.now()<end){if(await check())return;await Bun.sleep(70);}
    throw Error('Chromium timed out at '+what);
  }
  try{
    await waitFor(async()=>{try{return(await fetch(base+'/status')).ok;}catch{return false;}},'driver startup');
    const cap=await wd('POST','/session',{capabilities:{alwaysMatch:{browserName:'chrome','goog:chromeOptions':{...(process.env.SCK_UI_CHROME_BINARY&&process.env.GITHUB_ACTIONS!=='true'?{binary:process.env.SCK_UI_CHROME_BINARY}:{}),args:['--headless=new','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--window-size=1400,1050']}}}});
    sid='/session/'+cap.sessionId;
    const script=s=>wd('POST',sid+'/execute/sync',{script:s,args:[]});
    const nav=url=>wd('POST',sid+'/url',{url});
    const untilText=t=>waitFor(()=>script('return document.body.innerText.includes('+JSON.stringify(t)+')'),'UI text '+t);
    const first=await wd('GET',sid+'/window');
    const daily='#daily-reports/'+reportId+'?version=2';
    await nav(origin+'/'+daily); await untilText('登录后将直接打开目标页面');
    await script('document.querySelector("button.primary").click()'); await untilText('合成正文独有标记');
    expect(await script('return [location.pathname,location.search,location.hash]')).toEqual(['/','',daily]);
    expect([authorizations,exchanges]).toEqual([1,1]);
    const newTab=async target=>{
      const {handle}=await wd('POST',sid+'/window/new',{type:'tab'});
      await wd('POST',sid+'/window',{handle}); await nav(origin+'/'+target);
      return handle;
    };
    // Close the only authenticated tab. A truly independent about:blank tab
    // remains so WebDriver's browser session itself survives.
    const {handle:blank}=await wd('POST',sid+'/window/new',{type:'tab'});
    await wd('POST',sid+'/window',{handle:first});
    await wd('DELETE',sid+'/window');
    await wd('POST',sid+'/window',{handle:blank});
    await nav(origin+'/'+daily); const dailyTab=blank; await untilText('合成正文独有标记');
    expect(await script('return location.hash')).toBe(daily);
    expect(await script('return window.__loginSeen')).toBe(false);
    expect(await script('return window.__cspViolations')).toEqual([]);
    expect(await script('return Boolean(JSON.parse(localStorage.getItem("sck.owner.session")).refreshToken)')).toBe(true);
    const task='#coordination-tasks/'+taskId, taskTab=await newTab(task);await untilText(taskId);
    expect(await script('return document.querySelector(".ct-task-id code")?.textContent')).toBe(taskId);
    expect(await script('return location.hash')).toBe(task);
    expect(await script('return window.__loginSeen')).toBe(false);
    expect(await script('return window.__cspViolations')).toEqual([]);
    expect([authorizations,exchanges,meChecks]).toEqual([1,1,0]);
    expect(projected.some(([k,i])=>k==='mcp.daily_report.list'&&i.action==='list')).toBe(false);
    await checkPlaybookBrowser({expect,wd,sid,waitFor,script,nav,origin,untilText,reportId,taskId,projected});
    await checkTenantDailyBrowser({expect,wd,sid,waitFor,script,nav,origin,untilText,taskId,projected});
    await nav(origin+'/#coordination-tasks');
    await untilText('执行会话指令历史');
    await script(`document.querySelector('a[href*="view=session-history"]').click()`);
    await untilText('查询历史');
    await nav(origin+'/#coordination-tasks?view=session-history&sessionId=cloud%3Aui-history-fixture');
    await untilText('合成指令摘要');
    expect(await script('return document.body.innerText.includes("只在展开后显示")')).toBe(false);
    await script(`document.querySelector('.ct-history-row button[aria-expanded="false"]').click()`);
    await untilText('只在展开后显示的合成正文');
    expect(await script('return document.querySelectorAll(".ct-history-text img").length')).toBe(0);
    await script('document.querySelector(".ct-more button").click()');
    await untilText('第二页合成指令');
    expect(await script('return document.querySelectorAll(".ct-history-row").length')).toBe(2);
    expect(await script('return window.__cspViolations')).toEqual([]);
    // Expired local access metadata must renew silently, without the login card.
    // Create two independent tabs, disable WebLocks in those tabs before app
    // boot, and overlap refresh requests. The fixture delays rotation 900ms,
    // exceeding the previous 250ms unsafe fallback.
    const expireTabs=[];
    for(let i=0;i<2;i++){
      const {handle}=await wd('POST',sid+'/window/new',{type:'tab'});expireTabs.push(handle);
      await wd('POST',sid+'/window',{handle});
      await wd('POST',sid+'/goog/cdp/execute',{cmd:'Page.addScriptToEvaluateOnNewDocument',params:{
        source:'Object.defineProperty(navigator,"locks",{value:undefined, configurable:true});'
      }});
    }
    // Shut down the two previously authenticated pages before introducing expiry.
    // Serve a same-origin empty fixture page that has no application code.
    await wd('POST',sid+'/window',{handle:taskTab});await nav(origin+'/fixture/blank');
    await wd('POST',sid+'/window',{handle:dailyTab});await nav(origin+'/fixture/blank');
    await script('const s=JSON.parse(localStorage.getItem("sck.owner.session"));s.expiresAt=Date.now()-1;localStorage.setItem("sck.owner.session",JSON.stringify(s));');
    await wd('POST',sid+'/window',{handle:expireTabs[0]});await nav(origin+'/'+daily);
    await wd('POST',sid+'/window',{handle:expireTabs[1]});await nav(origin+'/'+daily);
    for(const handle of expireTabs){
      await wd('POST',sid+'/window',{handle});
      expect(await script('return !navigator.locks && Boolean(indexedDB)')).toBe(true);
      await untilText('合成正文独有标记');
      expect(await script('return location.hash')).toBe(daily);
      expect(await script('return window.__loginSeen')).toBe(false);
    expect(await script('return window.__cspViolations')).toEqual([]);
    }
    expect([authorizations,exchanges,meChecks,refreshes]).toEqual([1,1,0,1]);
    await script('document.querySelector("button.signout").click()');
    for(const handle of expireTabs){
      await wd('POST',sid+'/window',{handle});await untilText('用 ma_hono 账号登录');
      expect(await script('return localStorage.getItem("sck.owner.session")===null && sessionStorage.getItem("sck.owner.session")===null')).toBe(true);
    }
    expect(challenges.size).toBe(0);
  }finally{
    if(sid)try{await wd('DELETE',sid);}catch{}
    proc.kill(); await proc.exited; srv.stop(true);granted.clear();challenges.clear();secret.fill(0);
  }
},90000);
