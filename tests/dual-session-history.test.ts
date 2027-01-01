import {expect,test} from 'bun:test';
import {historyText} from '../src/dual-session-history.ts';

test('公司历史正文在生成预览/长度前脱敏：头整行及折行、编码、凭据查询与多行私钥',()=>{
 const marker='fixture-only-secret-abcdef',ok='真实的公司指令可读';
 for(const entry of [
   'Cookie: a='+marker+'; b='+marker,'SET-COOKIE: sid='+marker+'; SameSite=Lax',
   'Authorization: Basic '+marker,'Proxy-Authorization: Bearer '+marker,'cookie%253A id='+marker,
   'https://example.invalid/path?X-Amz-Signature='+marker,'/api/mcp/g/'+marker,
   'AWS_SECRET_ACCESS_KEY='+marker,'R2_REPORTS_ACCESS_KEY_ID='+marker,'密钥：'+marker,'会话凭据='+marker,
   'postgresql://synthetic:'+marker+'@example.invalid/db','cookies: '+marker,
   'private_key: '+marker,'token='+marker,'github_pat_'+marker,'sk-ant-'+marker,
   'https://who:'+marker+'@example.invalid/','https://example.invalid/api/agent-login?code='+marker,
 ]){
   const text=historyText([ok,entry,'  folded '+marker,'普通结尾'].join('\n'));
   expect(text).toContain(ok);expect(text).toContain('普通结尾');expect(text).toContain('[redacted]');expect(text).not.toContain(marker);
 }
 for(const text of [`Cookie:\n${marker}`,`header: "cookie%3Aid%3Dgood%0Aextra=${marker}"`,`-----BEGIN PRIVATE KEY-----\n${marker}\n-----END PRIVATE KEY-----`])
   expect(historyText(text)).toBe('[redacted]');
 expect(historyText(ok+' · 普通解释：token 成本，不是凭据')).toBe(ok+' · 普通解释：token 成本，不是凭据');
});
