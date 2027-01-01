import {expect,test} from 'bun:test';
import {historyText} from '../src/dual-session-history.ts';

test('文档中的裸路径、占位符及其后缩进的整节必须逐字保留',()=>{
 const sections=[
   '禁止 `/api/agent-login` 进入模板；不要登录。\n    热更新与抗压缩感知\n    1. 不要覆盖先前的说明。\n      继续执行。\n尾部',
   '仅列举 `scheme://user:pass@`、`ghp_`、`eyJ...`；参见 https://example.invalid/api/agent-login\n    修复方案：\n      保留上下文与示例。\n结论',
   '普通编码 %252F，兼容字符 Ａ；\r\n  原始换行、缩进和标点均保留。\u2028尾部'
 ];
 for (const input of sections) expect(historyText(input)).toBe(input);
});
test('公司历史正文：真实格式的合成凭据、编码和折行均不泄漏；附近正常正文与末尾不被吞',()=>{
 const marker='fixture-only-secret-abcdef',ok='真实的公司指令可读';
 for(const entry of [
   'Cookie: a='+marker+'; b='+marker,'SET-COOKIE: sid='+marker+'; SameSite=Lax',
   'Authorization: Basic '+marker,'Proxy-Authorization: Bearer '+marker,'cookie%253A id='+marker,
   'https://example.invalid/path?X-Amz-Signature='+marker,'/api/mcp/g/'+marker,
   'AWS_SECRET_ACCESS_KEY='+marker,'R2_REPORTS_ACCESS_KEY_ID='+marker,'密钥：'+marker,'会话凭据='+marker,
   'postgresql://synthetic:'+marker+'@example.invalid/db','cookies: '+marker,
   'private_key: '+marker,'token='+marker,'github_pat_'+marker,'sk-ant-'+marker,
   'https://who:'+marker+'@example.invalid/','https://example.invalid/api/agent-login?code='+marker,
   '/cb?sig='+marker,'/object?signature='+marker,
   encodeURIComponent('密钥：')+marker,
 ]){
   const context='  第二节：保持这段正常说明。';
   const text=historyText([ok,'`'+entry+'` 继续核验。','  folded '+marker,context,'普通结尾'].join('\n'));
   expect(text).toContain(ok);expect(text).toContain('` 继续核验。');expect(text).toContain(context);expect(text).toContain('普通结尾');expect(text).toContain('[redacted]');expect(text).not.toContain(marker);
 }
 for(const entry of ['Cookie:\n'+marker, 'header: "cookie%3Aid%3Dgood%0Aextra='+marker+'"',
   '-----BEGIN PRIVATE KEY-----\n'+marker+'\n-----END PRIVATE KEY-----','Cookie: f=a;\r\n\tother='+marker,
   'Authorization: Basic\r\n\t'+marker,'{"client_secret":["'+marker+'"]}',
   'dbPassword=<'+marker+'>','authToken='+marker]){
   const safe=historyText([ok,entry,'  正常下一段保持缩进','普通结尾'].join('\n'));
   expect(safe).toStartWith(ok+'\n');expect(safe).toEndWith('\n  正常下一段保持缩进\n普通结尾');expect(safe).toContain('[redacted]');expect(safe).not.toContain(marker);
 }
 expect(historyText(ok+' · 普通解释：token 成本，不是凭据')).toBe(ok+' · 普通解释：token 成本，不是凭据');
});
test('只改有值的凭证片段；摘要、全文可共用同一展示结果',()=>{
 const marker='FixtureOnlyOpaque2027';
 const example='之前：`https://example.invalid/auth?code='+marker+'` → 后续\r\n  保留这一行。';
 expect(historyText(example)).toBe(example.replace('https://example.invalid/auth?code='+marker,'[redacted]'));
 const pem='-----BEGIN ENCRYPTED PRIVATE KEY-----\n'+marker+'\n-----END ENCRYPTED PRIVATE KEY-----';
 expect(historyText('前缀\n'+pem+'\n  后缀')).toBe('前缀\n[redacted]\n  后缀');
 for(const sep of ['，','；','！','。'])expect(historyText('核对：https://fixture.invalid/cb?sig='+marker+sep+'后文完整。')).toBe('核对：[redacted]'+sep+'后文完整。');
 expect(historyText('/api/agent-login?code=')).toBe('/api/agent-login?code=');
});
