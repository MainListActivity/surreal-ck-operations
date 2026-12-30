import { expect,test } from 'bun:test';
import { redactDiagnosticLog,diagnosticLogLines,projectSafeJournalMessages } from '../src/cloud/diagnostic-log-redaction.ts';
import { applyControlledPipeline,compileControlledRequest } from '../src/cloud/controlled-command.ts';
import { storeCloudAssetResult } from '../src/cloud/ops-jobs.ts';

const marker=(id:string)=>'fixture-only-'+id+'-DO-NOT-RETURN';
const journal=(messages:string[])=>messages.map((MESSAGE,i)=>JSON.stringify({MESSAGE,PRIORITY:String(i%8),
  __REALTIME_TIMESTAMP:'1798621212000000'})).join('\n');
const absent=(value:string,markers:string[])=>{for(const secret of markers)expect(value).not.toContain(secret);};

test('registered diagnostics preserve actual error, stack, start, Chinese updater and JSON fields',()=>{
  const input=[
    '2026-12-30T13:45:13Z ERROR backend connection failed: Method not allowed',
    '    at dispatch (/opt/company/runtime.ts:18:31)',
    '[自更新] 已切换到 0.13.175，等待执行端重启后确认',
    '[drain] drain=true reason=prepared_update blocked_sessions=-',
    JSON.stringify({event:'request_failed',status:503,detail:'upstream connection timed out',nested:{code:'timeout',count:2}}),
  ].join('\n');
  const output=redactDiagnosticLog(input);
  expect(output).toBe(input);
  expect(diagnosticLogLines(input,2)).toEqual(input.split('\n').slice(-2));
  expect(redactDiagnosticLog(output)).toBe(output);
});

test('all credential families and escaped URL query/header/object variants masked after real multiline projection',()=>{
  const ids=['bearer','pat','octopat','api','jwt','urluser','urlpass','signed','query','encoded','nested','login','cookie','auth','private','client','legacy','encodedAuth'];
  const [bearer,pat,octopat,api,jwt,urluser,urlpass,signed,query,encoded,nested,login,cookie,auth,priv,client,legacy,encodedAuth]=ids.map(marker);
  const raw=[
    'ERROR request rejected Bearer '+bearer, 'INFO ghp_'+pat,
    'INFO github_pat_'+octopat,'INFO sk-'+api,'INFO eyJ'+jwt+'.payload.signature',
    'ERROR postgres://'+urluser+':'+urlpass+'@fixture.invalid/db',
    'ERROR https://fixture.invalid/p?X-Amz-Signature='+signed,
    'ERROR /redirect?code='+query+'&next=done',
    'ERROR https://fixture.invalid/p?%2561ccess_token='+encoded,
    'INFO https://fixture.invalid/p?token=already-redacted',
    JSON.stringify({event:'failed',headers:{Authorization:auth,Cookie:cookie},data:{private_key:priv,client_secret:client,nested:{accessToken:nested}},message:'connection failed'}),
    'ERROR loginUrl=https://fixture.invalid/'+login,
    'ERROR Cookie: fixture='+cookie+'; other='+auth,
    'ERROR Authorization: Basic '+auth,
    'ERROR /api/mcp/g/'+legacy,
    'ERROR https%3A%2F%2Ffixture.invalid%2F%3Fcode%3D'+encodedAuth,
    'INFO backend ready',
  ].join('\n');
  const safe=redactDiagnosticLog(raw);
  absent(safe,ids.map(marker));expect(safe).toContain('[redacted]');
  expect(safe).toContain('connection failed');expect(safe).toContain('INFO backend ready');
  // idempotence: the same approved result passes runner/storage/gateway
  absent(redactDiagnosticLog(safe),ids.map(marker));
  const stored=storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:safe,stderr:'',command:marker('raw')});
  absent(stored,ids.map(marker));expect(stored).not.toContain(marker('raw'));
  expect(JSON.parse(stored).stdout).toContain('connection failed');
  expect(JSON.parse(stored).stdout).toContain('\"event\":\"failed\"');
});

