import { describe, expect, test } from 'bun:test';
import { approvedImage, blockReport, inlineReport, presentText, reportSource, type ReportAsset } from '../src/ui/coordination-report.ts';
import { filterArgs, filtersOf, readState, shortSub, timelineOf } from '../src/ui/coordination-tasks.ts';
import { hrefOf, routeOf } from '../src/ui/model.ts';

describe('老板协调任务 · 独立入口、筛选与审计回放', () => {
  test('新/旧任务入口独立；任务深链保留列表筛选', () => {
    expect(routeOf(hrefOf('coordination-tasks','t-1',{project:'fixture',state:'blocked'}))).toEqual({
      page:'coordination-tasks',id:'t-1',params:{project:'fixture',state:'blocked'},
    });
    expect(routeOf('#tasks').page).toBe('tasks');
    expect(routeOf('#coordination').page).toBe('coordination');
  });
  test('查询仅包含合法筛选字段，省略全部与空值；sub 简写不展示完整标识', () => {
    expect(readState('unknown')).toBe('all');
    const f=filtersOf({project:' p ',state:'done',ownerPassword:'not-a-filter',keyword:'标题'});
    expect(filterArgs(f,'all')).toEqual({project:'p',keyword:'标题'});
    expect(filterArgs(f,'claimed')).toEqual({project:'p',keyword:'标题',state:'claimed'});
    expect(shortSub('agent_abcdefgh')).not.toContain('agent_abcdefgh');
  });
  test('审计按任务版本而不是时间或字符串排序，分页相交不重复', () => {
    const make=(version:number)=>({eventKey:'t:'+version,version,action:'claim',actor:'exec'});
    const events=timelineOf([{events:[make(10),make(1)]},{events:[make(2),make(10)]}]);
    expect(events.map(e=>e.version)).toEqual([1,2,10]);
  });
});

describe('图文报告 · 仅安全结构节点和服务端投影图片', () => {
  const id='11111111-1111-4111-8111-111111111111';
  const src='https://signed-report.example/screen.png?X-Amz-Signature=fixture';
  const a:ReportAsset={assetId:id,filename:'screen.png',downloadUrl:src};
  test('尽早消除签名原文，包括代码块/普通文本；多图同源于当前报告', () => {
    const text=reportSource(`![截图](${src})\n\n${src}`,[a]);
    expect(text.includes('Signature')).toBe(false);
    expect(inlineReport(text.split('\n')[0])[0]).toEqual({kind:'image',id,text:'截图'});
    expect(approvedImage(a,'https://company.example')).toBe(src);
  });
  test('外部正文图片不能自行选择网络目的地；危险 href 与原始 HTML 仅文本', () => {
    expect(inlineReport('![坏图](https://arbitrary.example/tracker)')[0]).toEqual({kind:'image',text:'坏图',id:undefined});
    expect(inlineReport('[点开](javascript:alert)')[0]).toEqual({kind:'text',text:'点开'});
    expect(inlineReport('[点开](data:text/html,fixture)')[0]).toEqual({kind:'text',text:'点开'});
    expect(inlineReport('<img src=x onerror="fixture()">')).toEqual([{kind:'text',text:'<img src=x onerror="fixture()">'}]);
    for(const url of ['data:image/png,marker','javascript:x','file:///tmp/image','https://user@r2.example/a','http://localhost:8844/a','//example.com/a'])
      expect(approvedImage({...a,downloadUrl:url}, 'https://company.example')).toBeUndefined();
    expect(approvedImage({...a,downloadUrl:'http://127.0.0.1:8844/a'},'http://127.0.0.1:8844')).toBe('http://127.0.0.1:8844/a');
  });
  test('存在同机提示但缺签名时不读取本地路径；已淘汰文本保留', () => {
    const expired={assetId:id,localHint:{hostId:'fixture',path:'/screens/proof.png'}};
    expect(approvedImage(expired,'https://company.example')).toBeUndefined();
    expect(reportSource('正文。\n[图片已淘汰，报告正文保留]',[expired])).toBe('正文。\n[图片已淘汰，报告正文保留]');
    expect(presentText('loginUrl=https://auth.example/api/agent-login?value=fake')).not.toContain('value=fake');
    expect(presentText('https://other.example/page?X-Amz-Signature=test')).not.toContain('Signature');
  });
  test('标题、列表、表格、引用、代码与行内标记分别渲染', () => {
    const body=['# 验收','1. 操作','2. 验证','', '|结果|说明|','|---|---|','|通过|无错误|','> 隔离环境','```ts','<script>fixture()</script>','```','完成'].join('\n');
    const blocks=blockReport(body);
    expect(blocks.map(b=>b.kind)).toEqual(['heading','list','table','quote','code','paragraph']);
    expect(blocks[4]).toEqual({kind:'code',text:'<script>fixture()</script>'});
    expect(inlineReport('**通过** / `status`').map(x=>x.kind)).toEqual(['strong','text','code']);
  });
});
