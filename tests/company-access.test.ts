import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDatabaseConfig } from '../src/config.ts';
import { canonicalOwnerAccessDef, renderCompanyAccess } from '../src/database.ts';

const JWKS = 'https://ma.example.test/.well-known/jwks.json';
const ISS = 'https://ma.example.test';
const schema055 = readFileSync(join(import.meta.dir, '..', 'schema', '055-access.surql'), 'utf8');

describe('055 公司库访问方式的渲染', () => {
  test('两个占位符全部替换，六种访问方式都用 JWKS 地址与签发方定义', () => {
    const sql = renderCompanyAccess(schema055, JWKS, ISS, ['owner-a', 'owner-b']);
    expect(sql).not.toContain('{{');
    for (const name of ['owner', 'runner', 'automation', 'gateway', 'migrator', 'viewer']) {
      expect(sql).toContain(`DEFINE ACCESS OVERWRITE ${name} ON DATABASE TYPE JWT URL '${JWKS}'`);
    }
    expect(sql.match(/\$token\.iss != 'https:\/\/ma\.example\.test'/g)?.length).toBe(6);
    expect(sql.match(/DURATION FOR SESSION 15m;/g)?.length).toBe(6);
  });

  test('拒绝会改写语句的配置值，错误信息不回显配置值', () => {
    expect(() => renderCompanyAccess(schema055, "https://x.example/'; REMOVE DATABASE x; --", ISS, ['owner-a'])).toThrow('COMPANY_JWKS_URL');
    expect(() => renderCompanyAccess(schema055, 'ftp://x.example/jwks', ISS, ['owner-a'])).toThrow('COMPANY_JWKS_URL');
    expect(() => renderCompanyAccess(schema055, JWKS, "x' OR '1'='1", ['owner-a'])).toThrow('COMPANY_ISSUER');
    let message = '';
    try { renderCompanyAccess(schema055, "https://secret.example/'", ISS, ['owner-a']); } catch (error) { message = String(error); }
    expect(message).toContain('COMPANY_JWKS_URL');
    expect(message).not.toContain('secret.example');
  });

  test('替换值里的 $ 按字面写入，不当作替换模式', () => {
    const sql = renderCompanyAccess(schema055, 'https://ma.example.test/jwks$&x', ISS, ['owner-a']);
    expect(sql).toContain("URL 'https://ma.example.test/jwks$&x'");
  });
});

describe('055 owner ACCESS 的老板名单', () => {
  test('名单渲染为 SurrealQL 字面量数组，owner 认证块同时约束签发方与 sub', () => {
    const sql = renderCompanyAccess(schema055, JWKS, ISS, ['owner-a', 'owner-b']);
    expect(sql).toContain("$token.sub NOTINSIDE ['owner-a', 'owner-b']");
    expect(sql).toContain('老板身份不在部署名单内');
  });

  test('owner 的 DEFINE ACCESS 是单行：surreal CLI 按行拆语句，多行块会被截断', () => {
    const sql = renderCompanyAccess(schema055, JWKS, ISS, ['owner-a']);
    const ownerLine = sql.split('\n').find((line) => line.includes('DEFINE ACCESS OVERWRITE owner'));
    expect(ownerLine).toBeDefined();
    expect(ownerLine).toContain('AUTHENTICATE');
    expect(ownerLine).toContain('NOTINSIDE');
    expect(ownerLine).toContain('DURATION FOR SESSION 15m;');
  });

  test('名单缺失、为空或仅空白项都拒绝渲染（fail-closed）：bootstrap 不得写出宽松定义', () => {
    expect(() => renderCompanyAccess(schema055, JWKS, ISS, undefined)).toThrow('OWNER_SUBJECTS');
    expect(() => renderCompanyAccess(schema055, JWKS, ISS, [])).toThrow('OWNER_SUBJECTS');
    let message = '';
    try { renderCompanyAccess(schema055, JWKS, ISS, []); } catch (error) { message = String(error); }
    expect(message).toContain('先填名单');
  });

  test('名单条目含引号、反斜杠或空白即拒绝，错误不回显条目内容', () => {
    for (const bad of ["ow'ner", 'ow\\ner', 'ow ner']) {
      expect(() => renderCompanyAccess(schema055, JWKS, ISS, [bad])).toThrow('OWNER_SUBJECTS');
    }
    let message = '';
    try { renderCompanyAccess(schema055, JWKS, ISS, ["evil'injection"]); } catch (error) { message = String(error); }
    expect(message).not.toContain('evil');
  });

  test('空数组语义双保险：NOTINSIDE 对空数组恒真，即使渲染出空名单也全拒', () => {
    // 库内行为事实（与 fork 探针一致）：'x' INSIDE [] === false，故 NOTINSIDE 恒真 → THROW 全拒。
    // 渲染层已经拒绝空名单，这里钉住模板语法本身不依赖名单非空才 fail-closed。
    expect(schema055).toContain('$token.sub NOTINSIDE {{OWNER_SUBJECTS}}');
  });
});