test('PEM blocks, folded Authorization/Cookie and split Bearer across lines are scrubbed BEFORE tail and grep',()=>{
  const secrets=['pem','pem2','fold1','fold2','fold3','bearer','basic','tail'].map(marker);
  const raw=[
    'INFO established connection',
    '-----BEGIN PRIVATE KEY-----',secrets[0],secrets[1],'-----END PRIVATE KEY-----',
    'ERROR Authorization:',secrets[2],'  '+secrets[3],
    'INFO recovered',
    'ERROR Cookie: '+secrets[4],
    '  name='+secrets[5],
    'INFO request complete',
    'INFO Bearer',secrets[6],
    'INFO retry started',
    '-----BEGIN PRIVATE KEY-----',secrets[7], // unfinished block
  ].join('\n');
  const entire=redactDiagnosticLog(raw);
  absent(entire,secrets);
  expect(entire).toContain('INFO recovered');expect(entire).toContain('INFO request complete');expect(entire).toContain('INFO retry started');
  const tail=diagnosticLogLines(raw,10).join('\n');
  absent(tail,secrets);expect(tail).toContain('INFO request complete');
  const {plan,pipeline}=compileControlledRequest('journalctl -u fixture.service -n 500 | grep -F '+secrets[4],
    {platform:'linux',services:['fixture.service'],logServices:['fixture.service']});
  // Search words remain in request memory; the job plan has no raw term.
  expect(plan.pipeline).toEqual([]);expect(JSON.stringify(plan)).not.toContain(secrets[4]);
  expect(applyControlledPipeline(tail,pipeline)).toBe('');
  expect(applyControlledPipeline(tail,[{kind:'grep',term:'request complete'}])).toBe('INFO request complete\n');
});

test('journal MESSAGE boundaries do not split private blocks; strict JSON projection with real timestamp and priority',()=>{
  const secrets=['j-pem1','j-pem2','j-pem3','j-header','j-cookie','j-last'].map(marker);
  const source=journal([
    'INFO backend started',
    '-----BEGIN PRIVATE KEY-----\n'+secrets[0],
    secrets[1],
    secrets[2]+'\n-----END PRIVATE KEY-----',
    'ERROR upstream timeout\n    at dispatch',
    'Authorization: Bearer',
    secrets[3],
    '   '+secrets[4],
    'INFO retry healthy',
    'Cookie:\n  '+secrets[5],
    'INFO finished',
  ]);
  const full=projectSafeJournalMessages(source);
  expect(full.valid).toBe(true);absent(full.stdout,secrets);
  expect(full.stdout).toContain('2026-');expect(full.stdout).toContain('priority=0 INFO backend started');
  expect(full.stdout).toContain('ERROR upstream timeout');expect(full.stdout).toContain('at dispatch');
  expect(full.stdout).toContain('INFO retry healthy');expect(full.stdout).toContain('INFO finished');
  const cut=projectSafeJournalMessages(source,2);
  expect(cut.valid).toBe(true);expect(cut.stdout.split('\n')).toHaveLength(2);absent(cut.stdout,secrets);
  expect(projectSafeJournalMessages(source+'\n{"MESSAGE":"partial')).toEqual({stdout:'',valid:false});
  expect(projectSafeJournalMessages(JSON.stringify({MESSAGE:[1,2,3],PRIORITY:'4'}))).toEqual({stdout:'',valid:false});
  expect(projectSafeJournalMessages(JSON.stringify({MESSAGE:'INFO ok',EXTRA:'not allowed'}))).toEqual({stdout:'',valid:false});
  const structured=projectSafeJournalMessages(journal([JSON.stringify({event:'failed',headers:{Authorization:secrets[3]},error:'actual timeout'})]));
  expect(redactDiagnosticLog(structured.stdout)).toBe(structured.stdout);
  expect(structured.stdout).toContain('actual timeout');absent(structured.stdout,secrets);
});

