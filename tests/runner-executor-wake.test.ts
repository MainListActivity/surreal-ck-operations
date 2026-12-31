import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendEgoExecutorWake } from '../src/runner/executor-wake.ts';

// Two *real subprocesses* with a fake Ego API, executing the actual scripts received on stdin.
// No running browser, user session, websites, host IPC, or network is used by this fixture.
const fixture = String.raw`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), dir=path.dirname(process.argv[1]);
const mode=fs.readFileSync(path.join(dir,'scenario'),'utf8');
const record=(...a)=>fs.appendFileSync(path.join(dir,'trace'),JSON.stringify(a)+'\n');
record('cli',...process.argv.slice(2));
if (process.argv.slice(2).join(' ')!=='nodejs')process.exit(2);
if(mode==='unavailable') {console.error('OS-DENIED private-fixture-only');process.exit(1);}
const pathState=path.join(dir,'owned'), name='test space', title='Company test chat', url='https://chat.example.org/c/fixture';
const getOwner=()=>fs.existsSync(pathState)?fs.readFileSync(pathState,'utf8'):(mode==='takeover'?'agentDelegatedToUser':mode==='already-agent'?'agent':'user');
const own=s=>fs.writeFileSync(pathState,s);
const getSpace=()=>({id:mode==='claim-changed-id'&&getOwner()==='agent'?78:77,name,ownership:getOwner()});
const list=async()=>mode==='no-space'?[]:mode==='ambiguous'?[getSpace(),{...getSpace(),id:78}]:[getSpace()];
const elm=(tag)=>({tagName:tag,isContentEditable:tag==='DIV',value:'',textContent:'',attrs:{},
 getClientRects:()=>[1],getAttribute(k){return this.attrs[k];},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];}});
const editor=elm('DIV'), send=elm('BUTTON'), stop=elm('BUTTON');
editor.textContent=mode==='draft'?'unsent user draft':'';
send.disabled=mode==='disabled';
const getURL=()=>mode==='wrong-origin'||mode==='claim-ambiguous-tab'?'https://chat.example.org.other.example/c/fixture':url;
const location=new URL(getURL());
const document={title,querySelector(s){if(s==='[data-sck-wake-edit="'+editor.getAttribute('data-sck-wake-edit')+'"]')return editor;return null;},querySelectorAll(s){
 if(s.startsWith('[data-testid="stop-button"]')) return mode==='generating'?[stop]:[];
 if(s==='[data-testid="send-button"]')return mode==='enter'?[]:[send];
 if(s.includes('aria-label'))return [];
 if(s==='#prompt-textarea'||s==='div[contenteditable=true]')return [editor];
 if(s==='textarea')return [];
 if(s==='[data-sck-wake-edit]')return editor.getAttribute('data-sck-wake-edit')?[editor]:[];
 if(s==='[data-sck-wake-send]')return send.getAttribute('data-sck-wake-send')?[send]:[];
 return [];
}};
const style=()=>({visibility:'visible',display:'block'});
let filled=false;
const page={url:async()=>getURL(),
 evaluate:async(fn,a)=>fn(a),
 fill:async(s,v)=>{if(s!=='[data-sck-wake-edit="'+editor.getAttribute('data-sck-wake-edit')+'"]')throw Error('unfenced');
  editor.textContent=v;record('fill',v);filled=true;
  if(mode==='handoff')own('agentDelegatedToUser');
  if(mode==='replace')editor.removeAttribute('data-sck-wake-edit');
 },
 click:async s=>{if(!filled||s!=='[data-sck-wake-send="'+send.getAttribute('data-sck-wake-send')+'"]')throw Error('unfenced');
  record('click');if(mode!=='unconfirmed')editor.textContent='';},
 press:async(s,k)=>{if(s!=='[data-sck-wake-edit="'+editor.getAttribute('data-sck-wake-edit')+'"]'||k!=='Enter')throw Error('unfenced');
  record('press',k);editor.textContent='';},
 waitForFunction:async(fn,arg,opts)=>{if(arg!==undefined||!opts||opts.timeout>5000||opts.timeout<1)throw Error('invalid wait');
  record('wait',opts.timeout);if(!await fn())throw Error('timeout private-fixture-only');},
};
const tabs=async()=>{if(mode==='hang'&&process.argv.length&&!fs.existsSync(path.join(dir,'hang-mark'))){fs.writeFileSync(path.join(dir,'hang-mark'),'1');await new Promise(r=>setTimeout(r,60000));}const tab={page,title,url:getURL(),openedBy:'unknown',label:'p1'};
 return mode==='two-matches'?[tab,{...tab,label:'p2'}]:mode==='agent-tab'?[tab,{title:'other',url:'https://example.org/',label:'p2',openedBy:'agent'}]:[tab];};
const task={spaceId:77,get ownership(){return getOwner();},tabs,
 finish:async({keep})=>{record('finish',keep);if(mode==='release-fail')throw Error('private-fixture-only');own('user');}};
const claim=async n=>{
 record('claim',n);if(getOwner()!=='user'||mode==='claim-denied')throw Error('reserved');
 own('agent');
 if(mode==='claim-hang')await new Promise(r=>setTimeout(r,60000));
 if(mode==='claim-handoff')own('agentDelegatedToUser');
 if(mode==='claim-handoff'||mode==='dropped-claim'||mode==='claim-changed-id'||mode==='claim-ambiguous-tab')throw Error('ACK lost');
 return task;
};
const use=async n=>{record('use',n);if(getOwner()!=='agent')throw Error('reserved');return task;};
(async()=>{
 let src='';for await(const ch of process.stdin)src+=ch;
 // Real Ego can write normal script output to stderr after its own notices. The adapter
 // must never expose tab titles, credential-like strings or unstructured error output.
 console.log=(s)=>process.stderr.write(String(s)+'\n');console.log('private-fixture-only');
 const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
 await new AsyncFunction('listTaskSpaces','claimTaskSpace','useTaskSpace','document','location','getComputedStyle',src)
    (list,claim,use,document,location,style);
})().catch(()=>{process.exitCode=1;});
`;
const channel={kind:'runner_web_bridge',runnerId:'native:mac-fixture',adapter:'ego_browser',spaceName:'test space',
  tabTitleIncludes:'test chat',urlPrefix:'https://chat.example.org/c/'} as const;
