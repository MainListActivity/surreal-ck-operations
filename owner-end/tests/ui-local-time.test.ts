import {expect,test} from 'bun:test';
import {reportLocalText,reportWindowText} from '../src/ui/local-time.ts';
// Bun caches its local timezone after initializing Date/Intl. Separate cold processes
// exercise the real client-local time helpers and rendered shared window component.
function probe(zone:string){
 const r=Bun.spawnSync([process.execPath,new URL('./fixtures/ui-local-time-probe.ts',import.meta.url).pathname],{
  cwd:new URL('../',import.meta.url).pathname,env:{...process.env,TZ:zone},stdout:'pipe',stderr:'pipe'
 });
 expect(r.exitCode).toBe(0);
 return JSON.parse(r.stdout.toString());
}
test('timestamps on UTC- and UTC+ clients use local calendar and clock',()=>{
 const la=probe('America/Los_Angeles');
 expect(la.zone).toBe('America/Los_Angeles');expect(la.localTime).toBe('2026-12-29 17:02');
 expect(la.clock).toBe('17:02');expect(la.date).toBe('2026-12-29');
 const tokyo=probe('Asia/Tokyo');
 expect(tokyo.zone).toBe('Asia/Tokyo');expect(tokyo.localTime).toBe('2026-12-30 10:02');
 expect(tokyo.clock).toBe('10:02');expect(tokyo.inlineProse).toBe('事件：2026-12-30 10:02:03.456123 UTC+09:00，另记 2026-12-30 10:02:03 UTC+09:00。');
 expect(la.inlineProse).toContain('2026-12-29 17:02:03.456123 UTC-08:00');
});
test('rolling window stays 24 exact hours over spring forward and fall back, with each actual offset',()=>{
 const ny=probe('America/New_York');
 expect(ny.spring).toBe('2026-03-07 07:00:00.123 UTC-05:00 ~ 2026-03-08 08:00:00.123 UTC-04:00（America/New_York，24 小时）');
 expect(ny.fall).toBe('2026-10-31 08:00:00.000 UTC-04:00 ~ 2026-11-01 07:00:00.000 UTC-05:00（America/New_York，24 小时）');
});
test('actual shared report window view has local generation time and exact boundaries; historical rows remain explicit',()=>{
 const tokyo=probe('Asia/Tokyo');
 expect(tokyo.visible).toContain('生成 2026-12-30 10:02（Asia/Tokyo）');
 expect(tokyo.visible).toContain('2026-12-29 10:02:03.000 UTC+09:00 ~ 2026-12-30 10:02:03.000 UTC+09:00');
 expect(tokyo.legacy).toContain('历史记录未提供完整窗口');
 expect(reportWindowText(undefined,'2026-12-30T00:00:00Z',24)).toBeUndefined();
 expect(reportWindowText('invalid','2026-12-30T00:00:00Z',24)).toBeUndefined();
 expect(reportWindowText('2026-12-29T01:00:00Z','2026-12-30T00:00:00Z',24)).toBeUndefined();
});

test('日报显示层只转换完整时刻，不改地址、日期键、无时区值和无效日期',()=>{
 for(const raw of ['2026-12-30','2026-12-30T01:02:03','2027-02-30T10:00:00Z','https://example.test/2026-12-30T01:02:03Z',
   'ref_2026-12-30T01:02:03Z','2027-01-01T24:59:59Z'])expect(reportLocalText(raw)).toBe(raw);
});
