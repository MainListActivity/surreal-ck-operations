import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendEgoExecutorWake } from '../src/runner/executor-wake.ts';

import {fixture} from './fixtures/ego-wake-cli.ts';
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
  test.each(['suffix','noop','throw','paste'])('%s: normalized contenteditable or verified keyboard fallback, exactly once',async m=>{
    mode(m);const r=await sendEgoExecutorWake(channel,work);
    expect(r.status).toBe('sent');expect(trace().filter(t=>t[0]==='click')).toHaveLength(1);
    expect(trace().filter(t=>t[0]==='insert'||t[0]==='paste')).toEqual(m==='suffix'?[]:[[m==='paste'?'paste':'insert',prompt]]);
    expect(trace().at(-1)).toEqual(['finish',[]]);
  });
  test.each(['focus-change','handoff-on-focus','partial'])('%s: do not write on focus, ownership or unexpected text change',async m=>{
    mode(m);expect((await sendEgoExecutorWake(channel,work)).status).not.toBe('sent');
    expect(trace().some(t=>['insert','paste','click','press'].includes(String(t[0])))).toBe(false);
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