test('clipped windows do not release orphan PEM fragments, obscured controls or incomplete endings',()=>{
  const hazards=['prefix','short','unmarked','body','partial'].map(marker);
  const tail=diagnosticLogLines([
    '   '+hazards[0],
    '-----END PRIVATE KEY-----',
    'INFO normal error remains',
    'Cookie: '+hazards[1],
    '  '+hazards[2],
    'INFO recovered',
    'ERROR key body '+hazards[4],
  ].join('\n'),500,{truncatedStart:true,truncatedEnd:true}).join('\n');
  absent(tail,hazards);expect(tail).toContain('INFO normal error remains');expect(tail).toContain('INFO recovered');
  expect(projectSafeJournalMessages(journal([hazards[0],'-----END PRIVATE KEY-----','INFO stable'])).stdout).not.toContain(hazards[0]);
  expect(diagnosticLogLines('[arbitrary] '+hazards[3]+'\n[drain] healthy',500,{truncatedStart:true}).join('\n')).not.toContain(hazards[3]);
  expect(redactDiagnosticLog('ERROR Bear\u200ber '+hazards[3])).toBe('[redacted]');
  expect(redactDiagnosticLog('ERROR Bear%E2%80%8Ber '+hazards[3])).toBe('[redacted]');
  expect(redactDiagnosticLog('ERROR Bearer\\n'+hazards[3])).toBe('[redacted]');
  const malformed=redactDiagnosticLog('{\n  "unclassified": "'+hazards[3]+'",\n}\nINFO recovered');
  expect(malformed).not.toContain(hazards[3]);expect(malformed).toContain('INFO recovered');
  expect(redactDiagnosticLog('ERROR Authorization: '+hazards[3]+'\rhidden')).toBe('[redacted]');
  expect(diagnosticLogLines(Array.from({length:600},(_,i)=>'INFO event '+i).join('\n'),500)).toHaveLength(500);
});

test('storage truncates only after strong projection; no raw secret or raw command reappears',()=>{
  const secret=marker('store');
  const raw=['INFO actual error retained','Authorization:\n  '+secret,
    'INFO '+('字'.repeat(200)+'\nINFO ').repeat(600),'Cookie: '+secret].join('\n');
  const stored=storeCloudAssetResult({asset:'arm-free-1',exitCode:0,timedOut:false,truncated:false,
    stdout:raw,stderr:'-----BEGIN PRIVATE KEY-----\n'+secret,command:secret});
  expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(65536);
  const result=JSON.parse(stored);expect(result.truncated).toBe(true);
  absent(stored,[secret]);expect(result.stdout).toContain('INFO actual error retained');
  expect(result.stdout).not.toContain('\uFFFD');
});

test('exact fixed release targets and sha survive repeat projection, storage and pipeline; arbitrary hex remains opaque',()=>{
  const sha='1234567890abcdef1234567890abcdef12345678';
  const target='target=plugin-releases/'+sha+'/runtime';
  const safeRows=['targetWithinRegisteredRoot=true',target,'kind=symlink','targetKind=directory','version=0.13.177','sha='+sha];
  const safe=safeRows.join('\n');
  expect(redactDiagnosticLog(safe)).toBe(safe);
  expect(redactDiagnosticLog('target=plugin-releases/'+sha)).toBe('target=plugin-releases/'+sha);
  expect(redactDiagnosticLog(sha)).toBe('[redacted]');
  for(const invalid of [' sha='+sha,'sha='+sha+' ','sha='+sha.toUpperCase(),'sha='+sha+'extra',
    'target=plugin-releases/'+sha+'/private','target=plugin-releases/'+sha+'/runtime/other','target=plugin-releases/'+sha.toUpperCase()+'/runtime'])
    expect(redactDiagnosticLog(invalid)).toBe('[redacted]');
  const stored=JSON.parse(storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:safe,stderr:''}));
  expect(stored.stdout).toBe(safe);
  expect(redactDiagnosticLog(stored.stdout)).toBe(safe);
  const pipeline=[{kind:'grep' as const,term:sha}];
  expect(applyControlledPipeline(stored.stdout,pipeline)).toBe(target+'\nsha='+sha+'\n');
});

