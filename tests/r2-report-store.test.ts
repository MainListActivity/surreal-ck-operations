import { expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { createR2ReportStore } from '../src/r2-report-store.ts';

const host='0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';
const env={ R2_REPORTS_ENDPOINT:'https://'+host, R2_REPORTS_BUCKET:'sck',
  R2_REPORTS_ACCESS_KEY_ID:'SYNTHETICKEY', R2_REPORTS_SECRET_ACCESS_KEY:'fixture-signing-secret' };
const key='reports/v1/12345678-abcd-4321-abcd-123456789abc/87654321-abcd-4321-abcd-123456789abc';
const data=Buffer.from('fixture image content');
const sha256=createHash('sha256').update(data).digest('hex');
const file={sizeBytes:data.length,contentType:'image/png',sha256};
const clock=new Date('2026-12-29T05:20:00.000Z');

test('presigned PUT binds exact object, length, type and checksum; HEAD/GET/DELETE independently verified over HTTP',async()=>{
  const objects=new Map<string,{body:Uint8Array,contentType:string}>();
  let receivedAt=clock.getTime();
  const h=(secret:string|Buffer,msg:string)=>createHmac('sha256',secret).update(msg).digest();
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    const u=new URL(req.url), q=u.searchParams;
    const signature=q.get('X-Amz-Signature');
    const headers=q.get('X-Amz-SignedHeaders')?.split(';')??[];
    const amzDate=q.get('X-Amz-Date')??'';
    const day=amzDate.slice(0,8),scope=day+'/auto/s3/aws4_request';
    if(q.get('X-Amz-Credential')!==env.R2_REPORTS_ACCESS_KEY_ID+'/'+scope || q.get('X-Amz-Algorithm')!=='AWS4-HMAC-SHA256' ||
       !headers.includes('host') || !headers.every(x=>x==='host'||req.headers.has(x)) ||
       Number(q.get('X-Amz-Expires'))<=0 || Number(q.get('X-Amz-Expires'))>600) return new Response(null,{status:403});
    const issued=Date.parse(amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,'$1-$2-$3T$4:$5:$6Z'));
    if(!Number.isFinite(issued)||receivedAt<issued||receivedAt>=issued+1000*Number(q.get('X-Amz-Expires')))return new Response(null,{status:403});
    if(['HEAD','DELETE'].includes(req.method)&&q.get('X-Amz-Expires')!=='60')return new Response(null,{status:403});
    q.delete('X-Amz-Signature');
    const canonical=[req.method,u.pathname,[...q.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([a,b])=>encodeURIComponent(a)+'='+encodeURIComponent(b)).join('&'),
      headers.map(name=>name+':'+(name==='host'?host:req.headers.get(name)!.trim())+'\n').join(''),headers.join(';'),
      // S3 query authentication requires this literal even when a signed checksum header is present.
      // See https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html
      'UNSIGNED-PAYLOAD'].join('\n');
    let k=h('AWS4'+env.R2_REPORTS_SECRET_ACCESS_KEY,day);
    for(const part of ['auto','s3','aws4_request']) k=h(k,part);
    if(h(k,['AWS4-HMAC-SHA256',amzDate,scope,createHash('sha256').update(canonical).digest('hex')].join('\n')).toString('hex')!==signature)
      return new Response(null,{status:403});
    const path=u.pathname;
    if(req.method==='PUT'){
      const bytes=new Uint8Array(await req.arrayBuffer());
      const checksum=createHash('sha256').update(bytes).digest();
      if(!['content-length','content-type','x-amz-content-sha256','x-amz-checksum-sha256','if-none-match'].every(x=>headers.includes(x))||
        bytes.byteLength!==Number(req.headers.get('content-length'))||
        checksum.toString('hex')!==req.headers.get('x-amz-content-sha256')||
        checksum.toString('base64')!==req.headers.get('x-amz-checksum-sha256'))return new Response(null,{status:400});
      if(objects.has(path))return new Response(null,{status:412});
      objects.set(path,{body:bytes,contentType:req.headers.get('content-type')!});return new Response(null);
    }
    if(req.method==='DELETE'){objects.delete(path);return new Response(null,{status:204});}
    const value=objects.get(path);if(!value)return new Response(null,{status:404});
    return new Response(req.method==='HEAD'?null:value.body as Uint8Array<ArrayBuffer>,{headers:{'content-length':String(value.body.byteLength),'content-type':value.contentType}});
  }});
  const forward=async (input:string|URL|Request,init?:RequestInit)=>{
    const u=new URL(String(input));expect(u.hostname).toBe(host);
    return fetch('http://127.0.0.1:'+server.port+u.pathname+u.search,init);
  };
  try{
    const s=createR2ReportStore(env,{fetch:forward as typeof fetch,now:()=>clock})!;
    expect(s.maxBytes).toBe(2147483648);
    const p=await s.preparePut(key,file);
    expect(new URL(p.uploadUrl).searchParams.get('X-Amz-Expires')).toBe('600');
    expect(new URL(p.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe(
      'content-length;content-type;host;if-none-match;x-amz-checksum-sha256;x-amz-content-sha256');
    expect(p.headers).toEqual({
      'content-length':String(data.length),'content-type':'image/png','if-none-match':'*',
      'x-amz-checksum-sha256':createHash('sha256').update(data).digest('base64'),
      'x-amz-content-sha256':sha256,
    });
    expect(p.uploadUrl.includes(env.R2_REPORTS_SECRET_ACCESS_KEY)).toBe(false);
    const put=(url:string,headers:Record<string,string>,body:Buffer)=>forward(url,{method:'PUT',headers,body:new Uint8Array(body)});
    expect(await s.head(key)).toBeNull();
    // Explicitly pin the production regression before any deliberately tampered request.
    expect((await put(p.uploadUrl,p.headers,data)).status).toBe(200);
    await s.remove(key);
    expect(await s.head(key)).toBeNull();
    expect((await put(p.uploadUrl,{...p.headers,'content-type':'image/jpeg'},data)).status).toBe(403);
    const larger=Buffer.concat([data,Buffer.from('x')]);
    expect((await put(p.uploadUrl,{...p.headers,'content-length':String(larger.length)},larger)).status).toBe(403);
    const changed=Buffer.from(data);changed[0]^=1;
    expect((await put(p.uploadUrl,p.headers,changed)).status).toBe(400);
    expect((await put(p.uploadUrl,{...p.headers,'x-amz-content-sha256':'0'.repeat(64)},data)).status).toBe(403);
    expect((await put(p.uploadUrl,{...p.headers,'x-amz-checksum-sha256':Buffer.alloc(32).toString('base64')},data)).status).toBe(403);
    expect((await put(p.uploadUrl,{...p.headers,'if-none-match':'"another-object"'},data)).status).toBe(403);
    expect((await put(p.uploadUrl.replace('/87654321-','/87654322-'),p.headers,data)).status).toBe(403);
    expect((await put(p.uploadUrl,p.headers,data)).status).toBe(200);
    expect((await put(p.uploadUrl,p.headers,data)).status).toBe(412);
    expect(await s.head(key)).toEqual({sizeBytes:data.length,contentType:file.contentType});
    const get=await s.getUrl(key);
    expect(new URL(get).searchParams.get('X-Amz-Expires')).toBe('600');
    expect(Buffer.from(await (await forward(get)).arrayBuffer())).toEqual(data);
    expect((await forward(get,{method:'DELETE'})).status).toBe(403);
    await s.remove(key);expect(await s.head(key)).toBeNull();
    await s.remove(key);expect(objects.size).toBe(0);
    receivedAt=clock.getTime()+600_001;
    expect((await put(p.uploadUrl,p.headers,data)).status).toBe(403);
    expect((await forward(get)).status).toBe(403);
    expect(objects.size).toBe(0);
  }finally{server.stop(true);}
});

