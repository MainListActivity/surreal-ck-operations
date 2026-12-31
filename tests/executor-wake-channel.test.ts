import {describe,expect,test} from 'bun:test';
import {parseExecutorWakeChannel as parse, executorWakeChannelView as view,isPublicWakeAddress} from '../src/executor-wake-channel.ts';
import {parseDualIdentityFields, parseMcpPrincipalRow,displayMcpPrincipal} from '../src/mcp-principals.ts';

describe('owner wake-channel immutable configuration',()=>{
 const hook={kind:'webhook',url:'https://wake.example.org/dedicated-route?registration=hidden-fixture',authHeaderSecretRef:'ONLY_SYNTHETIC_ALIAS'} as const;
 const bridge={kind:'runner_web_bridge',runnerId:'native:mac-native',adapter:'ego_browser',spaceName:'隔离空间 A',tabTitleIncludes:'验收',urlPrefix:'https://example.org/work/'} as const;
 test('configuration retains exact protected destination, but all views expose only host, and old omitted is pull-only',()=>{
  expect(parse(hook)).toEqual(hook);expect(view(hook)).toEqual({kind:'webhook',configured:true,host:'wake.example.org'});
  expect(parse(null)).toEqual({kind:'pull_only'}); expect(view(undefined)).toEqual({kind:'pull_only'});
  expect(view(bridge)).toEqual({...bridge,configured:true});
  const p=parseMcpPrincipalRow({sub:'exec1',enabled:true,providers:['cloud-agent'],cloudAgent:{scope:'product.ops',tenantId:'t1',identityKey:'test1',identity:'executor',wakeChannel:hook}});
  expect(p?.cloudAgent?.wakeChannel).toEqual(hook);
  expect(JSON.stringify(displayMcpPrincipal(p!))).not.toContain('dedicated-route');
 });
 test('only executor may configure, not even a null field on a coordinator; invalid storage cannot become legacy',()=>{
   expect(()=>parseDualIdentityFields({identity:'coordinator',wakeChannel:null})).toThrow();
   expect(()=>parseDualIdentityFields({wakeChannel:hook})).toThrow();
   const p=parseMcpPrincipalRow({sub:'wrong',enabled:true,providers:['company-coordinator'],cloudAgent:{scope:'product.ops',tenantId:'t',identityKey:'k',identity:'coordinator',wakeChannel:hook}});
   expect(p?.enabled).toBe(false);
 });
 test('lexical destination gate: canonical HTTPS/public, rejection independent of DNS',()=>{
   for(const url of ['https://127.1/h','https://0x7f000001/','https://[::ffff:127.0.0.1]/','https://[::1]/','https://[fd00::1]/',
       'https://169.254.169.254/','https://10.0.3.1/','https://100.127.255.255/','https://localhost./','https://svc.local/',
       'https://instance-data.ec2.internal/','http://example.org/','file:///tmp/test','https://name@example.org/','https://example.org/#fragment',
       'https://example.org/%0d%0a','https://single-label/']){
     expect(()=>parse({...hook,url})).toThrow();
   }
   for(const ip of ['0.0.0.0','192.0.2.1','224.0.0.2','100.64.0.1','::','2001:db8::123','2002::3','fe80::1','::ffff:a00:1','64:ff9b::1','168.63.129.16'])expect(isPublicWakeAddress(ip)).toBe(false);
   expect(isPublicWakeAddress('1.1.1.1')).toBe(true);
   expect(isPublicWakeAddress('2606:4700:4700::1111')).toBe(true);
 });
 test('runner public selectors and strict variant keys; no userinfo/query/fragment/script/free command or secret value',()=>{
   for(const extra of [{spaceName:'a\ncontrol'},{tabTitleIncludes:''},{spaceName:'a'.repeat(81)},{runnerId:'native:../x'},
      {adapter:'shell'},{shell:'example'},{urlPrefix:'https://example.org/r?challenge=sample'},{urlPrefix:'https://u:p@example.org/'},
      {urlPrefix:'javascript:void(0)'},{urlPrefix:'https://192.168.1.1/'}])expect(()=>parse({...bridge,...extra})).toThrow();
   for(const extra of [{authHeaderSecretRef:'/private/path'},{authHeaderSecretRef:'value with spaces'},{authorization:'example'}])expect(()=>parse({...hook,...extra})).toThrow();
 });
});
