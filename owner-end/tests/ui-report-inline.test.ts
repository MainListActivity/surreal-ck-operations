import {expect,test} from 'bun:test';
import type {VNode} from 'preact';
import {inlineReport,reportSource} from '../src/ui/coordination-report.ts';
import {renderReportInline} from '../src/ui/CoordinationReport.tsx';

type Node=VNode<{children?:unknown;href?:string;dangerouslySetInnerHTML?:unknown}>;
const vnode=(value:unknown)=>value as Node;
function tags(n:unknown):string[]{
 if(Array.isArray(n))return n.flatMap(tags);
 if(n&&typeof n==='object'&&'type' in n){
   const v=vnode(n);return [...(typeof v.type==='string'?[v.type]:[]),...tags(v.props.children)];
 }
 return [];
}
test('真实共享 Preact 渲染节点：加粗内代码有嵌套标签，不残留反引号',()=>{
 const nodes=renderReportInline('**`code`** / __`a_b`__ / **前缀 `x*y` 后缀**');
 const strong=vnode(nodes[0]),code=vnode((strong.props.children as unknown[])[0]);
 expect(strong.type).toBe('strong');
 expect(code.type).toBe('code');expect(code.props.children).toBe('code');
 expect(tags(nodes)).toEqual(['strong','code','strong','code','strong','code']);
 expect(inlineReport('**`x*y`**')).toEqual([{kind:'strong',text:'`x*y`',children:[{kind:'code',text:'x*y'}]}]);
});
test('嵌套内容始终走有限安全 AST，原始 HTML/危险协议仅作文本',()=>{
 const malicious='**<img src=x onerror=fixture()>** **`<script>fixture()</script>`** **[click](javascript:fixture)**';
 const nodes=renderReportInline(reportSource(malicious,[]));
 expect(tags(nodes)).toEqual(['strong','strong','code','strong']);
 const first=vnode(nodes[0]);expect(first.props.children).toEqual(['<img src=x onerror=fixture()>']);
 expect(first.props.dangerouslySetInnerHTML).toBeUndefined();
 const second=vnode(nodes[2]);expect(vnode((second.props.children as unknown[])[0]).props.children).toBe('<script>fixture()</script>');
 expect(tags(renderReportInline('**[safe](https://fixture.invalid/report)**'))).toEqual(['strong','a']);
 expect(tags(renderReportInline('**[bad](data:text/html,fixture)**'))).toEqual(['strong']);
 expect(tags(renderReportInline('**`<img onerror=fixture()>`**'))).toEqual(['strong','code']);
});
