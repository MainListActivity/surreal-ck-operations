// Synthetic Ego "nodejs" CLI. Execute the unmodified product program received on stdin.
// Space ownership/IPC are fixtures; URL, selectors, focus, input, sends and receipts are real Chromium.
const fs = require('node:fs'), path = require('node:path');
const here=__dirname, {base,sid,title,scenario}=JSON.parse(fs.readFileSync(path.join(here,'fixture.json'),'utf8'));
if (process.argv.slice(2).join()!=='nodejs' || new URL(base).hostname!=='127.0.0.1') process.exit(2);
const state=path.join(here,'owned'), trace=(event)=>fs.appendFileSync(path.join(here,'trace'),event+'\n');
const ownership=()=>fs.readFileSync(state,'utf8'), space=()=>({name:'QA synthetic',id:8,ownership:ownership()});
async function wd(method,endpoint,body){
 const r=await fetch(base+sid+endpoint,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const {value}=await r.json();if(!r.ok||value?.error)throw Error('fixture WebDriver failed');return value;
}
const evalDoc=(src,args=[])=>wd('POST','/execute/sync',{script:src,args});
const cdp=(cmd,params)=>wd('POST','/goog/cdp/execute',{cmd,params});
async function click(s){
 const ref=await wd('POST','/element',{using:'css selector',value:s});
 await wd('POST','/element/'+ref['element-6066-11e4-a52e-4f735466cecf']+'/click',{});
}
const page={url:()=>wd('GET','/url'),
 evaluate:(f,arg)=>evalDoc('return ('+f.toString()+')(arguments[0]);',[arg??null]),
 fill:async(s,v)=>{
  trace('fill');
  if(v && scenario==='throw')throw Error('synthetic contenteditable fill exception');
  if(v && ['noop','focus'].includes(scenario))return;
  await click(s);
  await evalDoc("const el=document.activeElement; const range=document.createRange();range.selectNodeContents(el);const sel=getSelection();sel.removeAllRanges();sel.addRange(range);");
  await cdp('Input.insertText',{text:v});
 },
 click:s=>{trace(s.startsWith('[data-sck-wake-edit=')?'focus':'send');return click(s)},
 keyboard:{insertText:v=>{trace('insert');return cdp('Input.insertText',{text:v})}},
 waitForFunction:async(f,arg,opts)=>{const stop=Date.now()+opts.timeout; do {if(await page.evaluate(f,arg))return;await new Promise(r=>setTimeout(r,15));}while(Date.now()<stop);throw Error('confirmation timeout');}
};
const task={spaceId:8,get ownership(){return ownership()},tabs:async()=>[{title,url:await page.url(),openedBy:'user',label:'p1',page}],
 finish:async({keep})=>{if(keep.length)throw Error('unexpected keep');trace('finish-empty');fs.writeFileSync(state,'user')}};
const claim=async()=>{if(ownership()!=='user')throw Error('ownership');fs.writeFileSync(state,'agent');return task};
const use=async()=>{if(ownership()!=='agent')throw Error('ownership');return task};
(async()=>{let script='';for await(const x of process.stdin)script+=x;const Fn=Object.getPrototypeOf(async()=>{}).constructor;
 await new Fn('listTaskSpaces','claimTaskSpace','useTaskSpace',script)(async()=>[space()],claim,use);
})().catch(()=>{process.exitCode=1;});
