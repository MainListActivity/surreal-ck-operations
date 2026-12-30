import {test,expect} from 'bun:test';
import {
 dailyRequestArgs,dailyRequestListArgs,requestDraftError,pendingRequestsOf,
 DAILY_REPORT_REQUEST_CMD,type DailyPendingRequest,type DailyRequestPage,
} from '../src/ui/daily-reports.ts';
import {DailyRequestStatus} from '../src/ui/pages/DailyReports.tsx';
import {BACKEND_OWNER_COMMANDS} from '../src/command-routing.ts';
function textNodes(value:unknown):string[]{
 if(typeof value==='string'||typeof value==='number')return [String(value)];
 if(Array.isArray(value))return value.flatMap(textNodes);
 if(value&&typeof value==='object'&&'props' in value)return textNodes((value as {props:{children?:unknown}}).props.children);
 return [];
}
test('催报默认使用浏览器本地日，UTC 日期键不会被误转换',()=>{
 const probe=(zone:string)=>{
  const r=Bun.spawnSync([process.execPath,new URL('./fixtures/ui-local-time-probe.ts',import.meta.url).pathname],{env:{...process.env,TZ:zone},stdout:'pipe',stderr:'pipe'});
  expect(r.exitCode).toBe(0);return JSON.parse(r.stdout.toString());
 };
 expect(probe('America/Los_Angeles').date).toBe('2026-12-29');
 expect(probe('Asia/Tokyo').defaultRequestDate).toBe('2026-12-31');
});
test('唯一老板写命令仅发送催报字段，选择全体省略主体，指定目标精确绑定',()=>{
 const base={date:'2026-12-30',coordinatorSub:'',note:''};
 expect(dailyRequestArgs(base,'fixed-operation')).toEqual({date:base.date,requestKey:'fixed-operation'});
 expect(dailyRequestArgs({...base,coordinatorSub:' fixture-coord ',note:' 补充进展 '},'same-key')).toEqual({
   date:base.date,coordinatorSub:'fixture-coord',note:'补充进展',requestKey:'same-key'});
 expect(requestDraftError({...base,date:'2026-02-30'})).not.toBe('');
 expect(requestDraftError({...base,coordinatorSub:'coordinator with spaces'})).not.toBe('');
 expect(requestDraftError({...base,note:'字'.repeat(201)})).not.toBe('');
 expect(dailyRequestListArgs()).toEqual({action:'requests',limit:20});
 expect(BACKEND_OWNER_COMMANDS.has(DAILY_REPORT_REQUEST_CMD)).toBe(true);
});
test('分页相交不重复，发布后最新服务端投影替换旧待回应提示',()=>{
 const pending:DailyPendingRequest={requestId:'r1',date:'2026-12-30',requestedAt:'2026-12-30T00:00:00Z',coordinatorSub:'fixture-a',
   coordinatorLabel:'协调甲',state:'pending',note:'补充任务进展'};
 const another={...pending,coordinatorSub:'fixture-b',coordinatorLabel:'协调乙'};
 const page=(rows:DailyPendingRequest[],pendingCount=rows.length):DailyRequestPage=>({pendingRequests:rows,pendingCount,coordinators:[]});
 expect(pendingRequestsOf([page([pending]),page([pending,another])])).toHaveLength(2);
 expect(pendingRequestsOf([page([{...pending,state:'fulfilled'}],0)])).toEqual([]);
 const props=(pages:DailyRequestPage[])=>({data:{pages,busy:false,error:'',more:()=>Promise.resolve(),refresh:()=>Promise.resolve(),hasMore:false}});
 const before=textNodes(DailyRequestStatus(props([page([pending,another])]))).join(' ');
 expect(before).toContain('待响应');expect(before).toContain('协调甲');expect(before).toContain('补充任务进展');
 const after=textNodes(DailyRequestStatus(props([page([],0)]))).join(' ');
 expect(after).toContain('当前没有待响应的催报请求。');expect(after).not.toContain('协调甲');expect(after).not.toContain('补充任务进展');
 const failed=textNodes(DailyRequestStatus({data:{...props([page([],0)]).data,error:'读取失败'}})).join(' ');
 expect(failed).not.toContain('当前没有待响应的催报请求。');
});
