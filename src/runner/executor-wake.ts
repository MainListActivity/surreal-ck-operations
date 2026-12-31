// Native runner only. The MCP payload never supplies a browser program, a selector, a URL
// or message text. The caller must re-read the owner binding and live authorization first.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, accessSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseExecutorWakeChannel } from '../executor-wake-channel';

type EgoChannel = { kind: 'runner_web_bridge'; adapter: 'ego_browser'; runnerId: string; spaceName: string; tabTitleIncludes: string; urlPrefix: string };
type Wake = { taskId: string; version: number; project: string; expiresAt?: string };
const statuses = ['sent', 'busy_generating', 'busy_user_control', 'space_not_found', 'tab_not_found', 'bridge_unavailable', 'failed'] as const;
type Status = typeof statuses[number];
export interface ExecutorWakeOutcome { status: Status; at: string; reason?: string }

const reasons = new Set(['invalid_binding', 'expired', 'already_in_use', 'not_unique', 'draft_present', 'editor_unavailable',
  'target_changed', 'send_disabled', 'delivery_unconfirmed', 'runner_unavailable', 'release_unconfirmed']);
const outcome = (status: Status, reason?: string): ExecutorWakeOutcome =>
  ({ status, at: new Date().toISOString(), ...(reason && reasons.has(reason) ? { reason } : {}) });
const activeSpaces = new Set<string>();
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

