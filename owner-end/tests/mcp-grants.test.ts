/**
 * v0.13.149 MCP 授权接入单测：路径解析、签发输入校验、哈希/前缀、脱敏与安全头。
 * 真实公司 DB fork + HTTP/MCP 见 mcp-grants.fork.test.ts。
 */
import { describe, expect, test } from 'bun:test';
import {
  MCP_GRANT_CODE_BYTES, MCP_GRANT_CODE_PATTERN, MCP_GRANT_DEFAULT_TTL_SECONDS, MCP_GRANT_MAX_TTL_SECONDS,
  MCP_GRANT_PATH_PREFIX, generateMcpGrantCode, mcpGrantAuditSafe, mcpGrantCodePrefix, parseMcpGrantIssueInput,
  parseMcpGrantPath, sha256Hex,
} from '../../src/mcp-grants.ts';
import { redactText } from '../../src/ops/redact.ts';
import { CompanyError } from '../../src/core-errors.ts';
import { HARD_OWNER_ONLY, OWNER_API_COMMANDS, matchesCommand } from '../../src/command-guard.ts';
import { retiredGrantResponse } from '../src/mcp.ts';
import { auditSummary } from '../src/audit.ts';

describe('mcp.grant 路径与随机码', () => {
  test('授权码 ≥256 位且匹配固定格式', () => {
    const code = generateMcpGrantCode();
    expect(code.length).toBe(43);
    expect(MCP_GRANT_CODE_PATTERN.test(code)).toBe(true);
    expect(MCP_GRANT_CODE_BYTES * 8).toBe(256);
    expect(mcpGrantCodePrefix(code)).toBe(code.slice(0, 4));
  });

  test('严格解析 /api/mcp/g/<code>：拒绝畸形/穿越/附加段/双编码残留', () => {
    const code = generateMcpGrantCode();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}${code}`)).toEqual({ code });
    expect(parseMcpGrantPath('/api/mcp/g/')).toBeUndefined();
    expect(parseMcpGrantPath('/api/mcp/g')).toBeUndefined();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}${code}/extra`)).toBeUndefined();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}../${code}`)).toBeUndefined();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}%2e%2e/${code}`)).toBeUndefined();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}short`)).toBeUndefined();
    expect(parseMcpGrantPath(`${MCP_GRANT_PATH_PREFIX}${code}?x=1`)).toBeUndefined();
    expect(parseMcpGrantPath('/api/mcp/self-upgrade')).toBeUndefined();
  });

  test('sha256Hex 稳定且为 64 位小写 hex', async () => {
    const a = await sha256Hex('fixture-code');
    const b = await sha256Hex('fixture-code');
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).not.toBe(await sha256Hex('other'));
  });
});

describe('mcp.grant.issue 输入校验', () => {
  const base = {
    label: '只读拨测',
    scope: 'product.ops',
    projects: ['ops'],
    origin: 'https://company.maplayer.top',
  };

  test('接受合法输入；岗位缺省为空数组；默认 TTL', () => {
    const parsed = parseMcpGrantIssueInput(base);
    expect(parsed.roles).toEqual([]);
    expect(parsed.ttlSeconds).toBe(MCP_GRANT_DEFAULT_TTL_SECONDS);
    expect(parsed.scope).toBe('product.ops');
    expect(parsed.origin).toBe('https://company.maplayer.top');
  });

  test('拒绝多场景、通配、非法 TTL、非子集 codeProjects、未知岗位', () => {
    expect(() => parseMcpGrantIssueInput({ ...base, scope: 'company.work' })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, projects: [] })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, projects: ['*'] })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, roles: ['owner'] })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, roles: ['engineering'], codeProjects: ['other'] })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({
      ...base, roles: ['engineering'], codeProjects: ['ops'],
    })).toThrow(CompanyError); // 缺 qa
    expect(() => parseMcpGrantIssueInput({ ...base, ttlSeconds: 0 })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, ttlSeconds: MCP_GRANT_MAX_TTL_SECONDS + 1 })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, origin: 'https://evil.example/path' })).toThrow(CompanyError);
    expect(() => parseMcpGrantIssueInput({ ...base, origin: 'http://example.com' })).toThrow(CompanyError);
  });

  test('本机 http origin 与显式 eng+qa codeProjects 放行', () => {
    const parsed = parseMcpGrantIssueInput({
      ...base,
      origin: 'http://127.0.0.1:8787',
      roles: ['engineering', 'qa'],
      codeProjects: ['ops'],
      ttlSeconds: 3600,
    });
    expect(parsed.origin).toBe('http://127.0.0.1:8787');
    expect(parsed.codeProjects).toEqual(['ops']);
    expect(parsed.ttlSeconds).toBe(3600);
  });
});

describe('mcp.grant 安全面', () => {
  test('仅老板命令：HARD_OWNER_ONLY 的 mcp.* 覆盖 grant.*，且已退出 OWNER_API_COMMANDS 目录', () => {
    for (const command of ['mcp.grant.issue', 'mcp.grant.list', 'mcp.grant.revoke']) {
      expect(HARD_OWNER_ONLY.some((pattern) => matchesCommand(pattern, command))).toBe(true);
      expect(OWNER_API_COMMANDS).not.toContain(command);
    }
  });

  test('审计摘要不含 origin/url/code；auditSafe 剥离秘密字段', () => {
    const summary = auditSummary('mcp.grant.issue', {
      label: '拨测', scope: 'product.ops', projects: ['ops'], origin: 'https://company.maplayer.top',
      url: 'https://company.maplayer.top/api/mcp/g/SHOULD_NOT_APPEAR',
      code: 'SHOULD_NOT_APPEAR_CODE',
    });
    expect(summary).toContain('mcp.grant.issue');
    expect(summary).toContain('拨测');
    expect(summary).not.toContain('SHOULD_NOT_APPEAR');
    expect(summary).not.toContain('/api/mcp/g/');
    expect(summary).not.toContain('company.maplayer.top');

    const safe = mcpGrantAuditSafe({
      id: 'g_0123456789abcdef', label: '拨测', url: 'https://x/api/mcp/g/secret', code: 'secret', codeHash: 'abc',
    }) as Record<string, unknown>;
    expect(safe.url).toBeUndefined();
    expect(safe.code).toBeUndefined();
    expect(safe.codeHash).toBeUndefined();
    expect(safe.id).toBe('g_0123456789abcdef');
  });

  test('redactText 脱敏授权路径；retiredGrantResponse 不挑战 OAuth、禁止缓存', () => {
    const code = generateMcpGrantCode();
    const scrubbed = redactText(`hit https://company.maplayer.top/api/mcp/g/${code} ok`);
    expect(scrubbed).toContain('/api/mcp/g/[redacted]');
    expect(scrubbed).not.toContain(code);

    const response = retiredGrantResponse();
    expect(response.status).toBe(410);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('www-authenticate')).toBeNull();
  });
});
