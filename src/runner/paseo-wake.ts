import { execFile } from 'node:child_process';
import { isAbsolute,join } from 'node:path';
import { promisify } from 'node:util';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { PaseoWakePorts } from '../dual-paseo-wake.ts';
import { paseoRosterInspector } from './paseo-roster-sync.ts';
const run=promisify(execFile);
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function paseoWakePorts(bin=process.env.SCK_PASEO_BIN??'/Applications/Paseo.app/Contents/Resources/bin/paseo'):PaseoWakePorts{
 return {inspect:paseoRosterInspector(bin,3000,true),async send(id,prompt){
  const r=JSON.parse(prompt);
  if(!uuid.test(id)||!isAbsolute(bin)||r.executorSessionId!=='paseo:'+id||!uuid.test(r.taskId)||!Number.isSafeInteger(r.version)||
    !/^[a-z][a-z0-9_-]{0,40}$/.test(r.project)||Object.keys(r).sort().join(',')!=='executorSessionId,project,taskId,version')throw Error('wake invalid');
  const dir=await mkdtemp(join(tmpdir(),'sck-paseo-wake-'));
  try{
   const file=join(dir,'notice.json');await writeFile(file,prompt,{mode:0o600});
   const env=Object.fromEntries(['PATH','HOME','USER','LOGNAME','TMPDIR','PASEO_HOME'].flatMap(k=>process.env[k]===undefined?[]:[[k,process.env[k]!]]));
   await run(bin,['send',id,'--no-wait','--json','--prompt-file',file],{shell:false,cwd:'/',env,maxBuffer:64*1024,timeout:3000,killSignal:'SIGKILL',windowsHide:true});
  }catch{throw Error('wake delivery failed');}finally{await rm(dir,{recursive:true,force:true});}
 }};
}
