import {test,expect} from 'bun:test';
import {
 dailyRequestArgs,dailyRequestListArgs,isDailyRequestReceipt,dailyRequestStatusLabels,pendingRequestsOf,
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
test('全公司手动更新只发幂等键，归档日期和主笔均由服务端确定',()=>{
 expect(dailyRequestArgs('fixed-operation')).toEqual({requestKey:'fixed-operation'});
 expect(dailyRequestListArgs()).toEqual({action:'requests'});expect(BACKEND_OWNER_COMMANDS.has(DAILY_REPORT_REQUEST_CMD)).toBe(true);
 const base={date:'2027-01-02',windowStart:'2027-01-01T14:15:16.000Z',windowEnd:'2027-01-02T14:15:16.000Z'};
 for(const status of ['quiet','pending','delivered','no_reporter','archived'])expect(isDailyRequestReceipt({...base,status})).toBe(true);
 expect(isDailyRequestReceipt({...base,status:'published'})).toBe(false);
 expect(isDailyRequestReceipt({...base,status:'pending',windowEnd:base.windowStart})).toBe(false);
 expect(isDailyRequestReceipt({...base,date:'2027-02-30',status:'quiet'})).toBe(false);
 expect(dailyRequestStatusLabels.pending).not.toBe(dailyRequestStatusLabels.delivered);
 expect(dailyRequestStatusLabels.delivered).toContain('尚不代表日报已发布');
 expect(dailyRequestStatusLabels.archived).toContain('日报已归档');
});
test('分页相交不重复，发布后最新服务端投影替换旧待回应提示',()=>{
 const pending:DailyPendingRequest={requestId:'r1',date:'2026-12-30',requestedAt:'2026-12-30T00:00:00Z',coordinatorSub:'fixture-a',
   coordinatorLabel:'协调甲',state:'pending',note:'补充任务进展'};
 const another={...pending,coordinatorSub:'fixture-b',coordinatorLabel:'协调乙'};
 const page=(rows:DailyPendingRequest[],pendingCount=rows.length):DailyRequestPage=>({pendingRequests:rows,pendingCount});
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
