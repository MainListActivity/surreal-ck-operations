import { expect,test } from 'bun:test';
import { mkdtempSync,writeFileSync,chmodSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseReportsEnv,readReportStore } from '../src/r2-report-host.ts';

const env='R2_REPORTS_ENDPOINT=https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com\nR2_REPORTS_BUCKET=sck\nR2_REPORTS_ACCESS_KEY_ID=testfixture\nR2_REPORTS_SECRET_ACCESS_KEY=fixture-only\nR2_REPORTS_MAX_BYTES=10485760\n';
test('VPS report config rejects unsafe file permissions and never follows a symlink',()=>{
  const dir=mkdtempSync(join(tmpdir(),'r2-report-host-'));
  try{
    const real=join(dir,'env'),alias=join(dir,'alias');
    expect(readReportStore(real)).toBeUndefined();
    writeFileSync(real,env,{mode:0o600}); chmodSync(real,0o600);
    expect(readReportStore(real)?.maxBytes).toBe(10485760);
    symlinkSync(real,alias);
    expect(readReportStore(alias)).toBeUndefined();
    chmodSync(real,0o644);
    expect(readReportStore(real)).toBeUndefined();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('dotenv is parsed without sourcing or exposing malformed content',()=>{
  expect(parseReportsEnv(env).R2_REPORTS_BUCKET).toBe('sck');
  expect(()=>parseReportsEnv(env+'R2_REPORTS_BUCKET=other')).toThrow('R2 报告配置无效');
  expect(()=>parseReportsEnv('echo unsafe-content')).toThrow('R2 报告配置无效');
  expect(()=>parseReportsEnv('R2_REPORTS_SECRET_ACCESS_KEY=secret with space')).toThrow('R2 报告配置无效');
  expect(parseReportsEnv('# harmless comment\nR2_REPORTS_BUCKET="sck"').R2_REPORTS_BUCKET).toBe('sck');
});