test('only an explicit version or release/commit record keeps an exact structured sha, with sensitive parent precedence',()=>{
  const releaseSha='1234567890abcdef1234567890abcdef12345678';
  const secret='9876543210fedcba9876543210fedcba98765432';
  const row={version:'0.13.177',sha:releaseSha,status:'ok',
    access_token:secret,secret:{version:'0.13.177',sha:secret},
    headers:{event:'release',sha:secret},
    unknown:{sha:secret},
    payload:{version:'0.13.177',sha:secret},
    value:'sha='+secret};
  const expected={version:'0.13.177',sha:releaseSha,status:'ok',
    access_token:'[redacted]',secret:'[redacted]',headers:'[redacted]',unknown:{sha:'[redacted]'},payload:'[redacted]',value:'[redacted]'};
  const projected=redactDiagnosticLog(JSON.stringify(row));
  expect(JSON.parse(projected)).toEqual(expected);
  expect(projected).not.toContain(secret);
  const stored=JSON.parse(storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:projected,stderr:''}));
  expect(JSON.parse(redactDiagnosticLog(stored.stdout))).toEqual(expected);
  expect(JSON.parse(redactDiagnosticLog(JSON.stringify({event:'commit',sha:releaseSha})))).toEqual({event:'commit',sha:releaseSha});
  expect(JSON.parse(redactDiagnosticLog(JSON.stringify({sha:secret})))).toEqual({sha:'[redacted]'});
  expect(JSON.parse(redactDiagnosticLog(JSON.stringify({version:'invalid',sha:secret})))).toEqual({version:'invalid',sha:'[redacted]'});
  const j=projectSafeJournalMessages(journal([JSON.stringify({version:'0.13.177',sha:releaseSha,token:secret})]));
  expect(j.valid).toBe(true);
  expect(j.stdout).toContain(releaseSha);expect(j.stdout).not.toContain(secret);
  expect(redactDiagnosticLog(j.stdout)).toBe(j.stdout);
});

test('40-hex credentials and metadata-looking private continuations remain hidden',()=>{
  const secret='abcdef0123456789abcdef0123456789abcdef01';
  const disguised='sha='+secret;
  for(const raw of [
    secret,'Bearer '+secret,'Basic '+secret,'ghp_'+secret,'github_pat_'+secret,'sk-'+secret,
    'eyJ'+secret+'.'+secret+'.'+secret,'token='+secret,'secret='+secret,'private_key='+secret,
    'Authorization: '+disguised,'Cookie: '+disguised,
    'https://fixture.invalid/health?sig='+secret,
    'https://fixture.invalid/health?X-Amz-Signature='+secret,
    'https://user:'+secret+'@fixture.invalid/health',
    '-----BEGIN PRIVATE KEY-----\n'+disguised+'\ntarget=plugin-releases/'+secret+'/runtime\n-----END PRIVATE KEY-----',
    'Authorization: Bearer\n'+disguised,
    'Cookie:\ntarget=plugin-releases/'+secret+'/runtime',
    'Authorization: Bearer '+secret+'\n'+disguised+'\nINFO recovered',
    'token='+secret+'\n'+disguised,
    JSON.stringify({client_secret:secret,private_key:{sha:secret,version:'0.13.177'}}),
    'bGFuZ3VhZ2Vtb2RlbGJhc2U2NGZyYWdtZW50'+secret,
  ]){
    const masked=redactDiagnosticLog(raw);
    expect(masked).not.toContain(secret);
    expect(masked).toContain('[redacted]');
    const stored=storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:masked,stderr:''});
    expect(stored).not.toContain(secret);
  }
  expect(diagnosticLogLines(disguised,1,{truncatedStart:true})).toEqual(['[redacted]']);
  expect(diagnosticLogLines(disguised,1,{truncatedEnd:true})).toEqual(['[redacted]']);
  expect(projectSafeJournalMessages(journal(['Authorization:',disguised])).stdout).not.toContain(secret);
});