function executable(): string | undefined {
  const specified = process.env.SCK_EGO_BROWSER_BIN;
  if (specified !== undefined) return isAbsolute(specified) ? specified : undefined;
  const installed = join(homedir(), '.local/bin/ego-browser');
  try { accessSync(installed, constants.X_OK); return installed; } catch { return 'ego-browser'; }
}
// A claim may transfer the browser's state before its IPC response reaches the CLI.
type RecordLine = { intent?: number; initialOwner?: 'user'|'agent'; owned?: number; status?: string; reason?: string; finished?: boolean };
function run(program: string, script: string, marker: string, timeout: number): Promise<RecordLine[]> {
  // Ego prints its own tab titles, notices and sometimes stack traces. Never log or return
  // the streams, even on failure; only our nonce-prefixed structured receipts leave here.
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['HOME','USER','LOGNAME','PATH','TMPDIR','LANG','LC_ALL','XDG_RUNTIME_DIR']) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const p = execFile(program, ['nodejs'], { env, shell: false, encoding: 'utf8', timeout,
      killSignal: 'SIGKILL', maxBuffer: 128 * 1024 }, (err, stdout, stderr) => {
      const lines: RecordLine[] = [];
      for (const stream of [stdout, stderr]) for (const line of String(stream || '').split(/\r?\n/)) {
        if (!line.startsWith(marker)) continue;
        try {
          const r = JSON.parse(line.slice(marker.length));
          if (r && typeof r === 'object') {
            // A pre-claim intent and an early owned receipt survive an abnormal exit.
            if (!err || Number.isSafeInteger(r.intent) || Number.isSafeInteger(r.owned)) lines.push(r);
          }
        } catch { /* malformed receipt is not success */ }
      }
      resolve(lines);
    });
    p.stdin?.on('error', () => {}); p.stdin?.end(script);
  });
}
const STOP = '[data-testid="stop-button"],button[aria-label*="Stop" i],button[aria-label*="停止"]';
const SEND = ['[data-testid="send-button"]', 'button[aria-label*="Send" i]', 'button[aria-label*="发送"]'];
const EDITORS = ['#prompt-textarea', 'div[contenteditable=true]', 'textarea'];
function common(spaceName: string, marker: string) {
  return `const name = ${JSON.stringify(spaceName)}, emit = r => console.log(${JSON.stringify(marker)}+JSON.stringify(r));
const entry = async () => { const xs=(await listTaskSpaces()).filter(x=>x.name===name); return xs.length===1?xs[0]:null; };`;
}
function delivery(c: EgoChannel, w: Wake, deadline: number, marker: string, nonce: string) {
  const prompt = `【公司MCP自动唤醒】任务 ${w.taskId}（v${w.version}，项目 ${w.project}）已有新的协同指令，请立即调用 work_next(claim=true) 领取并执行。`;
  // Only data literals are interpolated. No instruction, task prose, page text or label becomes code.
  return common(c.spaceName, marker) + `
const cfg=${JSON.stringify({prefix:c.urlPrefix,title:c.tabTitleIncludes,deadline,nonce,prompt,editors:EDITORS,send:SEND,stop:STOP})};
let acquired=false, filled=false, issued=false;
async function deliver() {
  const initial=await entry();
  if(!initial || !Number.isSafeInteger(initial.id)) return {status:'space_not_found'};
  if(!['user','agent'].includes(initial.ownership)) return {status:'busy_user_control'};
  if(Date.now()>=cfg.deadline) return {status:'failed',reason:'expired'};
  // Mark only a uniquely identified configured space *before* an IPC call that may
  // transfer ownership and then time out/lose its acknowledgement.
  emit({intent:initial.id,initialOwner:initial.ownership});
  const task=initial.ownership==='user'?await claimTaskSpace(name):await useTaskSpace(name);
  if(task.spaceId!==initial.id || task.ownership!=='agent') return {status:'busy_user_control'};
  acquired=true; emit({owned:initial.id});
  const owned=async()=>{const s=await entry();return s?.id===initial.id&&s.ownership==='agent';};
  const fits=raw=>{try {const u=new URL(raw), base=new URL(cfg.prefix);
    return u.protocol==='https:'&&!u.username&&!u.password&&u.origin===base.origin&&u.href.startsWith(base.href);
  } catch{return false;}};
  const tabs=await task.tabs();
  // listTaskSpaces has no per-tab provenance. Immediately after an authorized acquisition,
  // decline shared/ambiguous Spaces: finish({keep:[]}) could otherwise remove another Agent's tabs.
  if(tabs.some(t=>t.openedBy!=='unknown'&&t.openedBy!=='user'))return {status:'busy_user_control'};
  const pairs=tabs.filter(t=>typeof t.title==='string'&&t.title.includes(cfg.title)&&fits(t.url));
  if(pairs.length!==1) return {status:'tab_not_found',...(pairs.length?{reason:'not_unique'}:{})};
  const page=pairs[0].page;
  if(!page||!await owned()||await page.url()!==pairs[0].url) return {status:'failed',reason:'target_changed'};
  // A document-scoped marker prevents fill/click from following a tab to a different page.
  // Read only booleans about the composer. Never carry a draft, cookies or page content out.
  const read = async phase=>page.evaluate(c=>{
    const visible=e=>!!(e&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none');
    const candidates=ss=>{for(const s of ss){const els=Array.from(document.querySelectorAll(s)).filter(visible);if(els.length)return els;}return [];};
    const base=new URL(c.prefix);
    if(location.origin!==base.origin || !location.href.startsWith(base.href) || !document.title.includes(c.title)) return 'target_changed';
    if(Array.from(document.querySelectorAll(c.stop)).some(visible)) return 'busy_generating';
    const editors=candidates(c.editors);
    if(editors.length!==1) return 'editor_unavailable';
    const el=editors[0];
    if(!(el.tagName==='TEXTAREA'||el.isContentEditable) || el.disabled || el.readOnly) return 'editor_unavailable';
    const val=el.tagName==='TEXTAREA'?el.value:(el.textContent||'');
    if(c.phase==='before'){
      if(val.length) return 'draft_present';
      el.setAttribute('data-sck-wake-edit',c.nonce); return 'ready';
    }
    if(el.getAttribute('data-sck-wake-edit')!==c.nonce) return 'target_changed';
    const norm=s=>s.replace(/\\u200b/g,'').replace(/\\r\\n/g,'\\n').trim();
    // Only a truly empty, still-marked contenteditable may receive the fallback.
    // Never select-all, append to partial output or erase text typed by a person.
    if(!val.length && el.isContentEditable && c.phase==='after_fill') return 'retry_empty';
    if(c.phase==='focused') return !val.length && el.isContentEditable &&
      (document.activeElement===el || el.contains(document.activeElement)) ? 'retry_ready' : 'target_changed';
    if(norm(val)!==c.prompt.trim()) return 'target_changed';
    const send=candidates(c.send);
    if(!send.length) return 'enter';
    if(send.length!==1||send[0].tagName!=='BUTTON'||send[0].disabled||send[0].getAttribute('aria-disabled')==='true') return 'send_disabled';
    send[0].setAttribute('data-sck-wake-send',c.nonce); return 'click';
  },{...cfg,phase});
  const failure=r=>r==='busy_generating'?{status:'busy_generating'}:r==='draft_present'?{status:'busy_user_control',reason:r}:{status:'failed',reason:r};
  const edit='[data-sck-wake-edit="'+cfg.nonce+'"]', send='[data-sck-wake-send="'+cfg.nonce+'"]';
  try {
    const before=await read('before'); if(before!=='ready')return failure(before);
    if(!await owned())return {status:'busy_user_control'};
    if(Date.now()>=cfg.deadline)return {status:'failed',reason:'expired'};
    filled=true; // fill can mutate the editor and then lose its acknowledgement
    try { await page.fill(edit,cfg.prompt); } catch { /* Check the actual editor, do not blindly retry. */ }
    let action=await read('after_fill');
    if(action==='retry_empty'){
      if(!await owned())return {status:'busy_user_control'};
      if(Date.now()>=cfg.deadline)return {status:'failed',reason:'expired'};
      await page.click(edit);
      if(!await owned())return {status:'busy_user_control'};
      const focus=await read('focused');if(focus!=='retry_ready')return failure(focus);
      if(Date.now()>=cfg.deadline)return {status:'failed',reason:'expired'};
      if(typeof page.keyboard?.insertText==='function')await page.keyboard.insertText(cfg.prompt);
      else if(typeof page.keyboard?.paste==='function')await page.keyboard.paste(cfg.prompt);
      else return failure('editor_unavailable');
      action=await read('send');
    }
    if(action!=='click'&&action!=='enter')return failure(action);
    if(!await owned())return {status:'busy_user_control'};
    if(Date.now()>=cfg.deadline)return {status:'failed',reason:'expired'};
    issued=true;
    if(action==='click') await page.click(send); else await page.press(edit,'Enter');
    // Three arguments are mandatory in Ego. A removed/navigated page alone is not a receipt.
    await page.waitForFunction(()=>{
      const visible=e=>!!(e&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none');
      if(Array.from(document.querySelectorAll(${JSON.stringify(STOP)})).some(visible))return true;
      const els=Array.from(document.querySelectorAll('[data-sck-wake-edit]')).filter(e=>visible(e)&&e.getAttribute('data-sck-wake-edit')===${JSON.stringify(nonce)});
      return els.length===1&&(els[0].tagName==='TEXTAREA'?els[0].value:els[0].textContent||'').replace(/\\u200b/g,'').replace(/\\r\\n/g,'\\n').trim()==='';
    },undefined,{timeout:Math.max(1,Math.min(5000,cfg.deadline-Date.now()))});
    if(!fits(await page.url()))return {status:'failed',reason:'delivery_unconfirmed'};
    return {status:'sent'};
  } finally {
    // No cleanup commands if the user took control. The markers contain only a per-round nonce.
    if(await owned()&&await page.url()===pairs[0].url){
      // Roll back only our own intact draft, and only before attempting a send.
      if(filled&&!issued && await page.evaluate(c=>{
        const e=document.querySelector(c.edit);return !!e&&
          (e.tagName==='TEXTAREA'?e.value:e.textContent||'').replace(/\\u200b/g,'').replace(/\\r\\n/g,'\\n').trim()===c.prompt.trim();
      },{edit,prompt:cfg.prompt})) await page.fill(edit,'');
      await page.evaluate(n=>{
      for(const a of ['data-sck-wake-edit','data-sck-wake-send'])for(const e of document.querySelectorAll('['+a+']'))
        if(e.getAttribute(a)===n)e.removeAttribute(a);
    },cfg.nonce);
    }
  }
}
try{emit(await deliver());}catch {emit({status:acquired?'failed':'bridge_unavailable',reason:issued?'delivery_unconfirmed':'runner_unavailable'});}
`;
}
function release(c: EgoChannel,id: number, initialOwner: 'user'|'agent', acquired: boolean, marker: string) {
  return common(c.spaceName, marker) + `
const definitelyAcquired=${JSON.stringify(acquired)}, previouslyUser=${JSON.stringify(initialOwner==='user')};
const cfg=${JSON.stringify({prefix:c.urlPrefix,title:c.tabTitleIncludes})};
const fits=t=>{try{const u=new URL(t.url), base=new URL(cfg.prefix);
 return typeof t.title==='string'&&t.title.includes(cfg.title)&&u.protocol==='https:'&&!u.username&&!u.password&&u.origin===base.origin&&u.href.startsWith(base.href);
}catch{return false;} };
try {
  const s=await entry();
  if(s?.id!==${id}) emit({finished:false});
  else if(s.ownership==='user'||s.ownership==='agentDelegatedToUser') emit({finished:true});
  else if(s.ownership!=='agent') emit({finished:false});
  // Without an ACK, a previously agent-owned Space could still be another actor's
  // unchanged space. Do not infer our control from that owner value alone.
  else if(!definitelyAcquired&&!previouslyUser) emit({finished:false});
  else {
    const task=await useTaskSpace(name);
    if(task.spaceId!==s.id||task.ownership!=='agent') emit({finished:false});
    else {
      // Ego protects (user) tabs. This adapter created zero Pages, so preserve any
      // explicitly agent-created, pre-existing Pages as well. In a user-only Space keep=[].
      const tabs=await task.tabs();
      const other=tabs.filter(t=>t.openedBy!=='unknown'&&t.openedBy!=='user');
      // A dropped user->agent claim ACK is reconcilable only if the original binding
      // still points at its unique expected tab and every tab remains user-owned.
      // A changed/missing/unknown space is reported for manual release, not taken over.
      if(!definitelyAcquired&&(other.length||tabs.filter(fits).length!==1))emit({finished:false});
      else if(other.some(t=>typeof t.label!=='string'||!/^p[0-9]+$/.test(t.label)))emit({finished:false});
      else {
        const current=await entry();
        if(current?.id!==s.id||current.ownership!=='agent'||task.ownership!=='agent')emit({finished:false});
        else {
          const keep=other.map(t=>t.label);
          if(keep.length) await task.finish({keep}); else await task.finish({keep:[]});
          emit({finished:true});
        }
      }
    }
  }
} catch {emit({finished:false});}`;
}

