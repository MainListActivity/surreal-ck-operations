import {test,expect} from 'bun:test';
import {storeCloudAssetResult} from '../src/cloud/ops-jobs.ts';
import {cloudAssetNeedOf,boundedCloudAssetTimeout} from '../src/mcp-cloud-diagnose.ts';
test('asset job retains exact result fields and JSON byte cap while removing sensitive text',()=>{
 const marker='github_pat_fixtureSecretValue12345',signature='fixtureSecretSignature987654';
 const saved=storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,
   stdout:marker+'\nhttps://example.invalid/a?sig='+signature+'\n'+'x"中\n'.repeat(100000),stderr:'Bearer fixtureSecretBearer123456',
   command:'raw-forged-should-never-save'});
 const row=JSON.parse(saved);
 expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(64*1024);
 expect(row).toMatchObject({asset:'mac-native',exitCode:0,timedOut:false,truncated:true});
 expect(Object.keys(row).sort()).toEqual(['asset','exitCode','stderr','stdout','timedOut','truncated']);
 expect(saved).not.toContain(marker);expect(saved).not.toContain(signature);expect(saved).not.toContain('fixtureSecretBearer');expect(saved).not.toContain('raw-forged');
});
test('only enumerated prerequisite codes can survive asset errors; timeout contract max120',()=>{
 expect(cloudAssetNeedOf({details:{need:['ssh_trust','/tmp/fixture-secret','ssh_trust','fixed_program']}})).toEqual(['ssh_trust','fixed_program']);
 expect(cloudAssetNeedOf({details:{need:['opaque-fixture']}})).toBeUndefined();
 expect(boundedCloudAssetTimeout(undefined)).toBe(30);
 expect(boundedCloudAssetTimeout(120)).toBe(120);
 for(const bad of [0,121,3.5,'30',null])expect(()=>boundedCloudAssetTimeout(bad)).toThrow();
});
