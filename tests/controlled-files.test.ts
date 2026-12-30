import { expect,test } from 'bun:test';
import { chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync,realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir,platform } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { compileControlledCommand,type ControlledCommandPolicy } from '../src/cloud/controlled-command.ts';
import { executeControlledFileProjection } from '../src/cloud/controlled-files.ts';
import { storeCloudAssetResult } from '../src/cloud/ops-jobs.ts';
import { holdRegisteredPath } from '../src/cloud/controlled-dirfd.ts';

const os=platform()==='darwin'?'darwin':'linux';
// This fixture deliberately uses a runner-owned, non-group-writable root,
// NOT /tmp (a writable ancestor). No privilege changes or root operations.
function fixture(){
  const parent=realpathSync(process.env.SCK_TEST_CONTROLLED_FILES_ROOT??homedir());
  const root=mkdtempSync(join(parent,'sck-diag-fixture-'));
  return {root,close:()=>rmSync(root,{recursive:true,force:true})};
}
const run=(command:string,policy:ControlledCommandPolicy)=>executeControlledFileProjection(compileControlledCommand(command,policy),policy);
const noConfig={code:'not_configured'};

test('actual same uid dirfd log, release listing, current symlink and stat; external/special paths rejected',async()=>{
  const {root,close}=fixture();
  try{
    const logs=join(root,'logs'),release=join(root,'plugin-releases'),version='a'.repeat(40),runtime=join(release,version,'runtime');
    mkdirSync(logs,{mode:0o700});mkdirSync(runtime,{recursive:true,mode:0o700});
    const log=join(logs,'native.log');writeFileSync(log,'2026-12-30T12:00:00Z ERROR synthetic handshake failed\n2026-12-30T12:01:00Z INFO service ready\n',{mode:0o600});
    symlinkSync('plugin-releases/'+version+'/runtime',join(root,'current'));
    const p:ControlledCommandPolicy={platform:'darwin',logFiles:{runner:{root:logs,path:log}},directories:{logs:{root,path:logs},releases:{root,path:release},current:{root,path:join(root,'current')}}};
    expect((await run('tail -n 2 runner',p)).stdout).toContain('synthetic handshake failed');
    const listing=await run('ls -la releases',p);
    expect(listing.stdout).toContain('directory '+version);expect(listing.stdout).toContain('directories=1');expect(listing.truncated).toBe(false);
    expect((await run('stat releases',p)).stdout).toContain('kind=directory');
    const linkResult=await run('readlink current',p),statResult=await run('stat current',p);
    expect(linkResult.stdout).toContain('target=plugin-releases/'+version+'/runtime');
    expect(statResult.stdout).toContain('targetKind=directory');
    for(const projected of [linkResult,statResult]){
      const saved=JSON.parse(storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,stderr:'',...projected}));
      expect(saved.stdout).toContain('target=plugin-releases/'+version+'/runtime');
      expect(saved.stdout).toBe(projected.stdout);
    }
    chmodSync(log,0o620);await expect(run('tail -n 2 runner',p)).rejects.toMatchObject(noConfig);chmodSync(log,0o600);
    chmodSync(logs,0o720);await expect(run('tail -n 2 runner',p)).rejects.toMatchObject(noConfig);chmodSync(logs,0o700);
    const hard=join(logs,'copy.log');linkSync(log,hard);await expect(run('tail -n 2 runner',p)).rejects.toMatchObject(noConfig);rmSync(hard);
    const link=join(logs,'escape.log');symlinkSync(log,link);
    await expect(run('tail -n 2 runner',{...p,logFiles:{runner:{root:logs,path:link}}})).rejects.toMatchObject(noConfig);
    rmSync(join(root,'current'));symlinkSync(logs,join(root,'current'));
    await expect(run('readlink current',p)).rejects.toMatchObject(noConfig);
    for(const banned of ['private','vault','credentials','.env.local','.ssh','.aws','mysecret','mytoken','mykey']){
      expect(()=>compileControlledCommand('stat banned',{platform:os,directories:{banned:{root,path:join(root,banned)}}})).toThrow();
    }
  }finally{close();}
});
test('changed ancestor and replaced target cannot return bytes from held fd path',async()=>{
  const {root,close}=fixture();
  try{
    const logs=join(root,'logs'),file=join(logs,'native.log'),moved=join(root,'old-logs'),other=join(root,'alternate');
    mkdirSync(logs,{mode:0o700});mkdirSync(other,{mode:0o700});
    writeFileSync(file,'fixture safe line\n',{mode:0o600});writeFileSync(join(other,'native.log'),'synthetic alternate marker\n',{mode:0o600});
    const heldRoot=await holdRegisteredPath(logs,'directory','safe_log_source');
    const held=await holdRegisteredPath(file,'file','safe_log_source',[heldRoot]);
    try{
      renameSync(logs,moved);symlinkSync(other,logs);
      expect(()=>held.read(4096)).toThrow();
      // An attacker replacing the registered root with a different real
      // directory (not a symlink) must also fail the held-root match.
      rmSync(logs);renameSync(other,logs);
      await expect(holdRegisteredPath(file,'file','safe_log_source',[heldRoot])).rejects.toMatchObject(noConfig);
      renameSync(logs,other);renameSync(moved,logs);
      const old=join(logs,'rotated.log');renameSync(file,old);writeFileSync(file,'new fixture\n',{mode:0o600});
      expect(()=>held.read(4096)).toThrow();
    }finally{held.close();heldRoot.close();}
  }finally{close();}
});
test('tail boundary never returns partial synthetic private block; later log record preserved',async()=>{
  const {root,close}=fixture();
  try{
    const logs=join(root,'logs');mkdirSync(logs,{mode:0o700});const path=join(logs,'native.log');
    const fragment='SYNTHETIC_PRIVATE_FRAGMENT';
    writeFileSync(path,'-----BEGIN PRIVATE KEY-----\n'+('Q'.repeat(90)+'\n').repeat(1000)+fragment+'\n-----END PRIVATE KEY-----\n2026-12-30T12:00:00Z ERROR socket refused\npartial-no-newline',{mode:0o600});
    const r=await run('tail -n 5 runner',{platform:'darwin',logFiles:{runner:{root:logs,path}}});
    expect(r.truncated).toBe(true);expect(r.stdout).not.toContain(fragment);expect(r.stdout).not.toContain('QQQQ');
    expect(r.stdout).not.toContain('partial-no-newline');expect(r.stdout).toContain('socket refused');
  }finally{close();}
});
test('loose real commit objects with digest verification, no config, no arbitrary worktree status',async()=>{
  const {root,close}=fixture();
  try{
    const repo=join(root,'operations'),git=join(repo,'.git'),ref=join(git,'refs','heads','main'),objects=join(git,'objects');
    mkdirSync(join(git,'refs','heads'),{recursive:true,mode:0o700});mkdirSync(objects,{mode:0o700});
    const object=(msg:string,parent?:string)=>{
      const body='tree '+'b'.repeat(40)+'\n'+(parent?'parent '+parent+'\n':'')+'author Example <example@example.invalid> 1 +0000\ncommitter Example <example@example.invalid> 1 +0000\n\n'+msg+'\n';
      const bytes=Buffer.from('commit '+Buffer.byteLength(body)+'\0'+body);
      const sha=createHash('sha1').update(bytes).digest('hex'),dir=join(objects,sha.slice(0,2));
      if(!existsSync(dir))mkdirSync(dir,{mode:0o700});
      writeFileSync(join(dir,sha.slice(2)),deflateSync(bytes),{mode:0o600});return sha;
    };
    const first=object('initial fixture'),second=object('second fixture',first);
    writeFileSync(join(git,'HEAD'),'ref: refs/heads/main\n',{mode:0o600});writeFileSync(ref,second+'\n',{mode:0o600});
    // This config is never parsed/executed by the metadata implementation.
    writeFileSync(join(git,'config'),'[core]\n\tfsmonitor = ./unknown-helper\n',{mode:0o600});
    const p:ControlledCommandPolicy={platform:os,repositories:{operations:{root,path:repo}}};
    expect((await run('git -C operations rev-parse HEAD',p)).stdout).toBe('sha='+second);
    const log=await run('git -C operations log -n 2 --oneline',p);expect(log.stdout).toBe(second.slice(0,7)+' second fixture\n'+first.slice(0,7)+' initial fixture');
    await expect(run('git -C operations status --short',p)).rejects.toMatchObject(noConfig);
    // Valid zlib data under incorrect object hash must not be returned.
    writeFileSync(join(objects,second.slice(0,2),second.slice(2)),deflateSync(Buffer.from('commit 1\0z')),{mode:0o600});
    await expect(run('git -C operations log -n 2 --oneline',p)).rejects.toMatchObject(noConfig);
  }finally{close();}
});

