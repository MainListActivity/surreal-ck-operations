import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { RecordId } from 'surrealdb';
import { CompanyDatabase } from '../src/database.ts';
import { installNodeHost } from '../src/host-node.ts';
import { computeAssetIdsForLandscapeHost, legacySshTarget, listComputeAssets, registeredComputeHealth, resolveComputeAsset, resolveLocalComputePolicy } from '../src/cloud/compute-assets.ts';
import { compileControlledCommand,validateControlledPlan,safeRestartUnit } from '../src/cloud/controlled-command.ts';
import { executeControlledRestart } from '../src/cloud/controlled-restart.ts';
import { observationRecordId } from '../src/landscape-report.ts';
import { ownerApi } from '../src/owner-api.ts';
import { readPrivateLandscape } from '../src/landscape-private-node.ts';
import { join } from 'node:path';
import {
  baselineMatch, compareObservation, declaredUnits, hostOfService, parseLandscape, servicesForProject, installLandscapeSource, legacyLandscapeView,
  type HostObservation, type Landscape,
} from '../src/landscape.ts';



const FIXTURE: Landscape = {
  version: 1,
  updatedAt: '2026-01-01',
  rules: [],
  hosts: [
    { id: 'vps', kind: 'vps', baselineUnits: ['systemd-*', 'dbus*', 'cron.service'] },
    { id: 'mac', kind: 'mac', baselineUnits: [] },
  ],
  repos: [
    { id: 'ops', github: 'org/ops', project: 'proj-a', purpose: '运维', status: 'active' },
    { id: 'app', github: 'org/app', purpose: '应用', status: 'unknown' },
  ],
  services: [
    { id: 'svc-a', repo: 'ops', host: 'vps', kind: 'systemd', unit: 'a.service', deploy: 'd', rollback: 'r', status: 'active', verified: true },
    { id: 'timer-b', repo: 'ops', host: 'vps', kind: 'timer', unit: 'b.timer', deploy: 'd', rollback: 'r', status: 'active', verified: true },
    { id: 'svc-dead', repo: 'ops', host: 'vps', kind: 'systemd', unit: 'dead.service', deploy: 'd', rollback: 'r', status: 'retire', verified: true },
    { id: 'plug', repo: 'ops', host: 'mac', kind: 'paseo-plugin', unit: 'sck-company', deploy: 'd', rollback: 'r', status: 'review', verified: true },
    { id: 'edge', repo: 'ops', host: 'vps', kind: 'worker', unit: 'edge-worker', deploy: 'd', rollback: 'r', status: 'active', verified: false },
  ],
};

const obs = (units: string[] | null, over: Partial<HostObservation> = {}): HostObservation =>
  ({ host: 'vps', at: '2026-01-02T00:00:00Z', source: 'owner-cron', units, listen: null, caddyRoutes: null, errors: [], ...over });

describe('登记表解析', () => {
  test('deployment file is private, bounded and not followed via symlinks', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'synthetic-'));
    try {
      const base = join(dir, 'private'), file = join(base, 'company-landscape.json');
      mkdirSync(base, { mode: 0o700 });
      expect(() => readPrivateLandscape(dir)).toThrow('landscape_not_configured');
      writeFileSync(file, JSON.stringify(FIXTURE), { mode: 0o600 });
      expect(parseLandscape(readPrivateLandscape(dir)).hosts).toHaveLength(2);
      chmodSync(file, 0o644);
      expect(() => readPrivateLandscape(dir)).toThrow('landscape_not_configured');
      rmSync(file); symlinkSync(join(dir, 'absent'), file);
      expect(() => readPrivateLandscape(dir)).toThrow('landscape_not_configured');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('结构不合法时抛 invalid：枚举、缺字段、id 重复、引用不存在、repo.project 重复', () => {
    const base = FIXTURE;
    const bad = (mutate: (raw: Record<string, unknown>) => void) => {
      const raw = JSON.parse(JSON.stringify(base));
      mutate(raw);
      expect(() => parseLandscape(raw)).toThrowError(expect.objectContaining({ code: 'invalid' }));
    };
    bad(raw => { (raw.services as Array<Record<string, unknown>>)[0]!.kind = 'bogus'; });
    bad(raw => { (raw.services as Array<Record<string, unknown>>)[0]!.repo = 'ghost'; });
    bad(raw => { (raw.services as Array<Record<string, unknown>>)[0]!.host = 'ghost'; });
    bad(raw => { (raw.hosts as Array<Record<string, unknown>>)[1]!.id = 'vps'; });
    bad(raw => { (raw.repos as Array<Record<string, unknown>>)[1]!.project = 'proj-a'; });
    bad(raw => { delete (raw.services as Array<Record<string, unknown>>)[0]!.deploy; });
  });
});

