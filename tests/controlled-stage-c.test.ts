import { expect,test } from 'bun:test';
import { mkdtempSync,mkdirSync,chmodSync,writeFileSync,symlinkSync,readFileSync,rmSync,realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir,platform,totalmem } from 'node:os';
import { compileControlledCommand,type ControlledCommandPolicy } from '../src/cloud/controlled-command.ts';
import { controlledSshArgv,executeControlledCommand,type ControlledTarget } from '../src/cloud/controlled-host-exec.ts';
import { executeControlledFileProjection,projectSafeDiagnosticLine,projectSafeJournalMessages } from '../src/cloud/controlled-files.ts';
import { diagnosticLogLines } from '../src/cloud/diagnostic-log-redaction.ts';
import { executeControlledRestart,type RestartStep,type RestartObservation } from '../src/cloud/controlled-restart.ts';

const linux:ControlledCommandPolicy={platform:'linux',scope:'product.ops',services:['fixture-worker.service','fixture-alias.service','sshd.service'],
  restartableServices:['fixture-worker.service','fixture-alias.service','sshd.service'],logServices:['fixture-worker.service'],
  healthUrls:['https://fixture.maplayer.top/health']};
const ssh:ControlledTarget={kind:'ssh',platform:'linux',user:'sck-agent',address:'fixture.invalid',keyPath:'/tmp/synthetic-key',knownHostsPath:'/tmp/synthetic-hosts'};
const result=(stdout:string,exitCode:number|null=0,extra:Partial<RestartObservation>={}):RestartObservation=>({stdout,exitCode,timedOut:false,truncated:false,...extra});

test('stage C canonical restart adapter accepts only actual approved noncore Id and Names, no sudo or retries',async()=>{
  const plan=compileControlledCommand('systemctl restart fixture-worker.service',linux),steps:RestartStep[]=[];
  const ok=await executeControlledRestart(plan,linux,async step=>{
    steps.push(step);
    return step.args.includes('show')?result('Id=fixture-worker.service\nNames=fixture-worker.service fixture-alias.service\nLoadState=loaded\n'):result('');
  });
  expect(ok.exitCode).toBe(0);expect(ok.stdout).toContain('restart=completed');
  expect(steps).toHaveLength(2);expect(steps[0]!.args).toContain('--property=Id,Names,LoadState');
  expect(steps[1]).toEqual({bin:'/usr/bin/systemctl',args:['--no-pager','--no-ask-password','restart','--','fixture-worker.service']});
  for(const text of ['Id=sshd.service\nNames=fixture-worker.service sshd.service\nLoadState=loaded',
    'Id=fixture-worker.service\nNames=fixture-worker.service sshd.service\nLoadState=loaded',
    'Id=fixture-worker.service\nNames=fixture-worker.service other.service\nLoadState=loaded',
    'Id=fixture-worker.service\nNames=fixture-worker.service\nLoadState=not-found']){
    let calls=0;
    await expect(executeControlledRestart(plan,linux,async()=>{calls++;return result(text);})).rejects.toMatchObject({code:'forbidden'});
    expect(calls).toBe(1);
  }
  const permission=async(step:RestartStep)=>step.args.includes('show')?result('Id=fixture-worker.service\nNames=fixture-worker.service\nLoadState=loaded'):result('',1,{permissionDenied:true});
  await expect(executeControlledRestart(plan,linux,permission)).rejects.toMatchObject({code:'not_configured',details:{need:['service_restart_privilege'],exitCode:1}});
  const failure=await executeControlledRestart(plan,linux,async step=>step.args.includes('show')?result('Id=fixture-worker.service\nNames=fixture-worker.service\nLoadState=loaded'):result('',7));
  expect(failure.exitCode).toBe(7);expect(failure.stdout).not.toContain('completed');
  let calls=0;const timeout=await executeControlledRestart(plan,linux,async()=>{calls++;return result('',null,{timedOut:true});});
  expect(timeout.timedOut).toBe(true);expect(calls).toBe(1);
  const mac:ControlledCommandPolicy={platform:'darwin',scope:'product.ops',services:['org.fixture.worker'],restartableServices:['org.fixture.worker']};
  await expect(executeControlledRestart(compileControlledCommand('launchctl kickstart org.fixture.worker',mac),mac,async()=>{throw new Error('must not call mac command')})).rejects.toMatchObject({code:'not_configured',details:{need:['service_restart_privilege']}});
});