test('invalid configuration and keys fail closed; upstream error contains no signed URL or body',async()=>{
  expect(createR2ReportStore({...env,R2_REPORTS_ENDPOINT:'https://example.com'})).toBeUndefined();
  expect(createR2ReportStore({...env,R2_REPORTS_MAX_BYTES:'2147483649'})).toBeUndefined();
  expect(createR2ReportStore({...env,R2_REPORTS_SECRET_ACCESS_KEY:undefined})).toBeUndefined();
  const fail=async()=>{throw new Error('synthetic upstream secret')};
  const s=createR2ReportStore(env,{fetch:fail as unknown as typeof fetch,now:()=>clock})!;
  await expect(s.preparePut('../unrelated',file)).rejects.toThrow('报告对象或文件描述无效');
  await expect(s.preparePut(key,{...file,sizeBytes:2097153})).rejects.toThrow('报告对象或文件描述无效');
  await expect(s.preparePut(key,{...file,contentType:'text/html'})).rejects.toThrow('报告对象或文件描述无效');
  await expect(s.preparePut(key,{...file,sha256:'x'})).rejects.toThrow('报告对象或文件描述无效');
  await expect(s.remove(key)).rejects.toThrow('报告对象存储请求失败');
  await expect(s.head(key)).rejects.toThrow('报告对象存储请求失败');
});