describe('compareObservation 实机比对', () => {
  test('一致：观测到的都是已登记或基线单元，应存在的都在', () => {
    const drift = compareObservation(FIXTURE, obs(['a.service', 'b.timer', 'b.service', 'systemd-logind.service', 'dbus.service', 'cron.service']));
    expect(drift).toEqual({ host: 'vps', unknown: false, undeclared: [], missing: [], retireStillPresent: [] });
  });

  test('未登记：实机出现、不在登记表也不匹配主机基线的单元进 undeclared', () => {
    const drift = compareObservation(FIXTURE, obs(['a.service', 'b.timer', 'b.service', 'mystery.service', 'rogue.timer']));
    expect(drift.undeclared).toEqual(['mystery.service', 'rogue.timer']);
    expect(drift.missing).toEqual([]);
    expect(drift.retireStillPresent).toEqual([]);
  });

  test('登记但缺失：active/review 的单元没观测到进 missing（timer 连隐含 service）', () => {
    const drift = compareObservation(FIXTURE, obs(['b.timer']));
    expect(drift.missing).toEqual(['a.service', 'b.service']);
    expect(drift.undeclared).toEqual([]);
  });

  test('应退役仍在：retire/stale 的单元仍观测到进 retireStillPresent', () => {
    const drift = compareObservation(FIXTURE, obs(['a.service', 'b.timer', 'b.service', 'dead.service']));
    expect(drift.retireStillPresent).toEqual(['dead.service']);
  });

  test('unknown：units 为 null 时只标 unknown，三个列表为空', () => {
    const drift = compareObservation(FIXTURE, obs(null, { errors: ['systemctl 采集失败：x'] }));
    expect(drift.unknown).toBe(true);
    expect(drift.undeclared).toEqual([]);
    expect(drift.missing).toEqual([]);
    expect(drift.retireStillPresent).toEqual([]);
  });

  test('不同 host 只比对自己主机：mac 的登记不影响 vps 的判定', () => {
    const drift = compareObservation(FIXTURE, obs(['a.service', 'b.timer', 'b.service'], { host: 'mac', source: 'plugin' }));
    expect(drift.missing).toEqual(['sck-company']);
    expect(drift.undeclared).toEqual(['a.service', 'b.service', 'b.timer']);
  });
});

describe('通配与查询辅助', () => {
  test('baselineMatch 只支持 * 通配，其余字面匹配', () => {
    expect(baselineMatch(['systemd-*'], 'systemd-logind.service')).toBe(true);
    expect(baselineMatch(['dbus*'], 'dbus.service')).toBe(true);
    expect(baselineMatch(['cron.service'], 'cron.service')).toBe(true);
    expect(baselineMatch(['systemd-*'], 'x-systemd-foo')).toBe(false);
    expect(baselineMatch(['a.c'], 'a.c')).toBe(true);
    expect(baselineMatch(['a.c'], 'axc')).toBe(false);
    expect(baselineMatch([], 'anything')).toBe(false);
  });

  test('servicesForProject 经 repo.project 关联；无关联返回空', () => {
    const services = servicesForProject(FIXTURE, 'proj-a');
    expect(services.map(item => item.id).sort()).toEqual(['edge', 'plug', 'svc-a', 'svc-dead', 'timer-b']);
    expect(servicesForProject(FIXTURE, 'proj-none')).toEqual([]);
    const allowed = new Set(['id', 'host', 'kind', 'unit', 'listen', 'route', 'deploy', 'rollback', 'status']);
    for (const item of services) {
      expect(Object.keys(item)).toEqual(expect.arrayContaining(['id', 'host', 'kind', 'unit', 'deploy', 'rollback', 'status']));
      for (const key of Object.keys(item)) expect(allowed.has(key)).toBe(true);
    }
  });

  test('hostOfService 返回登记主机；未登记为 undefined', () => {
    expect(hostOfService(FIXTURE, 'svc-a')).toBe('vps');
    expect(hostOfService(FIXTURE, 'ghost')).toBeUndefined();
  });
});