test('obvious credential containers cannot disguise 40-hex values as release-shaped metadata',()=>{
  const publicSha='1234567890abcdef1234567890abcdef12345678';
  const secret='9876543210fedcba9876543210fedcba98765432';
  const forged={version:'0.13.177',sha:secret};
  const containers=['credentials','secrets','auth','authorization','tokens','keys','private',
    'api_keys','private_keys','access_keys','login_credentials','client_secrets','Authentication','OAuth','%63redentials'];
  const nested=Object.fromEntries(containers.map(k=>[k,[{metadata:forged}]]));
  const source={version:'0.13.177',sha:publicSha,tokenCount:42,inputTokens:123,
    ...Object.fromEntries(containers.map(k=>[k,forged])),nested};
  const projected=redactDiagnosticLog(JSON.stringify(source)),safe=JSON.parse(projected);
  expect(safe.sha).toBe(publicSha);expect(safe.tokenCount).toBe(42);expect(safe.inputTokens).toBe(123);
  expect(projected).not.toContain(secret);
  for(const k of containers){expect(safe[k]).toBe('[redacted]');expect(safe.nested[k]).toBe('[redacted]');}
  const stored=JSON.parse(storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:projected,stderr:''}));
  expect(stored.stdout).toBe(projected);
  const journalResult=projectSafeJournalMessages(journal([JSON.stringify(source)]));
  expect(journalResult.valid).toBe(true);expect(journalResult.stdout).toContain(publicSha);expect(journalResult.stdout).not.toContain(secret);
  for(const k of containers.filter(k=>!k.includes('%'))){
    const text=redactDiagnosticLog(k+'=sha='+secret);
    expect(text).toContain('[redacted]');expect(text).not.toContain(secret);
  }
});

test('release allowance is top-level only and cannot reset in nested objects, arrays or JSON strings',()=>{
  const publicSha='1234567890abcdef1234567890abcdef12345678';
  const secret='9876543210fedcba9876543210fedcba98765432';
  const forged={version:'0.13.177',sha:secret};
  const forgedEvent={event:'release',sha:secret};
  const containers=['passwords','jwt','jwts','sessions','accessTokens','refreshTokens','idTokens','authorizationCodes','secretTokens'];
  const row={version:'0.13.177',sha:publicSha,inputTokens:321,outputTokens:42,
    ...Object.fromEntries(containers.map(key=>[key,forged])),
    details:[forged,{nested:forgedEvent}],message:JSON.stringify(forged),
    nested:{message:JSON.stringify([forged,forgedEvent]),object:forgedEvent},
    escaped:JSON.stringify({message:JSON.stringify(forged)})};
  const projected=redactDiagnosticLog(JSON.stringify(row));
  const decoded=JSON.parse(projected);
  expect(projected).not.toContain(secret);
  expect(decoded.sha).toBe(publicSha);expect(decoded.inputTokens).toBe(321);expect(decoded.outputTokens).toBe(42);
  for(const key of containers)expect(decoded[key]).toBe('[redacted]');
  expect(decoded.details[0].sha).toBe('[redacted]');
  expect(decoded.details[1].nested.sha).toBe('[redacted]');
  expect(JSON.parse(decoded.message).sha).toBe('[redacted]');
  expect(JSON.parse(decoded.nested.message)[0].sha).toBe('[redacted]');
  expect(JSON.parse(decoded.escaped).message).not.toContain(secret);
  expect(decoded.nested.object.sha).toBe('[redacted]');
  for(const raw of [JSON.stringify([forged]),JSON.stringify({details:forged}),JSON.stringify({message:JSON.stringify(forged)}),
    JSON.stringify({message:'priority=0 '+JSON.stringify(forgedEvent)})]){
    expect(redactDiagnosticLog(raw)).not.toContain(secret);
    expect(redactDiagnosticLog(raw)).toContain('[redacted]');
  }
  const stored=JSON.parse(storeCloudAssetResult({asset:'mac-native',exitCode:0,timedOut:false,truncated:false,stdout:JSON.stringify(row),stderr:''}));
  expect(stored.stdout).not.toContain(secret);expect(stored.stdout).toContain(publicSha);
  expect(redactDiagnosticLog(stored.stdout)).not.toContain(secret);
  const j=projectSafeJournalMessages(journal([JSON.stringify(row),JSON.stringify([forged])]));
  expect(j.valid).toBe(true);expect(j.stdout).toContain(publicSha);expect(j.stdout).not.toContain(secret);
  expect(redactDiagnosticLog(j.stdout)).not.toContain(secret);
});
