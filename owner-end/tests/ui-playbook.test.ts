import {expect,test} from 'bun:test';
import {draftError,layerText,limitFor,previewDraft} from '../src/ui/playbook.ts';
import {filterArgs,filtersOf} from '../src/ui/coordination-tasks.ts';
import {pendingRequestsOf} from '../src/ui/daily-reports.ts';
import {hrefOf,routeOf} from '../src/ui/model.ts';
import {safeReturnHash} from '../src/ui/safe-return-hash.ts';
import {BACKEND_OWNER_COMMANDS} from '../src/command-routing.ts';
const layers={global:' x\n',scenes:{'product.iterate':'迭代'},projects:{b:'乙',a:'甲'}};
test('规范拼装按 scope 和项目去重排序，严格保留 Markdown 空白，不修改源层',()=>{
  expect(previewDraft(layers,'product.iterate',['b','a','b'])).toBe(' x\n\n\n迭代\n\n甲\n\n乙');
  expect(previewDraft(layers,'product.ops',['a','missing'],{target:{layer:'project',key:'a'},value:'临时'})).toBe(' x\n\n\n临时');
  expect(previewDraft(layers,'company.self_upgrade',[],{target:{layer:'scene',key:'product.iterate'},value:'另一场景'})).toBe(' x\n');
  expect(previewDraft(layers,'product.ops',[],{target:{layer:'global'},value:'<b>原文</b>'})).toBe('<b>原文</b>');
  expect(layerText(layers,{layer:'project',key:'toString'})).toBe('');
  expect(layers.projects.a).toBe('甲');
});
test('按 Unicode 字数检验边界，清除须传 null 而非空正文',()=>{
  expect(draftError('global','📌'.repeat(4000))).toBe('');
  expect(draftError('scene','字'.repeat(2001))).not.toBe('');
  expect(draftError('project','\n\t  ')).not.toBe('');expect(limitFor('project')).toBe(2000);
});
test('协调席位可深链过滤，历史入口及经过登录的模板层恢复；不扩大之外的可返回地址',()=>{
  const filter=filterArgs(filtersOf({coordinatorId:'codex:thread_01.abc'}),'all');
  const path=hrefOf('coordination-tasks','t-1',filter);
  expect(safeReturnHash(path)).toBe(path);expect(routeOf(path).params).toEqual(filter);
  const alias='#coord-tasks?view=playbook&layer=project&scope=product.iterate&projectKey=sck_company';
  expect(safeReturnHash(alias)).toBe(alias);expect(routeOf(alias).page).toBe('coordination-tasks');
  for(const q of ['coordinatorId=a%2Fb','coordinatorId=a%0D%0A','coordinatorId=a+b','view=unknown','projectKey=x%3A%2F%2Fhost'])expect(safeReturnHash('#coordination-tasks?'+q)).toBeUndefined();
});
test('同一协调者同批催报的多席位不合并，历史无 ID 与 default 去重',()=>{
  const r={requestId:'rq',date:'2026-12-30',requestedAt:'',coordinatorSub:'same',state:'pending' as const};
  const page={pendingRequests:[r,{...r,coordinatorId:'default'},{...r,coordinatorId:'thread_A'},{...r,coordinatorId:'session_B'}],pendingCount:3,coordinators:[]};
  expect(pendingRequestsOf([page,page])).toHaveLength(3);
});
test('老板规范读取/写入和管理席位不在浏览器直接执行',()=>{
  for(const k of ['mcp.playbook.get','mcp.playbook.set','mcp.coordination.seat.list','mcp.coordination.seat.rebind','mcp.coordination.seat.close'])expect(BACKEND_OWNER_COMMANDS.has(k)).toBe(true);
});
