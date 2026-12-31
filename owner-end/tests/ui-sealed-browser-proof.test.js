// Interoperability for the one-time envelope, with ephemeral test keys only.
import {expect,test} from 'bun:test';
import {constants,createDecipheriv,createHash,generateKeyPairSync,privateDecrypt} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {proofNames,publicRecipient,sealImages} from './fixtures/stage3a-sealed-proof.js';
test('仅指定同源 PR 与固定收件公钥；密文可用标准 OAEP/GCM 和 tar 独立读取',()=>{
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:3072});
  const der=publicKey.export({type:'spki',format:'der'}),fingerprint=createHash('sha256').update(der).digest('hex');
  const repo={id:7,full_name:'MainListActivity/surreal-ck-operations'};
  const event={repository:repo,pull_request:{number:7,body:'stage3a-evidence-public-key: '+der.toString('base64'),
    head:{ref:'task/d719c765',repo,sha:'1'.repeat(40)},base:{repo}}};
  const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_EVENT_NAME:'pull_request',GITHUB_SHA:'2'.repeat(40),GITHUB_RUN_ID:'10',GITHUB_RUN_ATTEMPT:'1'};
  expect(publicRecipient(event,{...env,GITHUB_EVENT_NAME:'push'},fingerprint)).toBeNull();
  expect(publicRecipient({...event,pull_request:{...event.pull_request,body:''}},env,fingerprint)).toBeNull();
  expect(publicRecipient({...event,pull_request:{...event.pull_request,head:{...event.pull_request.head,repo:{...repo,id:9}}}},env,fingerprint)).toBeNull();
  expect(()=>publicRecipient(event,env,'0'.repeat(64))).toThrow();
  const r=publicRecipient(event,env,fingerprint);expect(r.kid).toBe(fingerprint);
  const png=Buffer.alloc(2000,17);Buffer.from('89504e470d0a1a0a','hex').copy(png);
  const files=new Map(proofNames.map(n=>[n,png]));
  expect(()=>sealImages(new Map([[proofNames[0],png]]),r)).toThrow();
  const sealed=sealImages(files,r),dec=x=>Buffer.from(x,'base64');
  expect(Object.keys(sealed).sort()).toEqual(['aad','alg','ciphertext','iv','kid','tag','v','wrappedKey']);
  const contentKey=privateDecrypt({key:privateKey,oaepHash:'sha256',padding:constants.RSA_PKCS1_OAEP_PADDING},dec(sealed.wrappedKey));
  try {
    const d=createDecipheriv('aes-256-gcm',contentKey,dec(sealed.iv));d.setAAD(Buffer.from(sealed.aad));d.setAuthTag(dec(sealed.tag));
    const archive=Buffer.concat([d.update(dec(sealed.ciphertext)),d.final()]);
    expect(execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8'}).trim().split('\n')).toEqual([...proofNames]);
    expect(execFileSync('tar',['-xOf','-',proofNames[1]],{input:archive})).toEqual(png);
  }finally{contentKey.fill(0);}
});