// Synthetic deployment registration only; neither this fixture nor tests ever contact a real host.
const computeFixture=():Landscape=>({
  version:1,updatedAt:'2026-01-01',rules:[],
  hosts:[
    {id:'vps-data',kind:'vps',address:'129.146.179.37',baselineUnits:[]},
    {id:'mac-node',kind:'mac',baselineUnits:[]},
    {id:'build-fixture',kind:'vps',address:'private-build.fixture.invalid',notes:'synthetic secret note',baselineUnits:[],
      compute:{assetId:'build-lab',label:'隔离构建机',kind:'ssh',nodeId:'fixture-runner',projects:['beta','gamma'],scopes:['product.ops']}},
    {id:'extra-local',kind:'vps',baselineUnits:[],
      compute:{assetId:'local-lab',label:'合成 Linux',kind:'local-runner',nodeId:'local-fixture-node',projects:['beta'],scopes:['product.iterate']}},
    {id:'unregistered-vps',kind:'vps',address:'not-an-asset.fixture.invalid',baselineUnits:[]},
  ],
  repos:[
    {id:'operations',github:'fixture/operations',project:'sck_company',purpose:'fixture',status:'active'},
    {id:'beta',github:'fixture/beta',project:'beta',purpose:'fixture',status:'active'},
    {id:'gamma',github:'fixture/gamma',project:'gamma',purpose:'fixture',status:'active'},
  ],
  services:[
    {id:'sck-owner-backend',repo:'operations',host:'vps-data',kind:'systemd',unit:'sck-owner-backend.service',deploy:'synthetic deploy',rollback:'synthetic rollback',status:'active',verified:true},
    {id:'sck-native',repo:'operations',host:'mac-node',kind:'launchd',unit:'org.surrealck.native.mac-native',deploy:'fixture',rollback:'fixture',status:'active',verified:true},
    {id:'other-on-shared',repo:'beta',host:'vps-data',kind:'systemd',unit:'beta-private.service',health:'http://127.0.0.1:9999/healthz',deploy:'fixture',rollback:'fixture',status:'active',verified:true},
    {id:'build-check',repo:'beta',host:'build-fixture',kind:'systemd',unit:'fixture-build.service',health:'http://127.0.0.1:8080/health',deploy:'fixture',rollback:'fixture',status:'review',verified:true},
  ],
});
describe('统一私有计算资产登记',()=>{
  test('首期资产与旧 landscape host ID 对齐；服务隔离、owner扩展、未知资产和非法项目场景严格拒绝',()=>{
    installLandscapeSource(computeFixture);
    try {
      const a=resolveComputeAsset('sck_company','arm-free-1','company.self_upgrade');
      expect(a).toMatchObject({assetId:'arm-free-1',hostId:'vps-data',projects:['sck_company'],target:{kind:'ssh',nodeId:'native:mac-native',user:'sck-agent',address:'129.146.179.37'},
        policy:{platform:'linux',services:['caddy.service','sck-owner-backend.service','sck-owner-daily.service','sck-owner-minute.service'],healthUrls:['http://127.0.0.1:39125/healthz']}});
      expect(a.policy.services).not.toContain('beta-private.service');
      const mac=resolveComputeAsset('sck_company','mac-native','product.iterate');
      expect(mac).toMatchObject({hostId:'mac-node',target:{kind:'local-runner',nodeId:'native:mac-native'},policy:{platform:'darwin'}});
      expect(computeAssetIdsForLandscapeHost('vps-data')).toEqual(['arm-free-1']);
      expect(computeAssetIdsForLandscapeHost('unregistered-vps')).toEqual([]);
      const ext=resolveComputeAsset('beta','build-lab','product.ops');
      expect(ext.policy).toEqual({platform:'linux',services:['fixture-build.service'],healthUrls:['http://127.0.0.1:8080/health']});
      expect(legacySshTarget('build-lab')).toBeUndefined(); // new assets never gain a raw legacy command
      expect(legacySshTarget('local-lab')).toBeUndefined();
      expect(legacySshTarget('arm-free-1')).toEqual({user:'sck-agent',address:'129.146.179.37'});
      for(const [project,id,scope] of [['beta','arm-free-1','product.iterate'],['sck_company','129.146.179.37','product.iterate'],
        ['sck_company','vps-data','product.iterate'],['beta','build-lab','product.iterate'],['beta','unregistered-vps','product.ops'],
        ['unknown','mac-native','product.ops']] as const){
        expect(()=>resolveComputeAsset(project,id,scope)).toThrowError(expect.objectContaining({code:'forbidden'}));
      }
      const old=legacyLandscapeView(parseLandscape(computeFixture()));
      expect(old.hosts.every(host=>!('compute' in host))).toBe(true);
      expect(old.services).toEqual(computeFixture().services.map(service=>({...service,listen:undefined,route:undefined,notes:undefined})));
    } finally{installLandscapeSource(undefined);}
    expect(()=>resolveComputeAsset('sck_company','arm-free-1','product.iterate')).toThrowError(expect.objectContaining({code:'not_configured'}));
    expect(legacySshTarget('arm-free-1')).toEqual({user:'sck-agent',address:'129.146.179.37'}); // legacy owner compatibility
  });
  test('阶段D老板批准默认清单、精确symbolic ID、可选明示仓库路径和受限重启例外',async()=>{
    const fixture=computeFixture();
    installLandscapeSource(()=>fixture);
    try{
      const vps=resolveComputeAsset('sck_company','arm-free-1','product.ops').policy;
      expect(vps.logServices).toEqual(['sck-owner-backend.service','sck-owner-minute.service','sck-owner-daily.service','caddy.service']);
      for(const unit of vps.logServices??[])expect(compileControlledCommand('journalctl -u '+unit+' -n 5',vps).kind).toBe('journal-log');
      expect(vps.restartableServices).toEqual(['sck-owner-backend.service']);
      expect(safeRestartUnit('sck-owner-backend.service','linux')).toBe(false);
      const restart=compileControlledCommand('systemctl restart sck-owner-backend.service',vps);
      // Synthetic fixed-process receipt; NOT a real systemctl restart.
      const invoked:string[][]=[];
      const receipt=await executeControlledRestart(restart,vps,async step=>{
        invoked.push(step.args);return {exitCode:0,timedOut:false,truncated:false,
          stdout:invoked.length===1?'Id=sck-owner-backend.service\nNames=sck-owner-backend.service\nLoadState=loaded':'ActiveState=active'};
      });
      expect(receipt.exitCode).toBe(0);
      expect(invoked.some(args=>args.includes('restart'))).toBe(true);
      for(const unit of ['sshd.service','sck-vault.service','sck-owner-minute.service','systemd.service'])
        expect(()=>compileControlledCommand('systemctl restart '+unit,vps)).toThrow();
      const iterate=resolveComputeAsset('sck_company','arm-free-1','product.iterate').policy;
      expect(iterate.restartableServices).toEqual([]);
      expect(()=>compileControlledCommand('systemctl restart sck-owner-backend.service',iterate)).toThrow();
      const mac=resolveComputeAsset('sck_company','mac-native','product.iterate').policy;
      expect(mac.runtimeServiceHomeIds).toEqual({logFiles:['native-runner','dispatcher'],directories:['logs','releases','current'],repositories:['operations']});
      expect(mac.logFiles).toEqual({});expect(mac.directories).toEqual({});
      const p=compileControlledCommand('tail -n 5 native-runner',mac);
      expect(p).toEqual({kind:'log-tail',sourceId:'native-runner',lines:5,pipeline:[]});
      expect(JSON.stringify(mac)).not.toContain('/Users/');
      const home='/Users/fixture/Library/Application Support/SurrealCKCompany';
      const local=resolveLocalComputePolicy(mac,home);
      expect(local.logFiles?.['native-runner']).toEqual({root:home+'/logs',path:home+'/logs/native-mac-native.log'});
      expect(local.logFiles?.dispatcher?.path).toBe(home+'/logs/dispatcher.log');
      expect(local.directories?.releases?.path).toBe(home+'/plugin-releases');
      expect(local.directories?.current).toEqual({root:home,path:home+'/current'});
      expect(validateControlledPlan(p,local)).toEqual(p);
      expect(compileControlledCommand('readlink current',local)).toEqual({kind:'dir-link',sourceId:'current',pipeline:[]});
      expect(()=>compileControlledCommand('tail -n 5 /Users/fixture/private/other.log',mac)).toThrow();
      expect(resolveLocalComputePolicy(mac,'/Users/fixture/private').logFiles).toEqual({});
      expect(local.repositories).toEqual({}); // No verified operations path has been configured yet.
      const view=await listComputeAssets({query:async()=>[[],[]]} as any,['sck_company'],'product.ops','sck_company');
      const byId=(id:string)=>view.find(a=>a.assetId===id)?.capabilities.registeredDiagnostics?.sck_company;
      expect(byId('arm-free-1')).toMatchObject({logServices:vps.logServices,restartableServices:['sck-owner-backend.service']});
      expect(byId('mac-native')).toMatchObject({logFiles:['native-runner','dispatcher'],directories:['logs','releases','current'],repositories:['operations'],restartableServices:[]});
      expect(JSON.stringify(view)).not.toContain('/Users/');
      // Static owner-declared repository path is recognized solely for the exact project/repo.
      fixture.repos[0]!.github='MainListActivity/surreal-ck-operations';
      fixture.repos[0]!.localPath='/Users/fixture/Company/operations';
      const trusted=resolveComputeAsset('sck_company','mac-native','product.iterate').policy;
      expect(trusted.repositories).toEqual({operations:{root:'/Users/fixture/Company/operations',path:'/Users/fixture/Company/operations'}});
      expect(trusted.runtimeServiceHomeIds?.repositories).toBeUndefined();
      // No permissions leak just because another host happens to register the same unit.
      const other=fixture.hosts[2]!;
      fixture.services.push({id:'other-owner',repo:'beta',host:other.id,kind:'systemd',unit:'sck-owner-backend.service',deploy:'fixture',rollback:'fixture',status:'active',verified:true});
      other.compute!.diagnostics={beta:{restartableServices:['sck-owner-backend.service']}};
      const beta=resolveComputeAsset('beta','build-lab','product.ops').policy;
      expect(beta.allowOwnerBackendRestart).toBeUndefined();expect(beta.restartableServices).toEqual([]);
      expect(()=>compileControlledCommand('systemctl restart sck-owner-backend.service',beta)).toThrow();
      expect(beta.logServices).toEqual([]);
    }finally{installLandscapeSource(undefined)}
  });
  test('显式空类别覆盖默认能力且不改变其它类别，verified active 仍是唯一后台重启门槛',()=>{
    const fixture=computeFixture();
    fixture.hosts[0]!.compute={assetId:'arm-free-1',label:'fixture VPS',kind:'ssh',nodeId:'native:mac-native',
      projects:['sck_company'],scopes:['product.ops'],diagnostics:{sck_company:{logServices:[],restartableServices:[]}}};
    fixture.hosts[1]!.compute={assetId:'mac-native',label:'fixture Mac',kind:'local-runner',nodeId:'native:mac-native',
      projects:['sck_company'],scopes:['product.ops'],diagnostics:{sck_company:{logFiles:{},directories:{}}}};
    installLandscapeSource(()=>fixture);
    try{
      expect(resolveComputeAsset('sck_company','arm-free-1','product.ops').policy.logServices).toEqual([]);
      expect(resolveComputeAsset('sck_company','arm-free-1','product.ops').policy.restartableServices).toEqual([]);
      const mac=resolveComputeAsset('sck_company','mac-native','product.ops').policy;
      expect(mac.runtimeServiceHomeIds).toEqual({repositories:['operations']});
      expect(()=>compileControlledCommand('tail -n 5 native-runner',mac)).toThrow();
      expect(()=>compileControlledCommand('readlink current',mac)).toThrow();
      delete fixture.hosts[0]!.compute!.diagnostics;
      fixture.services[0]!.verified=false;
      expect(resolveComputeAsset('sck_company','arm-free-1','product.ops').policy.logServices).toHaveLength(4);
      expect(resolveComputeAsset('sck_company','arm-free-1','product.ops').policy.restartableServices).toEqual([]);
    }finally{installLandscapeSource(undefined)}
  });
  test('重新指向其他机器的保留资产ID不继承默认诊断或特殊重启，但保留可信明示普通能力',async()=>{
    const fixture=computeFixture(),vps=fixture.hosts[0]!,mac=fixture.hosts[1]!;
    vps.address='replacement-vps.fixture.invalid';
    vps.compute={assetId:'arm-free-1',label:'replacement fixture',kind:'ssh',nodeId:'native:mac-native',
      projects:['sck_company'],scopes:['product.ops']};
    mac.compute={assetId:'mac-native',label:'replacement Mac fixture',kind:'local-runner',nodeId:'native:other-mac',
      projects:['sck_company'],scopes:['product.ops']};
    installLandscapeSource(()=>fixture);
    try{
      const changedVps=resolveComputeAsset('sck_company','arm-free-1','product.ops').policy;
      expect(changedVps.allowOwnerBackendRestart).toBeUndefined();
      expect(changedVps.logServices).toBeUndefined();
      expect(changedVps.restartableServices).toBeUndefined();
      expect(changedVps.healthUrls).toEqual([]);
      // Existing verified inventory can still use the older metadata-only
      // journal summary. It must not gain the newly approved full log source.
      expect(compileControlledCommand('journalctl -u sck-owner-backend.service -n 5',changedVps).kind).toBe('journal-summary');
      expect(()=>compileControlledCommand('journalctl -u caddy.service -n 5',changedVps)).toThrow();
      expect(()=>compileControlledCommand('systemctl restart sck-owner-backend.service',changedVps)).toThrow();
      const changedMac=resolveComputeAsset('sck_company','mac-native','product.ops').policy;
      expect(changedMac.runtimeServiceHomeIds).toBeUndefined();
      expect(()=>compileControlledCommand('tail -n 5 native-runner',changedMac)).toThrow();
      expect(()=>compileControlledCommand('readlink current',changedMac)).toThrow();
      // Even explicitly listing the sensitive backend name on a different
      // VPS is no substitute for the builtin machine's restart grant.
      fixture.services.push({id:'custom-business',repo:'operations',host:vps.id,kind:'systemd',unit:'fixture-business.service',
        deploy:'fixture',rollback:'fixture',status:'active',verified:true});
      vps.compute.diagnostics={sck_company:{logServices:['fixture-business.service'],
        restartableServices:['fixture-business.service','sck-owner-backend.service']}};
      mac.compute.diagnostics={sck_company:{directories:{approved:{root:'/srv/fixtures',path:'/srv/fixtures/output'}}}};
      const explicitVps=resolveComputeAsset('sck_company','arm-free-1','product.ops').policy;
      expect(explicitVps.logServices).toEqual(['fixture-business.service']);
      expect(explicitVps.restartableServices).toEqual(['fixture-business.service']);
      expect(compileControlledCommand('journalctl -u fixture-business.service -n 5',explicitVps).kind).toBe('journal-log');
      expect(()=>compileControlledCommand('systemctl restart sck-owner-backend.service',explicitVps)).toThrow();
      const explicitMac=resolveComputeAsset('sck_company','mac-native','product.ops').policy;
      expect(explicitMac.runtimeServiceHomeIds).toBeUndefined();
      expect(explicitMac.directories).toEqual({approved:{root:'/srv/fixtures',path:'/srv/fixtures/output'}});
      const view=await listComputeAssets({query:async()=>[[],[]]} as any,['sck_company'],'product.ops','sck_company');
      const byId=(id:string)=>view.find(a=>a.assetId===id)?.capabilities.registeredDiagnostics?.sck_company;
      expect(byId('arm-free-1')).toMatchObject({logServices:['fixture-business.service'],restartableServices:['fixture-business.service']});
      expect(byId('mac-native')).toMatchObject({logFiles:[],directories:['approved'],repositories:[],restartableServices:[]});
      expect(JSON.stringify(view)).not.toContain('replacement-vps.fixture.invalid');
    }finally{installLandscapeSource(undefined)}
  });
  test('明示非敏感诊断登记按项目和scope裁剪，私有路径与其他项目ID不出现在资产投影',async()=>{
    const fixture=computeFixture();
    const host=fixture.hosts[2]!;
    host.compute!.scopes=['product.ops','product.iterate'];
    host.compute!.diagnostics={
      beta:{logServices:['fixture-business.service','fixture-build.service'],
        restartableServices:['fixture-business.service','sshd.service','gamma-business.service','fixture-build.service'],
        directories:{'approved-build':{root:'/srv/fixture-build',path:'/srv/fixture-build/output'}},
        repositories:{'approved-repo':{root:'/srv/fixture-build',path:'/srv/fixture-build/repo'}},
        healthPins:{'https://fixture.maplayer.top/health':'1.1.1.1','https://other.maplayer.top/health':'8.8.8.8'}},
      gamma:{directories:{'gamma-only':{root:'/srv/gamma-project',path:'/srv/gamma-project/output'}}}
    };
    for(const [id,unit,repo] of [['fixture-business','fixture-business.service','beta'],['fixture-ssh','sshd.service','beta'],['gamma-business','gamma-business.service','gamma']]){
      fixture.services.push({id:id!,unit:unit!,repo:repo!,host:host.id,kind:'systemd',status:'active',verified:true,deploy:'synthetic',rollback:'synthetic',
        ...(id==='fixture-business'?{health:'https://fixture.maplayer.top/health'}:{})});
    }
    installLandscapeSource(()=>fixture);
    try{
      const ops=resolveComputeAsset('beta','build-lab','product.ops').policy;
      expect(ops.logServices).toEqual(['fixture-business.service']);
      expect(ops.restartableServices).toEqual(['fixture-business.service']);
      expect(ops.directories?.['approved-build']?.path).toBe('/srv/fixture-build/output');
      expect(ops.healthPins).toEqual({'https://fixture.maplayer.top/health':'1.1.1.1'});
      expect(resolveComputeAsset('beta','build-lab','product.iterate').policy.restartableServices).toEqual([]);
      expect(resolveComputeAsset('gamma','build-lab','product.ops').policy.directories).toEqual({'gamma-only':{root:'/srv/gamma-project',path:'/srv/gamma-project/output'}});
      const db={query:async()=>[[],[]]} as any;
      const view=await listComputeAssets(db,['beta'],'product.iterate','beta');
      const listed=view.find(a=>a.assetId==='build-lab')!;
      expect(listed.capabilities.registeredDiagnostics?.beta).toMatchObject({logServices:['fixture-business.service'],directories:['approved-build'],repositories:['approved-repo'],restartableServices:[]});
      expect(JSON.stringify(view)).not.toContain('/srv/');
      expect(JSON.stringify(view)).not.toContain('gamma-only');
      expect(JSON.stringify(view)).not.toContain('1.1.1.1');
    }finally{installLandscapeSource(undefined);}
    expect(()=>parseLandscape({...fixture,hosts:fixture.hosts.map((h,i)=>i===2?{...h,compute:{...h.compute,diagnostics:{beta:{directories:{invalid:{root:'/srv/fixture-build',path:'/srv/fixture-build/private'}}}}}}:h)})).toThrow();
  });
  test('诊断登记拒绝路径逃逸、宽泛根、凭据和未绑定项目；旧资产无额外能力',()=>{
    const bad=(root:string,path:string)=>{
      const fixture=computeFixture();
      fixture.hosts[2]!.compute!.diagnostics={beta:{directories:{entry:{root,path}}}};
      expect(()=>parseLandscape(fixture)).toThrow();
    };
    bad('/srv/fixtures','/srv/fixtures/../escape');
    bad('/srv/fixtures','/srv/outside');
    bad('/tmp','/tmp/sck-verify-fixture');
    bad('/srv/fixtures','/srv/fixtures/.env');
    bad('/srv/fixtures','/srv/fixtures/credentials');
    const fixture=computeFixture();
    fixture.hosts[2]!.compute!.diagnostics={unknown:{directories:{entry:{root:'/srv/fixtures',path:'/srv/fixtures/output'}}}};
    expect(()=>parseLandscape(fixture)).toThrow();
    fixture.hosts[2]!.compute!.diagnostics={beta:{healthPins:{'https://fixture.maplayer.top/health':'127.0.0.1'}}};
    expect(()=>parseLandscape(fixture)).toThrow();
  });
  test('扩展配置拒绝未知scope、重复ID、未登记项目、外部配置和SSH参数注入，默认不接受地址变更',()=>{
    const bad=(mutate:(raw:any)=>void)=>{const raw=computeFixture();mutate(raw);expect(()=>parseLandscape(raw)).toThrow();};
    bad(x=>x.hosts[2].compute.scopes=['company.work']);
    bad(x=>x.hosts[2].compute.projects=['not_registered']);
    bad(x=>x.hosts[3].compute.assetId='build-lab');
    bad(x=>x.hosts[2].compute.keyPath='/synthetic/private');
    bad(x=>x.hosts[2].address='-oProxyCommand=synthetic');
    bad(x=>x.hosts[2].address='user@host');
    bad(x=>x.hosts[2].compute.label='https://synthetic.example/');
    bad(x=>x.hosts[2].kind='cloudflare');
    installLandscapeSource(()=>{const fixture=computeFixture();fixture.hosts[0]!.address='other.fixture.invalid';return fixture;});
    try{expect(()=>resolveComputeAsset('sck_company','arm-free-1','product.iterate')).toThrow();}finally{installLandscapeSource(undefined);}
  });
});
const registryFork=test.skipIf(process.env.RUN_COORDINATION_FORK_TESTS!=='1');
registryFork('计算资产真实公司 fork：精确节点心跳/观测、项目scope隔离、未知与过期状态及最小无秘密投影',async()=>{
  installNodeHost();installLandscapeSource(computeFixture);
  const dir=mkdtempSync(join(tmpdir(),'compute-registry-fork-'));
  const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('fixture')});const port=probe.port!;probe.stop(true);
  const password='registry-synthetic-fixture-only';
  const child=Bun.spawn([process.env.SCK_TEST_SURREAL_BIN??join(homedir(),'.surrealdb/surreal'),'start','--bind','127.0.0.1:'+port,'--user','root','--pass',password,'--log','error','rocksdb:'+join(dir,'db')],{stdout:'ignore',stderr:'ignore'});
  let db:CompanyDatabase|undefined;
  try{
    let ready=false;for(let i=0;i<250;i++){try{if((await fetch('http://127.0.0.1:'+port+'/health')).ok){ready=true;break;}}catch{}await Bun.sleep(40);}
    expect(ready).toBe(true);
    db=new CompanyDatabase({url:'ws://127.0.0.1:'+port+'/rpc',rootUser:'root',rootPassword:password,namespace:'registry_fixture',database:'main'});
    await db.connect();await db.db.use({namespace:'registry_fixture',database:'main'});await db.bootstrap();
    const now=Math.floor(Date.now()/1000),at=new Date(now*1000).toISOString();
    const nodeId='a0f3bca2-5442-4dab-8528-8a7ce6a9c13f',node=new RecordId('node_release',nodeId),runner='native:mac-native',heartbeat=new RecordId('runner_heartbeat',runner),route=new RecordId('company_meta','telemetry:'+runner),observation=observationRecordId('vps-data');
    const asset=(rows:Awaited<ReturnType<typeof listComputeAssets>>,id:string)=>rows.find(r=>r.assetId===id);
    const before=await listComputeAssets(db.db,['sck_company'],'product.iterate');
    expect(before.map(r=>[r.assetId,r.online,r.status])).toEqual([['arm-free-1',null,'unknown'],['mac-native',null,'unknown']]);
    await db.db.query('UPSERT ONLY $r CONTENT $body;',{r:node,body:{host:'synthetic hostname',platform:'darwin',seen_at:now,updated_at:now,version:'fixture',sha:'fixture'}});
    await db.db.query('UPSERT ONLY $r CONTENT $body; UPDATE ONLY $r SET at=<datetime>$at;',{r:heartbeat,at,body:{runner,host:'synthetic hostname',version:'fixture',at:new Date(at)}});
    await db.db.query('UPSERT ONLY $r CONTENT $body; UPDATE ONLY $r SET at=<datetime>$at;',{r:route,at,body:{kind:'runner_telemetry',runner,node:nodeId,metrics:{synthetic:'private'}}});
    await db.db.query('UPSERT ONLY $r CONTENT $body;',{r:observation,body:{host:'vps-data',at,source:'owner-cron',units:['private-service'],listen:['secret-config'],caddyRoutes:null,errors:['synthetic raw error']}});
    await db.db.query('UPSERT ONLY $r CONTENT $body;',{r:new RecordId('node_release','unrelated-runner'),body:{host:'synthetic hostname',platform:'darwin',seen_at:now,updated_at:now}});
    const online=await listComputeAssets(db.db,['sck_company','beta'],'product.iterate','sck_company');
    expect(asset(online,'arm-free-1')).toMatchObject({online:true,status:'online',lastObservedAt:at,source:'landscape_observation'});
    expect(asset(online,'mac-native')).toMatchObject({online:true,status:'online',lastHeartbeatAt:at,source:'runner_heartbeat+node_release'});
    expect(online.every(r=>r.capabilities.controlledExec==='runtime-verification-required')).toBe(true);
    const publicJson=JSON.stringify(online);
    for(const sensitive of ['129.146.179.37','vps-data','mac-node','private-service','secret-config','synthetic raw error','fixture/operations','target','nodeId','synthetic hostname','beta']){
      expect(publicJson).not.toContain(sensitive);
    }
    const legacy=await ownerApi({db,core:{},owner:{},workforce:{},messages:{},opsRepo:'/fixture'} as never,{command:'landscape.get'},'fixture-owner') as {landscape:Landscape};
    expect(legacy.landscape.hosts.every(host=>!('compute' in host))).toBe(true);
    expect(JSON.stringify(legacy.landscape)).not.toContain('fixture-runner');
    const betaOps=await listComputeAssets(db.db,['beta'],'product.ops');
    expect(betaOps).toHaveLength(1);expect(betaOps[0]).toMatchObject({assetId:'build-lab',projects:['beta'],online:null,status:'unknown'});
    expect(JSON.stringify(betaOps)).not.toContain('gamma');expect(JSON.stringify(betaOps)).not.toContain('private-build.fixture.invalid');
    expect((await listComputeAssets(db.db,['beta'],'product.iterate')).map(r=>r.assetId)).toEqual(['local-lab']);
    installLandscapeSource(()=>{const fixture=computeFixture();fixture.hosts[2]!.compute!.label='ghs_syntheticSecretLikeMarker123';return fixture;});
    expect((await listComputeAssets(db.db,['beta'],'product.ops'))[0]?.label).toBe('[redacted]');
    installLandscapeSource(computeFixture);
    await expect(listComputeAssets(db.db,['beta'],'product.iterate','sck_company')).rejects.toMatchObject({code:'forbidden'});
    const health=await registeredComputeHealth(db.db,'sck_company','product.iterate');
    expect(health.status).toBe('observed');expect(health.coverage).toContain('非应用探活');
    await db.db.query('UPDATE ONLY $r SET at=<datetime>$old;',{r:heartbeat,old:new Date((now-500)*1000).toISOString()});
    await db.db.query('UPDATE ONLY $r SET at=$old;',{r:observation,old:new Date((now-7200)*1000).toISOString()});
    const stale=await listComputeAssets(db.db,['sck_company'],'product.iterate');expect(stale.map(r=>[r.online,r.status])).toEqual([[null,'stale'],[null,'stale']]);
    await db.db.query('UPDATE ONLY $r SET at=<datetime>$future;',{r:heartbeat,future:new Date((now+3600)*1000).toISOString()});
    await db.db.query('UPDATE ONLY $r SET at=$at,source="plugin";',{r:observation,at});
    const forged=await listComputeAssets(db.db,['sck_company'],'product.iterate');expect(forged.map(r=>r.status)).toEqual(['unknown','unknown']);
    await db.db.query('UPDATE ONLY $r SET platform="linux",seen_at=$now;',{r:node,now});
    await db.db.query('UPDATE ONLY $r SET at=<datetime>$at;',{r:heartbeat,at});
    await db.db.query('UPDATE ONLY $r SET units="wrong-shape",listen=NULL,caddyRoutes=NULL,source="owner-cron";',{r:observation});
    const invalid=await listComputeAssets(db.db,['sck_company'],'product.iterate');expect(invalid.map(r=>r.status)).toEqual(['unknown','unknown']);
    expect((await registeredComputeHealth(db.db,'sck_company','product.iterate')).status).toBe('unknown');
  }finally{installLandscapeSource(undefined);await db?.close().catch(()=>undefined);child.kill();await child.exited;rmSync(dir,{recursive:true,force:true});}
},30000);
