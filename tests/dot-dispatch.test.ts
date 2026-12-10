import {test,expect} from 'bun:test';
import {dotLaneAdmits,DOT_PROVIDER,DOT_DEF,DOT_TYPE,DOT_SECONDS} from '../src/dot-lane.ts';
import {waitDotRound,type DotRound} from '../src/runner/cloud-lane/dot.ts';
import {ownsProvider} from '../src/runner/provider-routing.ts';
const def={id:DOT_DEF,provider:DOT_PROVIDER,enabled:true,maxInstances:1};
test('default-off: absent / disabled definition or missing explicit native route cannot admit an already queued matching task',()=>{
  for(const d of [undefined,{...def,enabled:false},{...def,maxInstances:2},{...def,id:'other'}])
    expect(dotLaneAdmits(DOT_PROVIDER,d,DOT_TYPE,'surreal_ck',false)).toBe(false);
  expect(ownsProvider({version:1,routes:{}},DOT_PROVIDER,'native:test')).toBe(false);
  expect(ownsProvider({version:1,routes:{[DOT_PROVIDER]:'native:test'}},DOT_PROVIDER,'paseo:test')).toBe(false);
  expect(ownsProvider({version:1,routes:{[DOT_PROVIDER]:'native:test'}},DOT_PROVIDER,'native:test')).toBe(true);
});
test('eligibility is bilateral: no generic task, no fallback to Devin, different project/phase never starts dot',()=>{
  expect(dotLaneAdmits(DOT_PROVIDER,def,DOT_TYPE,'surreal_ck',false)).toBe(true);
  for(const [type,project,review] of [['software','surreal_ck',false],[DOT_TYPE,'other',false],[DOT_TYPE,'surreal_ck',true]] as const)
    expect(dotLaneAdmits(DOT_PROVIDER,def,type,project,review)).toBe(false);
  expect(dotLaneAdmits('devin-cloud',undefined,DOT_TYPE,'surreal_ck',false)).toBe(false);
  expect(dotLaneAdmits('devin-cloud',undefined,'software','surreal_ck',false)).toBe(true);
});
test('pending stale conclusions ignored until acceptance; emits accepted once, uses standard outcome',async()=>{
  const phases:string[]=[],calls:string[]=[];let now=0;
  const seq:DotRound[]=[{accepted:false,outcome:{kind:'submit',text:'old'}},{accepted:true,outcome:null},{accepted:true,outcome:{kind:'submit',text:'receipt'}}];
  const result=await waitDotRound({round:async op=>{calls.push(op);return seq.shift()},now:()=>now,sleep:async ms=>{now+=ms},progress:(_,p)=>phases.push(p)});
  expect(calls).toEqual(['open','read','read']);expect(phases).toEqual(['attempt','accepted']);expect(result).toEqual({status:'success',text:'receipt'});
});
test('unaccepted expires, stale/revoked or unsupported review cannot imply completion',async()=>{
  let now=0;const phases:string[]=[];
  const result=await waitDotRound({round:async()=>({accepted:false,outcome:null}),now:()=>now,sleep:async ms=>{now+=ms},progress:(_,p)=>phases.push(p)});
  expect(result.status).toBe('error');expect(now).toBe(DOT_SECONDS*1000);expect(phases).toEqual(['attempt']);
  for(const r of [undefined,{accepted:true,outcome:{kind:'review',text:'no'}}] as const)
    expect((await waitDotRound({round:async()=>r,now:()=>0,sleep:async()=>{}})).status).toBe('error');
});