export async function sendEgoExecutorWake(c: EgoChannel, w: Wake, clock:()=>number=Date.now): Promise<ExecutorWakeOutcome> {
  try {
    const parsed=parseExecutorWakeChannel(c);
    if(parsed.kind!=='runner_web_bridge'||!uuid.test(w.taskId)||!Number.isSafeInteger(w.version)||w.version<1||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(w.project))return outcome('failed','invalid_binding');
    c=parsed;
  } catch { return outcome('failed','invalid_binding'); }
  const bin=executable(); if(!bin)return outcome('bridge_unavailable','runner_unavailable');
  if(activeSpaces.has(c.spaceName))return outcome('busy_user_control','already_in_use');
  // executeBoundWake already translated the authoritative DB window to local time.
  const now=clock(), total=w.expiresAt===undefined?17_000:Math.min(17_000,Date.parse(w.expiresAt)-now);
  if(!Number.isFinite(total)||total<500)return outcome('failed','expired');
  // Reserve part of a short window for the separate Space return. It must be
  // attempted even if the delivery subprocess dies or exhausts its own timeout.
  const releaseReserve=Math.min(5_000,Math.floor(total/3));
  const deadline=now+Math.min(12_000,total-releaseReserve),end=now+total;
  activeSpaces.add(c.spaceName);
  const nonce=randomUUID(), marker='SCK_WAKE_'+nonce+' ';
  let result=outcome('bridge_unavailable','runner_unavailable'), intent: number|undefined, initialOwner: 'user'|'agent'|undefined, acquired=false;
  try {
    const lines=await run(bin,delivery(c,w,deadline,marker,nonce),marker,Math.max(1,deadline-clock()));
    for(const line of lines){
      if(typeof line.intent==='number'&&Number.isSafeInteger(line.intent)&&line.intent>=0 &&
         (line.initialOwner==='user'||line.initialOwner==='agent')) {
        intent=line.intent;initialOwner=line.initialOwner;result=outcome('failed','delivery_unconfirmed');
      }
      if(intent!==undefined&&line.owned===intent) {acquired=true;result=outcome('failed','delivery_unconfirmed');}
      if(statuses.includes(line.status as Status))result=outcome(line.status as Status,line.reason);
    }
  } catch { /* failure is already safe and non-retrying */ }
  finally {
    try {
      if(intent!==undefined&&initialOwner!==undefined&&!(await run(bin,release(c,intent,initialOwner,acquired,marker),marker,Math.max(1,Math.min(5_000,end-clock())))).some(r=>r.finished===true))
        result=outcome('failed','release_unconfirmed');
    } catch {result=outcome('failed','release_unconfirmed');}
    activeSpaces.delete(c.spaceName);
  }
  return result;
}
