import {describe,expect,test} from 'bun:test';
import {hrefOf,routeOf} from '../src/ui/model.ts';
import {BACKEND_OWNER_COMMANDS} from '../src/command-routing.ts';
import {
  dailyDetailArgs,dailyFilterArgs,dailyFilterError,dailyFiltersOf,dailyListArgs,dailyStatEntries,
  orderedRevisions,parseDailyVersion,reportTasks,uniqueReportRows,type DailyReport,
} from '../src/ui/daily-reports.ts';
import {blockReport,inlineReport,presentText,reportSource} from '../src/ui/coordination-report.ts';

describe('老板端日报 · 路由、过滤、修订',()=>{
  test('入口和历史版本深链独立，关联任务跳转到已有协调任务而非员工工单',()=>{
    const params={dateFrom:'2026-12-01',dateTo:'2026-12-29',project:'alpha',version:'2'};
    expect(routeOf(hrefOf('daily-reports','daily-1',params))).toEqual({page:'daily-reports',id:'daily-1',params});
    expect(routeOf('#daily-reports').page).toBe('daily-reports');
    expect(routeOf(hrefOf('coordination-tasks','task-fixture'))).toEqual({page:'coordination-tasks',id:'task-fixture',params:{}});
    expect(routeOf('#tasks').page).toBe('tasks');
  });
  test('只发批准的过滤字段；日期范围和无效日期防护；列表有界新查询不继承陈旧游标',()=>{
    const raw={dateFrom:'2024-02-29',dateTo:'2024-03-01',project:' alpha ',coordinatorSub:' 小岚 ',keyword:'验证',after:'obsolete',unknown:'unsafe',version:'2'};
    const filters=dailyFiltersOf(raw);
    expect(dailyFilterError(filters)).toBe('');
    expect(dailyListArgs(filters)).toEqual({action:'list',dateFrom:'2024-02-29',dateTo:'2024-03-01',project:'alpha',coordinatorSub:'小岚',keyword:'验证',limit:20});
    expect(dailyFilterArgs(dailyFiltersOf({keyword:'   '}))).toEqual({});
    expect(dailyFilterArgs(dailyFiltersOf({dateFrom:'2026-12-01'}))).toEqual({dateFrom:'2026-12-01'});
    expect(dailyFilterError(dailyFiltersOf({dateFrom:'2026-02-29'}))).not.toBe('');
    expect(dailyFilterError(dailyFiltersOf({dateTo:'2026-01-01',dateFrom:'2026-01-02'}))).not.toBe('');
    expect(dailyFilterError(dailyFiltersOf({}))).toBe('');
    expect(BACKEND_OWNER_COMMANDS.has('mcp.daily_report.list')).toBe(true);
  });
  test('当前与历史版本显式选择；无效版本不能被当作旧版请求',()=>{
    expect(dailyDetailArgs('r')).toEqual({action:'get',reportId:'r',limit:20});
    expect(dailyDetailArgs('r',parseDailyVersion('2'))).toEqual({action:'get',reportId:'r',version:2,limit:20});
    for(const bad of ['0','-1','01','1e2','3.14','9007199254740992','abc'])expect(parseDailyVersion(bad)).toBeUndefined();
  });
  test('分页交叠去重并保留服务端顺序，修订版本数值排序不重复',()=>{
    expect(uniqueReportRows([{reports:[{reportId:'b'},{reportId:'a'}]},{reports:[{reportId:'a'},{reportId:'c'}]}]).map(r=>r.reportId)).toEqual(['b','a','c']);
    expect(orderedRevisions([{revisions:[{version:11},{version:2}]},{revisions:[{version:1},{version:2}]}]).map(r=>r.version)).toEqual([1,2,11]);
  });
  test('真实零与未记录统计分开，不伪造未发布的事实',()=>{
    const chips=dailyStatEntries({created:4,blocked:0,reworked:NaN,done:-1,stale_queued:2});
    expect(chips).toHaveLength(9);
    expect(chips.find(s=>s.key==='created')?.count).toBe(4);
    expect(chips.find(s=>s.key==='blocked')?.count).toBe(0);
    for(const key of ['reworked','done','dispatched'])expect(chips.find(s=>s.key===key)?.count).toBeUndefined();
    expect(chips.find(s=>s.key==='stale_queued')?.count).toBe(2);
  });
  test('公司版验收与取消、待回复独立计数，未记录项仍非零填充',()=>{
    const chips=dailyStatEntries({done:1,owner_cancel:2,awaiting_reply:4},true);
    expect(chips.find(s=>s.key==='done')).toMatchObject({label:'验收通过',count:1});
    expect(chips.find(s=>s.key==='owner_cancel')?.count).toBe(2);
    expect(chips.find(s=>s.key==='awaiting_reply')?.count).toBe(4);
    expect(chips.find(s=>s.key==='supplement')?.count).toBeUndefined();
  });
  test('关联任务只读已存任务 ID，缺快照也可点旧审计，不混入额外任务',()=>{
    const report={taskIds:['t1','t2','t1'],tasks:[{taskId:'t1',title:'验证',state:'done'},{taskId:'outside',title:'不得展示'}]} as DailyReport;
    expect(reportTasks(report)).toEqual([{taskId:'t1',title:'验证',state:'done'},{taskId:'t2'}]);
  });
});

describe('日报正文复用安全 Markdown',()=>{
  test('真实富文本结构、非法 HTML 是普通文字、危险地址与随机图片不可执行',()=>{
    const body=['# 今日结果','- 已结案','','|项目|完成|','|---|---|','|A|1|','> 依据真实事实','```html','<script>unsafe()</script>','```','<img src=x onerror=unsafe()>','[坏地址](javascript:unsafe)','![非附件](https://test.invalid/not-for-report)'].join('\n');
    const blocks=blockReport(reportSource(body,[]));
    expect(blocks.map(x=>x.kind)).toEqual(['heading','list','table','quote','code','paragraph']);
    expect(inlineReport('<img src=x onerror=unsafe()>')).toEqual([{kind:'text',text:'<img src=x onerror=unsafe()>'}]);
    expect(inlineReport('[坏地址](javascript:unsafe)')).toEqual([{kind:'text',text:'坏地址'}]);
    expect(inlineReport('![非附件](https://test.invalid/not-for-report)')).toEqual([{kind:'image',text:'非附件',id:undefined}]);
  });
  test('历史文本与元数据按原安全策略隐藏授权能力',()=>{
    const prose='loginUrl=https://auth.example/api/agent-login?opaque=fixture https://example.test/a?X-Amz-Signature=fixture';
    expect(presentText(prose)).not.toContain('opaque=fixture');
    expect(presentText(prose)).not.toContain('Signature=fixture');
    expect(reportSource(prose,[])).toBe(presentText(prose));
  });
});
