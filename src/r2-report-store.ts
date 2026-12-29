/** Worker-compatible R2 signer. Credentials never enter task state, and only the
 * narrowly scoped object URL leaves this module. The independently signed
 * checksum is verified by S3 PutObject even for UNSIGNED-PAYLOAD presigning. */
import { CompanyError } from './core-errors.ts';

export interface ReportStore {
  readonly maxBytes: number;
  preparePut(key: string, file: { sizeBytes: number; contentType: string; sha256: string }): Promise<{ uploadUrl: string; headers: Record<string, string> }>;
  getUrl(key: string): Promise<string>;
  head(key: string): Promise<{ sizeBytes: number; contentType?: string } | null>;
  remove(key: string): Promise<void>;
}

const enc = new TextEncoder();
const encode = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hex = (v: ArrayBuffer) => Array.from(new Uint8Array(v), b => b.toString(16).padStart(2, '0')).join('');
const hash = async (s: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function mac(k: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', k, { name:'HMAC', hash:'SHA-256' }, false, ['sign']), enc.encode(data));
}
const defaultMaxBytes = 2 * 1024 ** 3;
const reject = () => new CompanyError('invalid', '报告对象或文件描述无效');
const upstream = () => new CompanyError('upstream_error', '报告对象存储请求失败', true);
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const objectKey = new RegExp('^reports/v1/' + uuid + '/' + uuid + '$');

export function createR2ReportStore(env: Record<string, string | undefined>, options: { fetch?: typeof fetch; now?: () => Date } = {}): ReportStore | undefined {
  const endpoint = env.R2_REPORTS_ENDPOINT, bucket = env.R2_REPORTS_BUCKET;
  const access = env.R2_REPORTS_ACCESS_KEY_ID, secret = env.R2_REPORTS_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !access || !secret) return undefined;
  let origin: URL;
  try { origin = new URL(endpoint); } catch { return undefined; }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.port ||
    origin.pathname !== '/' || origin.search || origin.hash ||
    !/^[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/.test(origin.hostname) ||
    bucket !== 'sck' || !/^[A-Za-z0-9]+$/.test(access)) return undefined;
  const maxBytes = env.R2_REPORTS_MAX_BYTES === undefined ? defaultMaxBytes : Number(env.R2_REPORTS_MAX_BYTES);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > defaultMaxBytes) return undefined;

  const request = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  async function sign(method: string, key: string, headers: Record<string,string> = {}, expires = 600): Promise<string> {
    if (!objectKey.test(key)) throw reject();
    const uri = '/' + encode(bucket!) + '/' + key.split('/').map(encode).join('/');
    const signedHeaders: Record<string,string> = { ...headers, host: origin.host };
    const names = Object.keys(signedHeaders).sort();
    const headerNames = names.join(';');
    const canonicalHeaders = names.map(h => h + ':' + signedHeaders[h]!.trim().replace(/\s+/g, ' ') + '\n').join('');
    const date = now().toISOString().replace(/[-:]|\.\d+/g, ''), day = date.slice(0, 8);
    const scope = day + '/auto/s3/aws4_request';
    const query: Record<string,string> = {
      'X-Amz-Algorithm':'AWS4-HMAC-SHA256', 'X-Amz-Credential':access! + '/' + scope,
      'X-Amz-Date':date, 'X-Amz-Expires':String(expires), 'X-Amz-SignedHeaders':headerNames
    };
    const queryString = Object.keys(query).sort().map(k => encode(k) + '=' + encode(query[k]!)).join('&');
    // S3 query presigning fixes this final field to UNSIGNED-PAYLOAD; PUT's actual digest
    // remains bound by both signed checksum headers and enforced by R2.
    const canonical = [method, uri, queryString, canonicalHeaders, headerNames, 'UNSIGNED-PAYLOAD'].join('\n');
    try {
      let k = await mac(enc.encode('AWS4' + secret!), day);
      for (const part of ['auto','s3','aws4_request']) k = await mac(k, part);
      const signature = hex(await mac(k, ['AWS4-HMAC-SHA256',date,scope,await hash(canonical)].join('\n')));
      return origin.origin + uri + '?' + queryString + '&X-Amz-Signature=' + signature;
    } catch { throw upstream(); }
  }
  async function execute(method:string,key:string):Promise<Response>{
    const url = await sign(method,key,{},60);
    try { return await request(url,{method,redirect:'error',signal:AbortSignal.timeout(10_000)}); } catch { throw upstream(); }
  }

  return {
    maxBytes,
    async preparePut(key,file) {
      if (!['image/png','image/webp','image/jpeg'].includes(file.contentType) ||
        !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 1 || file.sizeBytes > 2 * 1024 ** 2 ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) throw reject();
      const headers = {
        'content-length':String(file.sizeBytes), 'content-type':file.contentType,
        'x-amz-content-sha256':file.sha256,
        'x-amz-checksum-sha256':btoa(String.fromCharCode(...file.sha256.match(/../g)!.map(v=>parseInt(v,16)))),
        // Prevent replacing a previously committed object while upload link remains valid.
        'if-none-match':'*'
      };
      return {uploadUrl:await sign('PUT',key,headers),headers};
    },
    getUrl: key => sign('GET', key),
    async head(key) {
      const response = await execute('HEAD',key);
      if (response.status === 404) return null;
      if (!response.ok) throw upstream();
      const length = response.headers.get('content-length');
      if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) throw upstream();
      return {sizeBytes:Number(length),contentType:response.headers.get('content-type') ?? undefined};
    },
    async remove(key) {
      const response = await execute('DELETE',key);
      if (!response.ok && response.status !== 404) { void response.body?.cancel().catch(()=>{}); throw upstream(); }
      void response.body?.cancel().catch(()=>{});
    }
  };
}
