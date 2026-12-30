/** Approved NON-sensitive diagnostic sources only. This is a disclosure
 * boundary, not a license to read arbitrary files or request/customer bodies.
 * Keep multiline context until after redaction; never filter raw lines. This
 * module is deliberately pure (shared by runner, storage and Worker gateway). */
import { dualDisplayText } from '../dual-display-text.ts';
import { redactText } from '../ops/redact.ts';

const MASK='[redacted]';
const beginPem=/-----BEGIN(?:[ \t]|$)/i;
const endPem=/-----END(?:[ \t]|$)/i;
// Percent-encoding is inspected, never decoded into returned output.
function probe(value:string):string {
  let out=value;
  for(let i=0;i<2;i++){
    out=out.replace(/(?:%[0-9a-f]{2})+/gi,encoded=>{try{return decodeURIComponent(encoded);}catch{return encoded;}})
      .replace(/%([0-7][0-9a-f])/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16)))
      .replace(/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2}))/gi,(_,u:string|undefined,x:string|undefined)=>String.fromCharCode(parseInt((u??x)!,16)))
      .replace(/\\\//g,'/').replace(/\\([nrt])/g,(_,kind:string)=>kind==='n'?'\n':kind==='r'?'\r':'\t');
  }
  return out;
}
function normalizedKey(value:string):string{return probe(value).replace(/[-_.\s]/g,'').toLowerCase();}
function secretField(value:string):boolean {
  const key=normalizedKey(value);
  return /(?:token|password|passwd|secret|apikey|privatekey|accesskey|credential|cookie|tokenhash|secrethash|accesskeyid|privatekeypem|credentials|secrets|apikeys|privatekeys|accesskeys)$/.test(key)
    || /^(?:auth|authentication|oauth|private|tokens|keys|passwords|passwds|jwt|jwts|sessions|accesstokens|refreshtokens|idtokens|authorizationcodes|oauthcodes|secrettokens|clientassertions|authorization|proxyauthorization|authorizationheader|proxyauthorizationheader|cookie|cookies|setcookie|headers|requestheaders|responseheaders|loginurl|logingrant|loginchallenge|activationurl|codeverifier|authorizationcode|oauthcode|clientassertion|assertion|signature|sig|sessionid|sessionkey|ticket|xamz.*|customer|customerdata|requestbody|responsebody|body|rawbody|payload|environment|env)$/.test(key);
}
const urlPattern=/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
function secretUrl(value:string):boolean {
  const inspected=probe(value);
  return /:\/\/[^/?#\s]*@/.test(inspected)
    || /\/api\/(?:agent-login(?:[/?#]|$)|mcp\/g\/)/i.test(inspected)
    || /[?&#]([^=?&#\s]+)=/g.test(inspected)&&[...inspected.matchAll(/[?&#]([^=?&#\s]+)=/g)].some(m=>normalizedKey(m[1]!)==='code'||secretField(m[1]!));
}
function maskOpaque(value:string):string {
  return value.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi,match=>match.split(/\s/,1)[0]+' '+MASK)
    .replace(/\b(?:github_pat_|gh[pousr]_|sk-(?:ant-)?)[A-Za-z0-9_-]+/gi,MASK)
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){0,2}/g,MASK)
    .replace(urlPattern,url=>secretUrl(url)?MASK:url)
    // A naked URL query (including percent-encoded field names) is also
    // sensitive. Strip its value without exposing delimiters or fragments.
    .replace(/([?&#])([^=?&#\s]+)=([^\s&#<>"']*)/g,(match,joiner:string,key:string)=>normalizedKey(key)==='code'||secretField(key)?joiner+key+'='+MASK:match);
}
/** A plaintext assignment may contain unquoted, spaced or folded values.
 * Conservatively retain the useful prefix, never try to delimit its value. */
const assignment=/(^|[\s,{[(;])["']?([a-z][a-z0-9_.-]{0,95})["']?\s*[:=][ \t]*/gi;
function sensitiveAssignment(value:string):{start:number;prefix:string;pending:boolean}|undefined {
  for(const match of value.matchAll(assignment)){
    if(!secretField(match[2]!))continue;
    return {start:match.index!,prefix:match[0],pending:!value.slice(match.index!+match[0].length).trim()};
  }
  return undefined;
}
// Fixed safe result fields from registered runtime/readlink projections only.
// A bare 40-hex value is still opaque; do not whitelist all hashes.
const fixedReleaseLine=/^(?:sha=[a-f0-9]{40}|target=plugin-releases\/[a-f0-9]{40}(?:\/runtime)?)$/;
const releaseSha=/^[a-f0-9]{40}$/;
const releaseVersion=/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev)(?:\.\d{1,6})?)?(?:\+[a-f0-9]{7,40})?$/;
const releaseEvents=new Set(['release','deploy','deployment','commit','runtime-version','runtime_version']);
function plain(value:string,fixedMetadata=false):string {
  if(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(value.replace(/\t/g,'')))return MASK;
  const inspected=probe(value);
  // Obfuscated representations are not a reason to emit the decoded bytes.
  if(inspected!==value&&(beginPem.test(inspected)||endPem.test(inspected)||
    sensitiveAssignment(inspected)||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(inspected.replace(/\t/g,''))||maskOpaque(inspected)!==inspected||redactText(inspected)!==inspected))return MASK;
  // Opaque fragments are common after log rotation or a partial PEM window.
  // Only exact, unmodified projection lines may bypass the opaque-fragment
  // guard. This runs inside the multiline state machine AFTER its header,
  // PEM, malformed/partial-window and control/encoding checks.
  if(fixedMetadata&&fixedReleaseLine.test(value))return value;
  const bare=value.trim();
  if(/^[a-z0-9+/=_-]{32,}$/i.test(bare)||
     /^[a-z0-9+/]{8,}={0,2}$/i.test(bare)&&/[0-9+/=]/.test(bare))return MASK;
  let out=maskOpaque(value);
  const a=sensitiveAssignment(out);
  if(a)out=out.slice(0,a.start)+a.prefix+MASK;
  return dualDisplayText(redactText(out));
}
// The allowance belongs only to the parsed top-level release record; never
// propagate it to a nested object, array, or JSON-encoded message string.
function structured(value:unknown,depth:number,allowRelease=false):unknown {
  if(depth>12)return MASK;
  if(typeof value==='string')return value?redactRows(splitRows(value),{fixedMetadata:false}).join('\n'):'';
  if(Array.isArray(value))return value.map(item=>structured(item,depth+1,false));
  if(value&&typeof value==='object'){
    const row=value as Record<string,unknown>;
    const releaseObject=allowRelease&&depth===0&&(typeof row.version==='string'&&!/\s/.test(row.version)&&releaseVersion.test(row.version)
      ||typeof row.event==='string'&&releaseEvents.has(row.event));
    return Object.fromEntries(Object.entries(row).map(([key,item])=>[plain(key),
      // The secret-field test always wins, including an entire sensitive
      // parent object. Only an exact sha field with explicit release/commit
      // semantics is preserved, never an opaque payload or generic value.
      secretField(key)?MASK:releaseObject&&key==='sha'&&typeof item==='string'&&item.length===40&&releaseSha.test(item)
        ?item:structured(item,depth+1,false)]));
  }
  return value;
}
// The journal adapter adds only these fixed prefixes after first projection.
function structuredPart(value:string):{prefix:string;body:string}|undefined{
  const prefix=/^(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?(?:priority=[0-7] )?/.exec(value)?.[0]??'';
  const body=value.slice(prefix.length);
  return /^\s*(?:\{|\[\s*(?:\{|["\d]|\]|true\b|false\b|null\b))/.test(body)?{prefix,body}:undefined;
}
function redactLine(value:string,fixedMetadata:boolean):string {
  // Keep useful JSON event status and stack messages, but recursively mask
  // credential/headers/body fields including array/objects, never raw values.
  const part=structuredPart(value);
  if(part){
    try{
      const parsed:unknown=JSON.parse(part.body);
      if(parsed&&typeof parsed==='object')return part.prefix+JSON.stringify(structured(parsed,0,fixedMetadata));
    }catch{return part.prefix+MASK;} // unparseable/truncated structured data has no safe boundaries
  }
  return plain(value,fixedMetadata);
}
type WindowOptions={truncatedStart?:boolean;truncatedEnd?:boolean;fixedMetadata?:boolean};
// At a clipped beginning, suppress uncertain continuations until an actual
// recognizable record. Ordinary complete reads do not require this whitelist.
const recordStart=/^(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d|\[(?:drain|native|runner|dispatcher|自更新|INFO|WARN|ERROR|DEBUG)\]|(?:DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|TRACE|Notice|Error):?\s|(?:runner|service|backend)\s+(?:started|stopped|ready|healthy|failed)\b)/u;
function validStructured(line:string):boolean{
  const part=structuredPart(line);
  if(!part)return false;
  try{const parsed:unknown=JSON.parse(part.body);return !!parsed&&typeof parsed==='object';}catch{return false;}
}
function redactRows(rows:string[],options:WindowOptions):string[] {
  let pem=false,header=false,headerPending=false,unknown=!!options.truncatedStart;
  const firstPem=rows.findIndex(row=>beginPem.test(probe(row))||endPem.test(probe(row)));
  const firstMarkers=firstPem>=0?probe(rows[firstPem]!):'';
  const firstBegin=firstMarkers.search(beginPem),firstEnd=firstMarkers.search(endPem);
  const orphanEnd=firstEnd>=0&&(firstBegin<0||firstEnd<firstBegin);
  return rows.map((original,index)=>{
    // Keep one output placeholder per physical input row. Do not prepend
    // journal timestamps or PRIORITY until this state machine is complete.
    if(options.truncatedEnd&&index===rows.length-1||orphanEnd&&index<firstPem)return MASK;
    const line=original.replace(/\x1b\[[0-9;]*m/g,''); // only strip well-formed colour SGR
    const inspected=probe(line);
    if(pem||beginPem.test(inspected)||endPem.test(inspected)){
      // A complete or orphan block is still replaced in full. Last marker
      // determines state in case a record closes then opens another block.
      const upper=inspected.toUpperCase(),lastBegin=upper.lastIndexOf('-----BEGIN'),lastEnd=upper.lastIndexOf('-----END');
      if(lastBegin>=0||lastEnd>=0)pem=lastBegin>lastEnd;
      header=false;headerPending=false;
      return MASK;
    }
    const structured=structuredPart(line),completeStructured=!!structured&&validStructured(line);
    const boundary=recordStart.test(line)||completeStructured||!options.truncatedStart&&/^priority=[0-7] /.test(line);
    if(unknown){
      if(!boundary)return MASK;
      unknown=false;
    }
    if(header){
      if(!line.trim()){header=false;headerPending=false;return '';}
      if(headerPending||/^\s/.test(line)||!boundary){headerPending=false;return MASK;}
      header=false;headerPending=false;
    }
    if(structured&&!completeStructured){unknown=true;return structured.prefix+MASK;}
    const a=sensitiveAssignment(inspected);
    if((a&&!completeStructured)||/\b(?:Bearer|Basic)[ \t]*$/i.test(inspected)){
      header=true;headerPending=!!a?.pending||/\b(?:Bearer|Basic)[ \t]*$/i.test(inspected);
    }
    return redactLine(line,options.fixedMetadata!==false&&line===original);
  });
}
function splitRows(text:string):string[]{
  return text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n');
}
export function redactDiagnosticLog(text:string):string{
  return text?redactRows(splitRows(text),{}).join('\n'):'';
}
/** Slice only after full-window redaction. A clipped raw suffix must not be
 * rendered (the reader may instead discard it and leave truncatedEnd unset). */
export function diagnosticLogLines(text:string,limit=500,options:WindowOptions={}):string[]{
  const n=Number.isInteger(limit)?Math.min(500,Math.max(1,limit)):500;
  return text?redactRows(splitRows(text),options).filter(Boolean).slice(-n):[];
}
export function projectSafeDiagnosticLine(value:unknown):string{
  return typeof value==='string'?redactDiagnosticLog(value):MASK;
}
export function projectSafeJournalMessages(raw:string,limit=500):{stdout:string;valid:boolean}{
  const allowed=new Set(['MESSAGE','PRIORITY','__CURSOR','__REALTIME_TIMESTAMP','__MONOTONIC_TIMESTAMP','_BOOT_ID','__SEQNUM','__SEQNUM_ID']);
  const rows:string[]=[],prefixes:string[]=[];
  for(const line of raw.split(/\r?\n/)){
    if(!line.trim())continue;
    try{
      const row=JSON.parse(line) as Record<string,unknown>;
      if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!allowed.has(k))||typeof row.MESSAGE!=='string')return {stdout:'',valid:false};
      const priority=/^[0-7]$/.test(String(row.PRIORITY??''))?'priority='+String(row.PRIORITY)+' ':'';
      const micros=typeof row.__REALTIME_TIMESTAMP==='string'&&/^\d{1,16}$/.test(row.__REALTIME_TIMESTAMP)?Number(row.__REALTIME_TIMESTAMP):NaN;
      const millis=Number.isSafeInteger(micros)?Math.trunc(micros/1000):NaN;
      const at=Number.isFinite(millis)?new Date(millis).toISOString()+' ':'';
      for(const messageLine of splitRows(row.MESSAGE)){rows.push(messageLine);prefixes.push(at+priority);}
    }catch{return {stdout:'',valid:false};}
  }
  // Journal -n samples a suffix of records, not necessarily a complete PEM
  // or folded header. Process all MESSAGE rows as one stream. Prefixes are
  // fixed safe timestamp/priority only, applied after masking.
  const n=Number.isInteger(limit)?Math.min(500,Math.max(1,limit)):500;
  const startsWithContinuation=!!rows.length&&(/^\s/.test(rows[0]!)||plain(rows[0]!)===MASK&&!recordStart.test(rows[0]!)&&!validStructured(rows[0]!));
  return {stdout:redactRows(rows,{truncatedStart:startsWithContinuation}).map((line,i)=>prefixes[i]!+line).slice(-n).join('\n'),valid:true};
}