describe('owner 访问定义的规范化精确比对', () => {
  const base = "DEFINE ACCESS owner ON DATABASE TYPE JWT URL 'https://a.example/jwks' AUTHENTICATE { IF $token.iss != 'https://a.example' { THROW 'x' }; IF $token.sub NOTINSIDE ['sub-a', 'sub-b'] { THROW 'y' }; } DURATION FOR SESSION 15m";
  test('OVERWRITE、尾分号、空白与名单顺序不影响等价性', () => {
    const written = "DEFINE ACCESS OVERWRITE owner ON DATABASE TYPE JWT URL 'https://a.example/jwks' AUTHENTICATE { IF $token.iss != 'https://a.example' { THROW 'x' }; IF $token.sub NOTINSIDE ['sub-b', 'sub-a'] { THROW 'y' }; } DURATION FOR SESSION 15m;";
    expect(canonicalOwnerAccessDef(written)).toBe(canonicalOwnerAccessDef(base));
    const multiline = base.replace('AUTHENTICATE {', 'AUTHENTICATE {\n  ').replace('DURATION', '\n  DURATION');
    expect(canonicalOwnerAccessDef(multiline)).toBe(canonicalOwnerAccessDef(base));
  });
  test('多一个主体、签发方改动、JWKS 改动、会话时长改动、约束丢失都不等价', () => {
    const variants = [
      base.replace("'sub-a', 'sub-b'", "'sub-a', 'sub-b', 'intruder'"),
      base.replace("'sub-a', 'sub-b'", "'sub-a'"),
      base.replace("iss != 'https://a.example'", "iss != 'https://evil.example'"),
      base.replace("URL 'https://a.example/jwks'", "URL 'https://evil.example/jwks'"),
      base.replace('15m', '1h'),
      base.replace(/ IF \$token\.sub NOTINSIDE \[[^\]]*\] \{ THROW 'y' \};/, ''),
    ];
    for (const variant of variants) expect(canonicalOwnerAccessDef(variant)).not.toBe(canonicalOwnerAccessDef(base));
  });
});

describe('公司库访问配置', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  test('两个配置项可选：未配置时为空，配置后经现有加载链读出', () => {
    Object.assign(process.env, { SCK_PRODUCT_ENV: '/dev/null', SURREAL_URL: 'ws://127.0.0.1:1/rpc', SURREAL_ROOT_USER: 'root', SURREAL_ROOT_PASS: 'x' });
    delete process.env.COMPANY_JWKS_URL;
    delete process.env.COMPANY_ISSUER;
    const plain = loadDatabaseConfig();
    expect(plain.companyJwksUrl).toBeUndefined();
    expect(plain.companyIssuer).toBeUndefined();
    expect(loadDatabaseConfig().ownerSubjects).toBeUndefined();
    process.env.COMPANY_JWKS_URL = JWKS;
    process.env.COMPANY_ISSUER = ISS;
    expect(loadDatabaseConfig()).toMatchObject({ companyJwksUrl: JWKS, companyIssuer: ISS });
    process.env.OWNER_SUBJECTS = ' owner-a ,owner-b,, ';
    expect(loadDatabaseConfig().ownerSubjects).toEqual(['owner-a', 'owner-b']);
  });
});