test('real Git-created synthetic repository, compare clean oneline before adding hostile config; no helper invocation',async()=>{
  const {root,close}=fixture();
  try{
    const repo=join(root,'operations');mkdirSync(repo,{mode:0o700});
    const git=(args:string[])=>{
      const r=spawnSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Synthetic','-c','user.email=synthetic@example.invalid',...args],{
        cwd:repo,encoding:'utf8',timeout:10000,env:{PATH:'/usr/bin:/bin:/usr/local/bin',HOME:root,
          GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}});
      if(r.status!==0)throw Error('synthetic fixture Git failed');
      return r.stdout.trim();
    };
    git(['init','--initial-branch=main']);writeFileSync(join(repo,'fixture.txt'),'synthetic only\n',{mode:0o600});
    git(['add','fixture.txt']);git(['commit','-m','initial fixture']);
    writeFileSync(join(repo,'fixture.txt'),'synthetic second\n',{mode:0o600});
    git(['add','fixture.txt']);git(['commit','-m','second fixture']);
    const head=git(['rev-parse','HEAD']),expected=git(['log','-n','2','--oneline']);
    const p:ControlledCommandPolicy={platform:os,repositories:{operations:{root,path:repo}}};
    expect((await run('git -C operations rev-parse HEAD',p)).stdout).toBe('sha='+head);
    expect((await run('git -C operations log -n 2 --oneline',p)).stdout).toBe(expected);
    // A supported metadata reader never invokes Git after this deliberately
    // hostile repo config is introduced. The helper is a synthetic marker.
    const marker=join(root,'helper-called'),helper=join(root,'helper.sh');
    writeFileSync(helper,'#!/bin/sh\nprintf fixture > "'+marker+'"\n',{mode:0o700});
    git(['config','core.fsmonitor',helper]);
    expect((await run('git -C operations log -n 2 --oneline',p)).stdout).toBe(expected);
    await expect(run('git -C operations status --short',p)).rejects.toMatchObject(noConfig);
    expect(existsSync(marker)).toBe(false);
  }finally{close();}
});