test('stage D fixed journal argv and synthetic registered logs retain real diagnostic text but hide credentials/customer fields',()=>{
  const plan=compileControlledCommand('journalctl -u fixture-worker.service -n 20 --since 30m',linux);
  const argv=controlledSshArgv(plan,linux,ssh).at(-1)!;
  expect(argv).toContain("'--output-fields=PRIORITY,MESSAGE'");expect(argv).toContain("'--since=-1800s'");
  const marker='synthetic-private-customer-marker';
  const safeLine=JSON.stringify({event:'connection_error',code:'timeout',count:2,at:'2026-12-30T12:00:00Z'});
  const raw=[{MESSAGE:safeLine,PRIORITY:'4'},{MESSAGE:JSON.stringify({event:'health',ok:true,customer:marker}),PRIORITY:'3'},
    {MESSAGE:'ERROR backend connection failed customer='+marker,PRIORITY:'4'}].map(x=>JSON.stringify(x)).join('\n');
  const projected=projectSafeJournalMessages(raw);
  expect(projected.valid).toBe(true);expect(projected.stdout).toContain('connection_error');expect(projected.stdout).toContain('"count":2');expect(projected.stdout).not.toContain(marker);
  expect(projected.stdout).toContain('ERROR backend connection failed');expect(projected.stdout.match(/\[redacted\]/g)?.length).toBe(2);
  expect(projectSafeJournalMessages(JSON.stringify({MESSAGE:safeLine,PRIORITY:'4',EXTRA:marker}))).toEqual({stdout:'',valid:false});
  expect(projectSafeDiagnosticLine('service ready')).toBe('service ready');
  expect(projectSafeDiagnosticLine('version=1.2.3 sha='+'a'.repeat(40))).toContain('version=1.2.3');
  expect(projectSafeDiagnosticLine('service ready customer='+marker)).not.toContain(marker);
});

test('stage D group-writable synthetic ancestor and symlink remain denied; actual synthetic text projection retained',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'sck-verify-fixture-')));
  try{
    chmodSync(root,0o770); // Same UID alone is no longer a deny reason; writable ancestor still is.
    const logs=join(root,'logs');mkdirSync(logs);const path=join(logs,'work.log');
    const marker='synthetic-file-marker-never-output';
    writeFileSync(path,['service ready',JSON.stringify({event:'heartbeat',count:3,status:'ok'}),'password='+marker].join('\n'));
    // Read only the fixture THIS TEST CREATED to exercise its real safety
    // projection as a single batch. Production path access refuses the
    // group-writable ancestor; the new positive path has dedicated tests.
    const projected=diagnosticLogLines(readFileSync(path,'utf8'),500).join('\n');
    expect(projected).toContain('service ready');expect(projected).toContain('"count":3');expect(projected).not.toContain(marker);
    const mac:ControlledCommandPolicy={platform:'darwin',logFiles:{'fixture-log':{root:logs,path}}};
    await expect(executeControlledFileProjection(compileControlledCommand('tail -n 3 fixture-log',mac),mac)).rejects.toMatchObject({code:'not_configured',details:{need:['safe_log_source']}});
    const linked=join(logs,'linked.log');symlinkSync(path,linked);
    const bad:ControlledCommandPolicy={platform:'darwin',logFiles:{'fixture-link':{root:logs,path:linked}}};
    await expect(executeControlledFileProjection(compileControlledCommand('tail -n 1 fixture-link',bad),bad)).rejects.toMatchObject({code:'not_configured'});
    const actual=platform()==='darwin'?'darwin':'linux';
    const policy:ControlledCommandPolicy={platform:actual,directories:{fixture:{root,path:logs}},repositories:{repo:{root,path:logs}}};
    const target:ControlledTarget={platform:actual,kind:'local-runner'};
    if(process.getuid?.()!==0){
      for(const command of ['ls -la fixture','stat fixture','readlink fixture'])
        await expect(executeControlledCommand(compileControlledCommand(command,policy),policy,target)).rejects.toMatchObject({code:'not_configured',details:{need:['safe_file_root']}});
      for(const command of ['git -C repo rev-parse HEAD','git -C repo status --short','git -C repo log -n 1 --oneline'])
        await expect(executeControlledCommand(compileControlledCommand(command,policy),policy,target)).rejects.toMatchObject({code:'not_configured',details:{need:['isolated_repository']}});
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('stage C real memory metadata and uname -a on local runner; SSH HTTPS must pin public IP before any connection',async()=>{
  const actual=platform()==='darwin'?'darwin':'linux';const policy:ControlledCommandPolicy={platform:actual},target:ControlledTarget={kind:'local-runner',platform:actual};
  if(process.getuid?.()!==0){
    const os=await executeControlledCommand(compileControlledCommand('uname -a',policy),policy,target);
    expect(os.exitCode).toBe(0);expect(os.stdout).toContain('os='+actual);expect(os.stdout).not.toContain('hostname');
    const memory=await executeControlledCommand(compileControlledCommand(actual==='linux'?'free -m':'vm_stat',policy),policy,target);
    expect(memory.exitCode).toBe(0);expect(memory.stdout).toContain('totalMiB='+Math.floor(totalmem()/1048576));expect(memory.stdout).toMatch(/freeMiB=\d+/);
  }
  const plan=compileControlledCommand('curl https://fixture.maplayer.top/health',linux);
  for(const pin of [undefined,'127.0.0.1','10.0.0.1','::1','::ffff:10.0.0.1']){
    const policy={...linux,healthPins:pin?{'https://fixture.maplayer.top/health':pin}:undefined};
    expect(()=>controlledSshArgv(plan,policy,ssh)).toThrow();
  }
  const argv=controlledSshArgv(plan,{...linux,healthPins:{'https://fixture.maplayer.top/health':'93.184.216.34'}},ssh).at(-1)!;
  expect(argv).toContain("'--resolve' 'fixture.maplayer.top:443:93.184.216.34'");expect(argv).not.toContain('--insecure');
});
