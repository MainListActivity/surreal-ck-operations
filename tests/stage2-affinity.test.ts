import {expect,test} from 'bun:test';
import {affinityDispatch,affinitySubmit,affinityTransition,rankAffinity} from '../src/dual-team-affinity.ts';

const d0='2026-01-01T00:00:00Z',d1='2026-01-01T00:10:00Z';
const cand=(id:string,project='alpha',member=true)=>({sessionId:id,status:'ready',projects:[project],member,pendingCount:null});
test('bounded affinity projection contains no source text or low entropy raw tokens, rejects sensitive metadata',()=>{
 const text='oauth login browser database queue private text canary',a=affinityDispatch({message:text,modules:['src/oauth.ts','src/oauth.ts'],taskType:'fix'});
 expect(a.messageFeatures).toContain('oauth');expect(a.modules).toEqual(['src/oauth.ts']);
 expect(JSON.stringify(a)).not.toContain('canary');expect(JSON.stringify(a)).not.toContain(text);
 expect(affinityDispatch({message:'oauth Bearer DONTLEAKTHISVALUE'}).messageFeatures).toEqual([]);
 expect(()=>affinityDispatch({modules:['/Users/private/file']})).toThrow();
 expect(()=>affinityDispatch({modules:['src/private-key.pem']})).toThrow();
 expect(()=>affinityDispatch({modules:Array(33).fill('src/x')})).toThrow();
 expect(()=>affinitySubmit({touchedModules:['../secret']},a)).toThrow();
 expect(affinitySubmit({touchedModules:['src/callback.ts']},a).touchedModules).toEqual(['src/callback.ts']);
});
test('ranking uses measured accepts/reworks/elapsed, active load, project scope, stable ties',()=>{
 let a=affinityDispatch({message:'oauth browser login',modules:['src/oauth.ts'],taskType:'fix'});
 a=affinityTransition(a,'claim',d0);a=affinityTransition(a,'report',d1);a=affinityTransition(a,'accept',d1);
 let b=affinityTransition(a,'rework',d1);b=affinityTransition(b,'rework',d1);
 const r=rankAffinity([cand('cloud:z'),cand('cloud:a'),cand('cloud:outside','alpha',false),cand('cloud:beta','beta')],[
 {project:'alpha',state:'done',version:4,lastExecutorSessionId:'cloud:a',affinity:a},
 {project:'alpha',state:'claimed',version:7,executorSessionId:'cloud:z',lease:{expiresAt:500},affinity:b},
 {project:'alpha',state:'done',version:9,lastExecutorSessionId:'cloud:z',affinity:b},
 {project:'beta',state:'done',version:4,lastExecutorSessionId:'cloud:a',affinity:b},
 ],{project:'alpha',message:'oauth browser login',modules:['src/oauth.ts'],taskType:'fix'},100);
 expect(r.map(x=>x.sessionId)).toEqual(['cloud:a','cloud:z']);
 expect(r[0]!.metrics).toMatchObject({completed:1,firstPassRate:1,reworkCount:0,elapsedSeconds:600,activeTasks:0});
 expect(r[1]!.metrics).toMatchObject({completed:1,firstPassRate:0,reworkCount:2,activeTasks:1,highRoundTasks:1});
 expect(r[1]!.warnings).toContain('high_round_tasks');expect(r[0]!.score).toBeGreaterThan(r[1]!.score);
 expect(rankAffinity([cand('cloud:z'),cand('cloud:a')],[],{},0).map(x=>x.sessionId)).toEqual(['cloud:a','cloud:z']);
});