const work={taskId:'697aec74-772c-44a8-af88-881f24cbca9e',version:3,project:'sck_company'};
const prompt='【公司MCP自动唤醒】任务 697aec74-772c-44a8-af88-881f24cbca9e（v3，项目 sck_company）已有新的协同指令，请立即调用 work_next(claim=true) 领取并执行。';
let dir:string,bin:string,saved:string|undefined;
const trace=():unknown[][]=>existsSync(join(dir,'trace'))?readFileSync(join(dir,'trace'),'utf8').trim().split('\n').map(s=>JSON.parse(s)):[];
const mode=(name:string)=>writeFileSync(join(dir,'scenario'),name);
describe('owner-bound Ego fixed wake – local synthetic CLI only',()=>{
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),'sck-ego-wake-'));bin=join(dir,'authorized fake ego browser');
    saved=process.env.SCK_EGO_BROWSER_BIN;process.env.SCK_EGO_BROWSER_BIN=bin;
    writeFileSync(bin,fixture);chmodSync(bin,0o700);mode('sent');
  });
  afterEach(()=>{if(saved===undefined)delete process.env.SCK_EGO_BROWSER_BIN;else process.env.SCK_EGO_BROWSER_BIN=saved;
    rmSync(dir,{recursive:true,force:true});});
  test('exact fixed prompt and confirmed send; separate finish preserving user tabs',async()=>{
    const r=await sendEgoExecutorWake(channel,{...work,arbitrary:'not sent'} as typeof work);
    expect(r.status).toBe('sent');
    expect(trace().map(t=>t[0])).toEqual(['cli','claim','fill','click','wait','cli','use','finish']);
    expect(trace().find(t=>t[0]==='fill')?.[1]).toBe(prompt);
    expect(trace().at(-1)).toEqual(['finish',[]]);expect(Date.parse(r.at)).not.toBeNaN();
    expect(JSON.stringify(r)).not.toContain('private-fixture-only');
  });
  test.each(['takeover','no-space','ambiguous','unavailable'])('%s: unowned ⇒ no claim or release',async m=>{
    mode(m);const r=await sendEgoExecutorWake(channel,work);
    expect(r.status).toBe(m==='takeover'?'busy_user_control':m==='unavailable'?'bridge_unavailable':'space_not_found');
    expect(trace()).toEqual([['cli','nodejs']]);expect(JSON.stringify(r)).not.toContain('private-fixture-only');
  });
  test.each([['generating','busy_generating'],['draft','busy_user_control'],['wrong-origin','tab_not_found'],['two-matches','tab_not_found']])
    ('%s: no prompt; release owned space',async(m,status)=>{
      mode(m);expect(status).toBe((await sendEgoExecutorWake(channel,work)).status);
      expect(trace().map(t=>t[0])).toEqual(['cli','claim','cli','use','finish']);
    });
  test('already-agent uses existing slot, never claims a new space',async()=>{
    mode('already-agent');expect((await sendEgoExecutorWake(channel,work)).status).toBe('sent');
    expect(trace().some(t=>t[0]==='claim')).toBe(false);
  });
  test('Enter fallback for a present composer with no send control',async()=>{
    mode('enter');expect((await sendEgoExecutorWake(channel,work)).status).toBe('sent');
    expect(trace().find(t=>t[0]==='press')).toEqual(['press','Enter']);
  });
  test('preserve unrelated existing agent pages too',async()=>{
    mode('agent-tab');expect((await sendEgoExecutorWake(channel,work)).status).toBe('busy_user_control');
    expect(trace().some(t=>t[0]==='fill')).toBe(false);
    expect(trace().at(-1)).toEqual(['finish',['p2']]);
  });
  test.each([['replace','failed'],['handoff','busy_user_control'],['disabled','failed']])('%s: do not submit following a last-minute state change',async(m,status)=>{
    mode(m);expect(status).toBe((await sendEgoExecutorWake(channel,work)).status);
    expect(trace().some(t=>t[0]==='click'||t[0]==='press')).toBe(false);
    if(m==='handoff')expect(trace().some(t=>t[0]==='finish')).toBe(false);
  });
  test.each([['unconfirmed','delivery_unconfirmed'],['release-fail','release_unconfirmed']])('%s never claims a success',async(m,reason)=>{
    mode(m);const r=await sendEgoExecutorWake(channel,work);expect(r.status).toBe('failed');expect(r.reason).toBe(reason);
    expect(trace().filter(t=>t[0]==='click').length).toBe(1);
    expect(JSON.stringify(r)).not.toContain('private-fixture-only');expect(trace().at(-1)).toEqual(['finish',[]]);
  });
  test('claim succeeds remotely but lost ACK still reconciles exact dedicated Space',async()=>{
    mode('dropped-claim');const r=await sendEgoExecutorWake(channel,work);
    expect(r.status).not.toBe('sent');expect(readFileSync(join(dir,'owned'),'utf8')).toBe('user');
    expect(trace()).toEqual([['cli','nodejs'],['claim',channel.spaceName],['cli','nodejs'],['use',channel.spaceName],['finish',[]]]);
  });
  test('claim succeeds remotely and hangs before response; separate release on hard deadline',async()=>{
    mode('claim-hang');const r=await sendEgoExecutorWake(channel,{...work,expiresAt:new Date(Date.now()+950).toISOString()});
    expect(r.status).not.toBe('sent');expect(readFileSync(join(dir,'owned'),'utf8')).toBe('user');
    expect(trace().at(-1)).toEqual(['finish',[]]);
  });
  test.each(['claim-denied','claim-handoff','claim-changed-id','claim-ambiguous-tab'])('%s: uncertain claim does not close or reclaim unrelated/user-controlled tabs',async m=>{
    mode(m);const r=await sendEgoExecutorWake(channel,work);expect(r.status).not.toBe('sent');
    expect(trace().filter(t=>t[0]==='cli')).toHaveLength(2);expect(trace().some(t=>t[0]==='finish'||t[0]==='fill')).toBe(false);
    if(m==='claim-changed-id'||m==='claim-ambiguous-tab')expect(r.reason).toBe('release_unconfirmed');
    if(m==='claim-denied'||m==='claim-handoff')expect(r.reason).not.toBe('release_unconfirmed');
  });
  test('deadline kills an unresponsive delivery CLI but still runs a bounded second release',async()=>{
    mode('hang');const r=await sendEgoExecutorWake(channel,{...work,expiresAt:new Date(Date.now()+950).toISOString()});
    expect(r.status).not.toBe('sent');expect(trace().filter(t=>t[0]==='click')).toHaveLength(0);
    expect(trace().at(-1)).toEqual(['finish',[]]);
  });
  test('same registered space is single flight and no overlapping finish',async()=>{
    const [a,b]=await Promise.all([sendEgoExecutorWake(channel,work),sendEgoExecutorWake(channel,work)]);
    expect([a.status,b.status].sort()).toEqual(['busy_user_control','sent']);expect(trace().filter(t=>t[0]==='finish')).toHaveLength(1);
  });
  test('bad identifier/prompt injection, unsafe prefix, expired work never starts a subprocess',async()=>{
    const fail=await sendEgoExecutorWake(channel,{...work,project:'sck_company\nrun something else'});expect(fail.status).toBe('failed');
    expect((await sendEgoExecutorWake({...channel,urlPrefix:'http://localhost'},work)).reason).toBe('invalid_binding');
    expect((await sendEgoExecutorWake(channel,{...work,expiresAt:new Date(Date.now()-5000).toISOString()})).reason).toBe('expired');
    expect(trace()).toEqual([]);
  });
});
