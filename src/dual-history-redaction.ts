/** Display projection for company-issued instructions only. Never changes the audit record.
 * Inspect bounded decoded views for credentials, but splice only matched ranges in the source;
 * never use the decoded text as the user's message or treat indentation as a secret by itself. */
type Span = [number, number];
const mask = '[redacted]';
const sensitiveKey=(k:string)=>/(?:token|password|passwd|secret|api[_-]?key)$/i.test(k)
  || /(?:^|[_-])(?:(?:access|secret)[_-]?key(?:[_-]?id)?|(?:private|auth|session|signing|encryption)[_-]?key|credential|code[_-]?verifier|login[_-]?(?:grant|url))$/i.test(k)
  || /^(?:(?:proxy[-_])?authorization|(?:set[-_]|session[-_])?cookies?|user[-_]session|密钥|私钥|口令|密码|令牌|会话凭据|授权码|登录票据)$/i.test(k);
const queryKey = (k:string) => sensitiveKey(k) || /^(?:code|ticket|sig(?:nature)?|x-(?:amz|goog)-[\w-]+)$/i.test(k);
const eol = /[\r\n\u2028\u2029]/;
const atom = /[^\s,;)}\]<>"'`，。；、！？（）]+/y;
function atomEnd(s:string, p:number) { atom.lastIndex=p; return p+(atom.exec(s)?.[0].length??0); }
function hspace(s:string,p:number) { while(s[p]===' '||s[p]==='\t')p++;return p; }
function quotedEnd(s:string,p:number) {
  const q=s[p]; for(let j=p+1;j<s.length;j++) {
    if(s[j]==='\\')j++;else if(s[j]===q)return j+1;
  } return s.length;
}
function valueEnd(s:string,p:number):number {
  if(s[p]==='"'||s[p]==="'"||s[p]==='`')return quotedEnd(s,p);
  if(s[p]==='{'||s[p]==='['){
    const closes=[s[p]==='{'?'}':']'];
    for(let j=p+1;j<s.length;j++){
      const c=s[j];if(c==='"'||c==="'"){j=quotedEnd(s,j)-1;continue;}
      if(c==='{'||c==='[')closes.push(c==='{'?'}':']');
      else if(c==='}'||c===']'){if(c!==closes.pop())return s.length;if(!closes.length)return j+1;}
    }
    return s.length; // incomplete structured credential: no trustworthy end
  }
  if(s[p]==='<')return p+(/^<[^>\r\n]*>?/.exec(s.slice(p))?.[0].length??0);
  return atomEnd(s,p);
}
const cookieName=/[A-Za-z0-9!#$%&'*+.^_|\x60~-]+[ \t]*=[ \t]*/y;
function scan(s:string, mark:(lo:number,hi:number)=>void) {
  const known=new Set<string>();
  const remember=(v:string)=>{if(v.length>=2&&['"',"'"].includes(v[0])&&v.at(-1)===v[0])v=v.slice(1,-1);
    if(v.length>=8&&/^[A-Za-z0-9._~+\/=-]+$/.test(v))known.add(v);};
  // Within a header only consume its typed value(s), including actual folded continuation
  // pairs. Ordinary indented text, even immediately after a header, is not an HTTP field.
  const cookieEnd=(p:number)=>{
    let j=p;
    while(j<s.length){
      cookieName.lastIndex=j;const pair=cookieName.exec(s);
      if(!pair){if(j===p){const end=valueEnd(s,j);remember(s.slice(j,end));return end;}break;}
      const a=cookieName.lastIndex,b=valueEnd(s,a);remember(s.slice(a,b));j=b;
      const sem=hspace(s,j);if(s[sem]!==';')break;
      const next=hspace(s,sem+1);
      cookieName.lastIndex=next;if(!cookieName.test(s))break;
      j=next;
    }return j;
  };
  const group=(rx:RegExp,fn:(m:RegExpMatchArray,i:number)=>void)=>{for(const m of s.matchAll(rx))fn(m,m.index!);};
  group(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi,(m,i)=>mark(i,i+m[0].length));
  group(/\b(eyJ[\w-]{5,}\.[\w-]+\.[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:github_pat_|gh[pousr]_|sk-(?:ant-)?|xox[abpsr]-|glpat-|npm_)([\w-]{8,}))/g,(m,i)=>{
    mark(i,i+m[0].length);if(m[2])remember(m[2]);
  });
  group(/\/api\/mcp\/g\/([A-Za-z0-9_-]+)/gi,(m,i)=>{mark(i,i+m[0].length);remember(m[1]);});
  group(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`()，。；、！？（）]+/gi,(m,i)=>{
    const url=m[0],userinfo=/^[^:]+:\/\/([^\/?#]*?)@/i.exec(url);
    if(userinfo&&(userinfo[0].length<url.length||userinfo[1]!=='user:pass')){
      mark(i,i+url.length);remember(userinfo[1].split(':').slice(1).join(':'));
    }
    if([...url.matchAll(/[?&#;]([\w.-]+)=([^&#;]+)/g)].some(x=>queryKey(x[1])))mark(i,i+url.length);
  });
  group(/[?？&#;]([\w.-]+)=/g,(m,i)=>{if(queryKey(m[1])){
    const p=i+m[0].length;const v=/^[^\s&#;,<>"'`)}\]，。；、！？（）]+/.exec(s.slice(p))?.[0];
    if(v){mark(p,p+v.length);remember(v);}
  }});
  group(/\b(?:Bearer|Basic)(?:[ \t]+|[ \t]*\r?\n[ \t]*)([A-Za-z0-9._~+/=-]+)/gi,(m,i)=>{mark(i+m[0].length-m[1].length,i+m[0].length);remember(m[1]);});
  const fields=/(\b[a-z][\w-]*|密钥|私钥|口令|密码|令牌|会话凭据|授权码|登录票据)["']?[ \t]*[:=][ \t]*/gi;
  group(fields,(m,i)=>{
    if(!sensitiveKey(m[1]))return;
    let p=i+m[0].length;
    // An actual assignment may place its scalar on the immediately following line.
    if(eol.test(s[p]??''))p=hspace(s,p+(s.startsWith('\r\n',p)?2:1));
    const cookie=/cookie/i.test(m[1]),auth=/authorization/i.test(m[1]);
    let end:number;
    if(cookie&&!/["'`{\[]/.test(s[p]??''))end=cookieEnd(p);
    else if(auth&&/^[A-Za-z][A-Za-z0-9_-]*[ \t]+/.test(s.slice(p))){
      const schemeEnd=atomEnd(s,p),v=hspace(s,schemeEnd);
      // Basic/Bearer have one token68. Other, parameterized schemes may contain spaces
      // and commas; keep the opaque field value together up to its header/markup boundary.
      if(/^(?:bearer|basic|negotiate)$/i.test(s.slice(p,schemeEnd))){
        end=atomEnd(s,v);remember(s.slice(v,end));
      }else{end=p+(/^[^\r\n\u2028\u2029`<>]+/.exec(s.slice(p))?.[0].length??0);}
    }else end=valueEnd(s,p);
    if(end>p){mark(p,end);remember(s.slice(p,end));}
    if(cookie||auth){
      let j=end;
      for(;;){
        const fold=(cookie?/^[ \t]*;?[ \t]*(?:\r\n|[\r\n\u2028\u2029])[ \t]+(?:;[ \t]*)?/:/^[ \t]*(?:\r\n|[\r\n\u2028\u2029])[ \t]+/).exec(s.slice(j));if(!fold)break;
        const a=j+fold[0].length;cookieName.lastIndex=a;
        if(cookie&&cookieName.test(s)){j=cookieEnd(a);mark(a,j);continue;}
        // A bare encoded token can also be folded; require a complete token-only line.
        const t=/^[A-Za-z0-9._~+/=-]+(?=[ \t]*(?:\r?\n|$))/.exec(s.slice(a));
        if(!t)break;j=a+t[0].length;mark(a,j);
      }
    }
  });
  // A credential may be echoed verbatim outside the recognized field (including on a
  // folded line). Mask that known long scalar, not its neighbours or subsequent lines.
  if(known.size)group(/[A-Za-z0-9._~+\/=-]+/g,(m,i)=>{if(known.has(m[0]))mark(i,i+m[0].length);});
}
type View={s:string;starts:number[];ends:number[]};
function transform(v:View,rx:RegExp,decode:(word:string)=>string):View{
  let j=0,s='';const starts:number[]=[],ends:number[]=[];
  const copy=(to:number)=>{s+=v.s.slice(j,to);for(;j<to;j++){starts.push(v.starts[j]);ends.push(v.ends[j]);}};
  for(const m of v.s.matchAll(rx)){
    const a=m.index!,b=a+m[0].length,word=decode(m[0]);if(word===m[0])continue;
    copy(a);s+=word;for(let k=0;k<word.length;k++){starts.push(v.starts[a]);ends.push(v.ends[b-1]);}j=b;
  }
  if(!j)return v;copy(v.s.length);return {s,starts,ends};
}
export function historyText(input:string):string {
  const s=input.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'');
  const spans:Span[]=[];const add=(a:number,b:number)=>{if(a<b)spans.push([a,b]);};
  scan(s,add);
  if(s.normalize('NFKC')!==s||/%[0-9a-f]{2}|&(?:amp|#38|#x26);/i.test(s)){
    let v:View={s,starts:Array.from({length:s.length},(_,i)=>i),ends:Array.from({length:s.length},(_,i)=>i+1)};
    // Keep prose terminators as termini. Folding a Chinese comma into a legal URI
    // comma would incorrectly swallow the explanatory sentence after a signed URL.
    const nfkc=(view:View)=>transform(view,/[^\x00-\x7f]/gu,w=>/[，。；、！？（）]/u.test(w)?w:w.normalize('NFKC'));
    v=nfkc(v);
    for(let depth=0;depth<3;depth++){
      // Decode one UTF-8 scalar at a time to retain its exact source span.
      const next=transform(v,/%f[0-4](?:%[89ab][\da-f]){3}|%e[\da-f](?:%[89ab][\da-f]){2}|%[cd][\da-f]%[89ab][\da-f]|%[\da-f]{2}|&(?:amp|#38|#x26);/gi,w=>{
        if(w[0]==='&')return '&';try{return decodeURIComponent(w);}catch{return w;}
      });
      if(next===v)break;v=nfkc(next);
    }
    if(v.s!==s){
      const mapped:Span[]=[];
      scan(v.s,(a,b)=>{if(a<b)mapped.push([v.starts[a],v.ends[b-1]]);});
      // Encoded separators (especially %0A) can split one opaque serialized credential
      // into apparent independent fields. Excise that wire atom, not the rest of the record.
      mapped.sort((a,b)=>a[0]-b[0]);let cur=0;
      for(const m of s.matchAll(/[^\s<>"'`()，。；、！？（）]+/g)){
        const a=m.index!,b=a+m[0].length;while(cur<mapped.length&&mapped[cur][1]<=a)cur++;
        if(cur<mapped.length&&mapped[cur][0]<b&&/%[\da-f]{2}/i.test(m[0]))add(a,b);
      }
      for(const [a,b] of mapped)add(a,b);
    }
  }
  if(!spans.length)return s;
  spans.sort((a,b)=>a[0]-b[0]);let out='',j=0;
  for(const [a,b] of spans){if(b<=j)continue;if(a>=j)out+=s.slice(j,a)+mask;j=b;}
  return out+s.slice(j);
}
