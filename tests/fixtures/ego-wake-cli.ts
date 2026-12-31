// Two *real subprocesses* with a fake Ego API, executing the actual scripts received on stdin.
// No running browser, user session, websites, host IPC, or network is used by this fixture.
export const fixture = String.raw`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), dir=path.dirname(process.argv[1]);
const skewFile=path.join(dir,'clock-offset');
if(fs.existsSync(skewFile)){const realNow=Date.now.bind(Date),n=Number(fs.readFileSync(skewFile,'utf8'));Date.now=()=>realNow()+n;}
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
 contains(n){return n===this;},getClientRects:()=>[1],getAttribute(k){return this.attrs[k];},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];}});
const editor=elm('DIV'), send=elm('BUTTON'), stop=elm('BUTTON');
editor.textContent=mode==='draft'?'unsent user draft':'';
send.disabled=mode==='disabled';
const getURL=()=>mode==='wrong-origin'||mode==='claim-ambiguous-tab'?'https://chat.example.org.other.example/c/fixture':url;
const location=new URL(getURL());
const document={activeElement:null,title,querySelector(s){if(s==='[data-sck-wake-edit="'+editor.getAttribute('data-sck-wake-edit')+'"]')return editor;return null;},querySelectorAll(s){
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
  record('fill',v);filled=true;
  if(v && mode==='throw')throw Error('synthetic fill failed');
  if(v && ['noop','paste','focus-change','handoff-on-focus'].includes(mode))return;
  editor.textContent=v && mode==='suffix'?v+'\u200b\r\n':v;
  if(v && mode==='partial')editor.textContent=v.slice(0,-3);
  if(mode==='handoff')own('agentDelegatedToUser');
  if(mode==='replace')editor.removeAttribute('data-sck-wake-edit');
 },
 keyboard:{insertText:mode==='paste'?undefined:async v=>{if(document.activeElement!==editor)throw Error('wrong field');editor.textContent=v+'\u200b\n';record('insert',v);},
  paste:async v=>{if(document.activeElement!==editor)throw Error('wrong field');editor.textContent=v;record('paste',v);}},
 click:async s=>{if(s==='[data-sck-wake-edit="'+editor.getAttribute('data-sck-wake-edit')+'"]'){
   document.activeElement=mode==='focus-change'?null:editor;if(mode==='handoff-on-focus')own('agentDelegatedToUser');record('focus');return;}
  if(!filled||s!=='[data-sck-wake-send="'+send.getAttribute('data-sck-wake-send')+'"]')throw Error('unfenced');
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
