// One-task evidence handoff. No source files, arbitrary paths, URLs, shell,
// services, plaintext output files or GitHub secrets. The only public artifact
// is ciphertext for the task's pinned, one-time recipient public key.
import {constants,createCipheriv,createHash,createPublicKey,publicEncrypt,randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
export const proofNames=Object.freeze(['playbook-saved.png','playbook-restored.png','seat-filter.png','seat-detail.png','daily-seat.png']);
const company='mainlistactivity/surreal-ck-operations',branch='task/d719c765';
const pin='f469dc2be5b31d732c6edcdb11388ae920de0c19e505c1dc9581d6bb90ede399'; // SHA-256 of public DER, never a private key
const sha=x=>createHash('sha256').update(x).digest('hex');
const denied=()=>{throw new Error('指定证据公钥或任务绑定无效，未写入任何工件');};
export function publicRecipient(event,env,pinned=pin) {
  // Host-level guard independently repeated even if the workflow is changed.
  if(env.GITHUB_ACTIONS!=='true'||env.GITHUB_EVENT_NAME!=='pull_request'||env.GITHUB_REPOSITORY?.toLowerCase()!==company)return null;
  const pr=event?.pull_request, repo=event?.repository;
  if(repo?.full_name?.toLowerCase()!==company||![branch,'proof/d719c765-cjk'].includes(pr?.head?.ref)||pr?.head?.repo?.full_name?.toLowerCase()!==company||
     pr?.base?.repo?.full_name?.toLowerCase()!==company||!Number.isSafeInteger(repo.id)||pr.head.repo.id!==repo.id||pr.base.repo.id!==repo.id)return null;
  if(pr.head.ref==='proof/d719c765-cjk' && pinned===pin)pinned='b865b4c651debca3d2f558e342fdd9b6bcc651b3e6b2ef16299225505be5b042';
  const lines=String(pr.body??'').split(/\r?\n/).filter(s=>s.startsWith('stage3a-evidence-public-key:'));
  if(!lines.length)return null;
  if(lines.length!==1)return denied();
  const m=/^stage3a-evidence-public-key: ([a-zA-Z0-9+/]{500,650}={0,2})$/.exec(lines[0]);
  if(!m||!/^[a-f0-9]{64}$/.test(pinned))return denied();
  const der=Buffer.from(m[1],'base64');
  if(der.toString('base64')!==m[1]||sha(der)!==pinned)return denied();
  const key=createPublicKey({key:der,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails?.modulusLength!==3072||key.asymmetricKeyDetails?.publicExponent!==65537n||
    !key.export({format:'der',type:'spki'}).equals(der))return denied();
  if(!Number.isSafeInteger(pr.number)||pr.number<1||!(/^[a-f0-9]{40}$/.test(pr.head.sha))||!(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA))||
    !/^\d+$/.test(env.GITHUB_RUN_ID)||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT))return denied();
  const aad=JSON.stringify({purpose:'stage3a-owner-browser-v1',repository:company,pr:pr.number,head:pr.head.sha,tested:env.GITHUB_SHA,run:env.GITHUB_RUN_ID,attempt:env.GITHUB_RUN_ATTEMPT});
  return {key,kid:pinned,aad};
}
/** POSIX ustar; every member name, type and mode is fixed, no filesystem inputs. */
function privateTar(images) {
  if(images.size!==proofNames.length)throw new Error('缺少合成截图');
  const blocks=[];let total=0;
  for(const name of proofNames){
    const png=images.get(name);
    if(!Buffer.isBuffer(png)||png.length<1000||png.length>2*1024*1024||png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('截图格式或大小不合要求');
    total+=png.length;if(total>10*1024*1024)throw new Error('合成截图超过限额');
    const h=Buffer.alloc(512);
    const oct=(v,o,n)=>h.write(v.toString(8).padStart(n-1,'0')+'\0',o,n,'ascii');
    h.write(name,0,100,'ascii');oct(0o600,100,8);oct(0,108,8);oct(0,116,8);oct(png.length,124,12);oct(0,136,12);
    h.fill(32,148,156);h.write('0',156);h.write('ustar\0',257,6,'ascii');h.write('00',263,2,'ascii');
    h.write(h.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148,8,'ascii');
    blocks.push(h,png,Buffer.alloc((512-png.length%512)%512));
  }
  return Buffer.concat([...blocks,Buffer.alloc(1024)]);
}
export function sealImages(images,recipient){
  const clear=privateTar(images),key=randomBytes(32),iv=randomBytes(12);
  try{
    const cipher=createCipheriv('aes-256-gcm',key,iv,{authTagLength:16});cipher.setAAD(Buffer.from(recipient.aad,'utf8'));
    const ciphertext=Buffer.concat([cipher.update(clear),cipher.final()]);
    const wrapped=publicEncrypt({key:recipient.key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},key);
    return {v:1,alg:'RSA-OAEP-256+A256GCM',kid:recipient.kid,aad:recipient.aad,wrappedKey:wrapped.toString('base64'),
      iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
  }finally{key.fill(0);clear.fill(0);}
}
export async function ciRecipient(){
  const e=process.env;
  if(e.SCK_3A_SEAL!=='1'||e.GITHUB_ACTIONS!=='true'||e.GITHUB_EVENT_NAME!=='pull_request')return null;
  if(!isAbsolute(e.GITHUB_EVENT_PATH??'')||!isAbsolute(e.RUNNER_TEMP??''))return denied();
  return publicRecipient(JSON.parse(await readFile(e.GITHUB_EVENT_PATH,'utf8')),e);
}
export async function writeSealed(images,recipient){
  if(!recipient)return;
  const envelope=sealImages(images,recipient);
  // mkdir without recursive and write without following a pre-existing file;
  // a pre-existing path fails the test instead of selecting another location.
  const path=join(process.env.RUNNER_TEMP,'sck-d719c765-sealed');
  await mkdir(path,{mode:0o700});
  await writeFile(join(path,'stage3a-proof.enc'),JSON.stringify(envelope),{mode:0o600,flag:'wx'});
}
