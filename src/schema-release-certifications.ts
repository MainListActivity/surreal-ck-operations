// Append-only release metadata. The migration executor independently recomputes and checks its ordered plan.
// Register a patch by adding its exact version. Never accept a version range or regenerate old digests.
interface SchemaReleaseCertification {
  readonly schema: 77 | 78;
  readonly planSha256: string;
}

// Independently derived from the EXISTING, ordered nonfresh plan at 2450311a:
// 73 checked-in .surql files (including the unrendered 055 template), 51 inline statements.
// A release or plan change requires a newly reviewed upgrade policy, not an automatic re-pin.
// 0.13.97 裁决：新增 077-feedback-triage-alert.surql（仅放宽 ops_alert.source 枚举）与其 schema_version 77
// inline 登记，计划 126 个有序条目；哈希按与 0.13.96 相同的算法对完整有序计划独立复算后登记。
export const CERTIFIED_01397_PLAN_SHA256 = '9e03db0993af5537e128ee00ab89830eb09621f8c8d692c0f63ef718de8e97e9';
// 0.13.103 安全裁决（P0）：055 owner ACCESS 收紧为「签发方 + sub ∈ 老板名单」单行定义，
// 新增 {{OWNER_SUBJECTS}} 动态占位（与 IdP 两项同例：替换值不入哈希）。模板本身变化，
// 摘要按新版本单独登记、不动旧发布共用的 0.13.97 摘要；哈希按同一算法对完整有序计划独立复算。
export const CERTIFIED_013103_PLAN_SHA256 = '92d78b8a45f39542573cad6cc68711145a00e8281f10dc27617ee6b106bea361';
const SCHEMA_077_LEGACY: SchemaReleaseCertification = { schema: 77, planSha256: CERTIFIED_01397_PLAN_SHA256 };
const SCHEMA_077_OWNER_ACCESS: SchemaReleaseCertification = { schema: 77, planSha256: CERTIFIED_013103_PLAN_SHA256 };
const SCHEMA_078: SchemaReleaseCertification = { schema: 78, planSha256: '66e7cee9d8f4503954e2e4257446bfbe6f5d4be05d27c11363e33f3e2c86fda7' };

const CERTIFICATIONS: Readonly<Record<string, SchemaReleaseCertification>> = {
  '0.13.97': SCHEMA_077_LEGACY,
  '0.13.98': SCHEMA_077_LEGACY,
  '0.13.99': SCHEMA_077_LEGACY,
  '0.13.100': SCHEMA_077_LEGACY,
  '0.13.101': SCHEMA_077_LEGACY,
  '0.13.102': SCHEMA_077_LEGACY,
  '0.13.103': SCHEMA_077_OWNER_ACCESS,
  '0.13.104': SCHEMA_078,
  '0.13.105': SCHEMA_078,
  '0.13.106': SCHEMA_078,
  '0.13.107': SCHEMA_078,
  '0.13.108': SCHEMA_078,
  '0.13.109': SCHEMA_078,
  '0.13.110': SCHEMA_078,
  '0.13.111': SCHEMA_078,
  '0.13.112': SCHEMA_078,
  '0.13.113': SCHEMA_078,
  '0.13.114': SCHEMA_078,
  '0.13.115': SCHEMA_078,
  '0.13.116': SCHEMA_078,
  '0.13.117': SCHEMA_078,
  '0.13.118': SCHEMA_078,
  '0.13.119': SCHEMA_078,
  '0.13.120': SCHEMA_078,
  '0.13.121': SCHEMA_078,
  '0.13.122': SCHEMA_078,
  '0.13.123': SCHEMA_078,
  '0.13.124': SCHEMA_078,
  '0.13.125': SCHEMA_078,
  '0.13.126': SCHEMA_078,
  '0.13.127': SCHEMA_078,
  '0.13.128': SCHEMA_078,
  '0.13.129': SCHEMA_078,
  '0.13.130': SCHEMA_078,
  '0.13.131': SCHEMA_078,
  '0.13.132': SCHEMA_078,
  '0.13.133': SCHEMA_078,
  '0.13.134': SCHEMA_078,
  '0.13.135': SCHEMA_078,
  '0.13.136': SCHEMA_078,
  '0.13.137': SCHEMA_078,
  '0.13.138': SCHEMA_078,
  '0.13.139': SCHEMA_078,
  '0.13.140': SCHEMA_078,
  '0.13.141': SCHEMA_078,
  '0.13.142': SCHEMA_078,
  '0.13.143': SCHEMA_078,
  '0.13.144': SCHEMA_078,
  '0.13.145': SCHEMA_078,
  '0.13.146': SCHEMA_078,
  '0.13.147': SCHEMA_078,
  '0.13.148': SCHEMA_078,
  '0.13.149': SCHEMA_078,
  '0.13.150': SCHEMA_078,
  // 完工分析仅修正读写，不改 078 迁移计划。
  '0.13.151': SCHEMA_078,
  // MCP verify_auth_ticket / cloud_diagnose 与 mcp.verify_auth.* 不改 078 迁移计划。
  '0.13.152': SCHEMA_078,
  // MCP 两工具接通生产执行器；不改 078 迁移计划。
  '0.13.153': SCHEMA_078,
  // MCP 健康诊断端到端认领 + 验证票据密封；不改 078 迁移计划。
  '0.13.154': SCHEMA_078,
  '0.13.155': SCHEMA_078,
  '0.13.156': SCHEMA_078,
  // 设备真机验证、不可变报告引用、repo_access 精确 repository_ids 与脱敏可观测；不改 078 迁移计划。
  '0.13.157': SCHEMA_078,
  '0.13.158': SCHEMA_078,
  '0.13.159': SCHEMA_078,
  '0.13.160': SCHEMA_078,
  '0.13.161': SCHEMA_078,
  '0.13.162': SCHEMA_078,
  '0.13.163': SCHEMA_078,
  '0.13.164': SCHEMA_078,
  '0.13.165': SCHEMA_078,
  '0.13.166': SCHEMA_078,
  '0.13.167': SCHEMA_078,
  '0.13.168': SCHEMA_078,
  '0.13.169': SCHEMA_078,
  '0.13.170': SCHEMA_078,
  '0.13.171': SCHEMA_078,
  '0.13.172': SCHEMA_078,
  '0.13.173': SCHEMA_078,
  '0.13.174': SCHEMA_078,
  '0.13.175': SCHEMA_078,
  '0.13.176': SCHEMA_078,
  '0.13.177': SCHEMA_078,
  '0.13.178': SCHEMA_078,
  '0.13.179': SCHEMA_078,
  '0.13.180': SCHEMA_078,
  '0.13.181': SCHEMA_078,
  '0.13.182': SCHEMA_078,
  '0.13.183': SCHEMA_078,
  '0.13.184': SCHEMA_078,
  '0.13.185': SCHEMA_078,
  '0.13.186': SCHEMA_078,
  '0.13.187': SCHEMA_078,
  '0.13.188': SCHEMA_078,
  '0.13.189': SCHEMA_078,
  '0.13.190': SCHEMA_078,
  '0.13.191': SCHEMA_078,
  '0.13.192': SCHEMA_078,
  '0.13.193': SCHEMA_078,
  '0.13.194': SCHEMA_078,
  '0.13.195': SCHEMA_078,
};

export function schemaReleaseCertification(release: string): SchemaReleaseCertification | undefined {
  return Object.hasOwn(CERTIFICATIONS, release) ? CERTIFICATIONS[release] : undefined;
}
