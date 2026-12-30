import { expect,test } from 'bun:test';
import { platform,tmpdir } from 'node:os';
import { mkdtempSync,writeFileSync,symlinkSync,chmodSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { compileControlledCommand, type ControlledCommandPolicy } from '../src/cloud/controlled-command.ts';
import { controlledSshArgv, executeControlledCommand, redactControlledOutput, type ControlledTarget } from '../src/cloud/controlled-host-exec.ts';

const linux:ControlledCommandPolicy={platform:'linux',services:['sck-owner-backend.service'],healthUrls:['http://127.0.0.1:39125/healthz','https://l.maplayer.top/health']};
const target:ControlledTarget={kind:'ssh',platform:'linux',address:'fixture.example.invalid',user:'sck-agent',
  keyPath:'/tmp/synthetic-key-only',knownHostsPath:'/tmp/synthetic-known-hosts-only'};

test('fixed SSH transport and remote env+timeout, never forward raw commands or arbitrary destinations',()=>{
  const plan=compileControlledCommand('journalctl -u sck-owner-backend.service -n 20 | wc -l',linux);
  const argv=controlledSshArgv(plan,linux,target,30);
  expect(argv.slice(0,3)).toEqual(['-F','/dev/null','-T']);
  for(const option of ['BatchMode=yes','StrictHostKeyChecking=yes','UserKnownHostsFile=/tmp/synthetic-known-hosts-only','IdentityAgent=none',
    'ProxyCommand=none','ProxyJump=none','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','PermitLocalCommand=no','RequestTTY=no'])
    expect(argv).toContain(option);
  expect(argv.at(-2)).toBe('sck-agent@fixture.example.invalid');
  const remote=argv.at(-1)!;
  expect(remote).toContain("'/usr/bin/env' '-i'");
  expect(remote).toContain("'/usr/bin/timeout' '--signal=KILL' '30s'");
  expect(remote).toContain("'--output-fields=PRIORITY'");
  expect(remote).not.toContain('MESSAGE');expect(remote).not.toContain('wc');
  expect(()=>controlledSshArgv(plan,linux,{...target,user:'root'})).toThrow();
  expect(()=>controlledSshArgv(plan,linux,{...target,knownHostsPath:undefined})).toThrow();
  const https=controlledSshArgv(compileControlledCommand('curl https://l.maplayer.top/health',linux),linux,target).at(-1)!;
  expect(https).toContain("'/usr/bin/curl' '--disable' '--noproxy' '*' '--proto' '=https' '--proto-redir' '=https'");
  expect(https).toContain("'--no-location' '--max-redirs' '0'");expect(https).not.toContain("'--insecure'");expect(https).not.toContain("'--data'");
  expect(controlledSshArgv(compileControlledCommand('version',linux),linux,target).at(-1)).toContain("'http://127.0.0.1:39125/healthz'");
  expect(controlledSshArgv(compileControlledCommand('df -h',linux),linux,target).at(-1)).toContain("'--output=size,used,avail,pcent'");

});

test('missing trusted SSH key metadata fails closed before contacting any remote host',async()=>{
  const plan=compileControlledCommand('uname',linux);
  await expect(executeControlledCommand(plan,linux,target)).rejects.toMatchObject({code:'not_configured'});
});

test('untrusted symlink and overly permissive SSH key metadata fail before any remote attempt',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'controlled-ssh-fixture-'));
  try{
    const key=join(dir,'fake-key'),known=join(dir,'fake-hosts'),link=join(dir,'link-hosts');
    writeFileSync(key,'not-a-real-key',{mode:0o600});writeFileSync(known,'not-a-real-known-host',{mode:0o644});
    symlinkSync(known,link);
    const plan=compileControlledCommand('uname',linux);
    await expect(executeControlledCommand(plan,linux,{...target,keyPath:key,knownHostsPath:link})).rejects.toMatchObject({code:'not_configured',details:{need:['ssh_trust']}});
    chmodSync(key,0o644);
    await expect(executeControlledCommand(plan,linux,{...target,keyPath:key,knownHostsPath:known})).rejects.toMatchObject({code:'not_configured',details:{need:['ssh_trust']}});
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('output defense masks synthetic credential shapes, signed URL parameters and loginUrl',()=>{
  const inputs=['Bearer syntheticbearer0987654321','github_pat_synthetic_example_123456789','ghp_synthetic_example123456789',
    'sk-synthetic_example123456789','https://user:synthetic-credential@fixture.invalid/health',
    'https://fixture.invalid/health?X-Amz-Signature=synthetic-signed-123','https://fixture.invalid/health?sig=synthetic-short-signature',
    'loginUrl=https://fixture.invalid/login-once-value'];
  for(const input of inputs){const output=redactControlledOutput(input);expect(output).not.toContain('synthetic');expect(output).not.toContain('login-once-value');}
});

const actual=platform()==='darwin'?'darwin':'linux' as const;
const local:ControlledTarget={kind:'local-runner',platform:actual,runtime:{version:'1.2.3',sha:'a'.repeat(40)}};
test('actual local OS, version, disk, fixed process table and safe pipeline run without exposing argv/environment',async()=>{
  const policy:ControlledCommandPolicy={platform:actual};
  const run=(input:string)=>executeControlledCommand(compileControlledCommand(input,policy),policy,local,10);
  if(process.getuid?.()===0){await expect(run('uname')).rejects.toMatchObject({code:'not_configured'});return;}
  const version=await run('version');expect(version.stdout).toContain('version=1.2.3');expect(version.stdout).toContain('sha='+'a'.repeat(40));
  const os=await run('uname');expect(os.exitCode).toBe(0);expect(os.stdout).toContain('os='+actual);
  const uptime=await run('uptime');expect(uptime.stdout).toMatch(/uptimeSeconds=\d+/);
  const disk=await run('df -h');expect(disk.stdout).toMatch(/availableKiB=\d+/);
  if(actual==='linux'){const git=await run('git --version');expect(git.exitCode).toBe(0);expect(git.stdout).toMatch(/git version=\d+\.\d+\.\d+/);}
  const ps=await run('ps | head -n 3');expect(ps.exitCode).toBe(0);expect(ps.stdout.trim().split('\n').length).toBeLessThanOrEqual(3);
  for(const line of ps.stdout.trim().split('\n'))if(line)expect(line).toMatch(/^pid=\d+ ppid=\d+ state=[A-Za-z<>+-]+$/);
  expect(ps.stderr).toBe('');expect(ps.stdout).not.toContain('PATH=');
  await expect(executeControlledCommand(compileControlledCommand('uname',policy),policy,local,0)).rejects.toMatchObject({code:'invalid'});
  await expect(executeControlledCommand({kind:'os-version',pipeline:[],source:'env'},policy,local)).rejects.toMatchObject({code:'forbidden'});
});

test('actual synthetic loopback HTTP listener: typed projection, no headers/cookies/query, no redirects, total byte cap, timeout',async()=>{
  if(process.getuid?.()===0){await expect(executeControlledCommand(compileControlledCommand('uname',{platform:actual}),{platform:actual},local)).rejects.toMatchObject({code:'not_configured'});return;}
  const marker='fixture-private-value-6971';
  let mode:'ok'|'redirect'|'oversize'|'slow'='ok',calls=0,offPath=0;
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
    calls++;
    if(new URL(req.url).pathname!=='/healthz'){offPath++;return new Response(marker);}
    expect(new URL(req.url).search).toBe('');expect(req.method).toBe('GET');
    expect(req.headers.get('authorization')).toBeNull();expect(req.headers.get('cookie')).toBeNull();
    if(mode==='redirect')return new Response(null,{status:302,headers:{location:'/forbidden-fixture'}});
    if(mode==='oversize')return Response.json({ok:true,secret:marker.repeat(6000)});
    if(mode==='slow')return new Promise<Response>(done=>setTimeout(()=>done(Response.json({ok:true})),1600));
    return Response.json({ok:true,ready:true,version:'1.2.3',sha:'b'.repeat(40),surrealdb:'up',config:{ok:true,private:marker},token:marker,customer:{private:marker}},
      {headers:{'set-cookie':'fixture='+marker}});
  }});
  try{
    const url='http://127.0.0.1:'+server.port+'/healthz',policy:ControlledCommandPolicy={platform:actual,healthUrls:[url]};
    if(actual==='linux'){
      const sockets=await executeControlledCommand(compileControlledCommand('ss -ltn',policy),policy,local,3);
      expect(sockets.exitCode).toBe(0);expect(sockets.stdout).toContain('LISTEN port='+server.port+'\n');
      expect(sockets.stdout.trim().split('\n').every(line=>/^LISTEN port=\d+$/.test(line))).toBe(true);
    }
    const plan=compileControlledCommand('curl -fsS '+url,policy);
    const result=await executeControlledCommand(plan,policy,local,3);
    expect(result.exitCode).toBe(0);expect(result.stdout).toContain('http_status=200');expect(result.stdout).toContain('ok=true');
    expect(result.stdout).toContain('version=1.2.3');expect(result.stdout).toContain('sha='+'b'.repeat(40));expect(result.stdout).toContain('surrealdb=up');expect(result.stdout).toContain('config.ok=true');expect(JSON.stringify(result)).not.toContain(marker);
    mode='redirect';const redir=await executeControlledCommand(plan,policy,local,3);
    expect(redir.exitCode).not.toBe(0);expect(offPath).toBe(0);
    mode='oversize';const large=await executeControlledCommand(plan,policy,local,3);
    expect(large.truncated).toBe(true);expect(Buffer.byteLength(large.stdout)+Buffer.byteLength(large.stderr)).toBeLessThanOrEqual(65536);
    expect(JSON.stringify(large)).not.toContain(marker);
    mode='slow';const slow=await executeControlledCommand(plan,policy,local,1);
    expect(slow.timedOut).toBe(true);expect(slow.exitCode).toBeNull();expect(calls).toBe(4);expect(offPath).toBe(0);
  }finally{server.stop(true);}
},15000);
