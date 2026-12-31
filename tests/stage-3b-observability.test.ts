import {test,expect} from 'bun:test';
import {publicNodeRelease} from '../src/cloud/compute-assets.ts';
import {isDualActivityTool,DUAL_ACTIVITY_LIMIT} from '../src/dual-progress.ts';

test('执行者活动字段只接受固定十二个名称',()=>{
 const tools=['work_next','report_assets_prepare','repo_access','cloud_diagnose','verify_auth_ticket','company_landscape',
 'docs_search','docs_get','docs_put','device_verify','task_submit','task_block'];
 expect(DUAL_ACTIVITY_LIMIT).toBe(10);
 for(const name of tools)expect(isDualActivityTool(name)).toBe(true);
 for(const name of ['docs_unknown','daily_report','__proto__','mcp.work_next','work_next\n',{},null])expect(isDualActivityTool(name)).toBe(false);
});

test('节点升级严格区分运行确认、待观察、失败和无证据；全 SHA 仅此字段例外',()=>{
 const sha='a0'.repeat(20),t=1730000000,now=(t+2500)*1000,base={version:'0.13.180',last_target:'0.13.180',last_status:'ok',last_at:t,sha};
 const fact=(extra:Record<string,unknown>)=>publicNodeRelease({...base,...extra},now);
 expect(fact({})).toEqual({version:base.version,sha,lastTarget:base.last_target,lastStatus:'ok',lastAt:new Date(t*1000).toISOString(),updateState:'confirmed'});
 for(const invalid of [sha.toUpperCase(),sha+'\n',sha.slice(1),' '+sha,'not-a-sha']){
  expect(fact({sha:invalid}).sha).toBeUndefined();expect(fact({sha:invalid}).updateState).toBe('unknown');
 }
 for(const status of ['failed','refused','rolled_back','rollback_failed'])expect(fact({last_status:status}).updateState).toBe('failed');
 expect(fact({last_status:'pending',last_target:'0.13.181'}).updateState).toBe('pending');
 expect(fact({version:'0.13.179'}).updateState).toBe('pending');
 expect(fact({version:'0.14.0'}).updateState).toBe('unknown');
 for(const fields of [{checked_at:t},{version:'1.1.1',sha},{last_status:'ok'},{}])expect(publicNodeRelease(fields,now).updateState).toBe('unknown');
 const dirty=fact({last_status:'unknown '+sha,last_target:'/private/token',version:'::1',checked_at:-1,last_at:t+7200,
  last_error:'timeout at 2001:db8::1 /a/private/path?secret=abc '+sha+' '+ 'j'.repeat(4000)});
 expect(dirty).toMatchObject({sha,updateState:'unknown'});expect(dirty.lastError).toContain('超时');expect(dirty.lastError!.length).toBeLessThanOrEqual(200);
 expect(dirty.lastAt).toBeUndefined();expect(dirty.checkedAt).toBeUndefined();expect(dirty.version).toBeUndefined();expect(dirty.lastTarget).toBeUndefined();expect(dirty.lastStatus).toBeUndefined();
 for(const raw of ['2001:db8','::1','/private','secret','j'.repeat(21),sha])expect(dirty.lastError).not.toContain(raw);
});
