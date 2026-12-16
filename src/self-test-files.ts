// The file side of the coordinator's self-test adjudication (#2356): reads one task's report and the evidence it indexes
// from that task's evidence directory, and nothing else. The runner (company.ts) gives this reader to core.ts by injection,
// so the Worker entries that reach core.ts keep to the pure adjudication in self-test.ts.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { z } from 'zod';
import { resolveInsideChecked } from './attachments.ts';
import {
  SELF_TEST_REPORT_FILE, SELF_TEST_REPORT_MAX_BYTES, SELF_TEST_REPORT_SCHEMA,
  type EvidenceFact, type ReportFacts, type SelfTestReport,
} from './self-test.ts';

const relPath = z.string().min(1).max(512);
const isoTime = z.string().max(40).refine(value => Number.isFinite(Date.parse(value)));
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** The schema the report must match; a report that does not is `invalid`, and the detail names the failing field. */
export const selfTestReportSchema: z.ZodType<SelfTestReport> = z.object({
  schema: z.literal(SELF_TEST_REPORT_SCHEMA),
  taskId: z.string().min(1).max(128),
  targetSha: z.string().regex(/^[0-9a-f]{40}$/),
  targetVersion: z.string().min(1).max(40),
  environment: z.object({
    name: z.string().max(120),
    client: z.enum(['browser', 'desktop', 'cli']),
    entry: z.string().max(500),
  }),
  startedAt: isoTime,
  finishedAt: isoTime,
  steps: z.array(z.object({
    id: z.string().min(1).max(40),
    acId: z.string().min(1).max(80),
    operation: z.string().max(500),
    expected: z.string().max(500),
    actual: z.string().max(1000),
    result: z.enum(['pass', 'fail', 'not_run']),
    evidence: z.array(relPath).max(20),
  })).max(50),
  unfinished: z.array(z.object({
    stepId: z.string().min(1).max(40),
    acId: z.string().min(1).max(80),
    reason: z.string().max(1000),
    evidence: z.array(relPath).max(20),
  })).max(20),
  evidence: z.array(z.object({ path: relPath, sha256: sha256Hex, capturedAt: isoTime })).max(50),
  summary: z.object({
    total: z.number().int().min(0),
    passed: z.number().int().min(0),
    failed: z.number().int().min(0),
    notRun: z.number().int().min(0),
  }),
  rollback: z.string().max(2000),
});

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** True when a path, once resolved, leaves the task directory (a traversal, absolute path, or a symlink out of the tree). */
async function leavesDir(dir: string, path: string): Promise<boolean> {
  if (path.startsWith('/') || path.split('/').includes('..')) return true;
  const [root, real] = await Promise.all([
    realpath(dir).catch(() => undefined),
    realpath(join(dir, path)).catch(() => undefined),
  ]);
  return root !== undefined && real !== undefined && real !== root && !real.startsWith(root + sep);
}

async function evidenceFact(dir: string, path: string, declaredSha256: string): Promise<EvidenceFact> {
  const file = await resolveInsideChecked(dir, path);
  if (file) {
    const actualSha256 = await sha256File(file);
    return { path, declaredSha256, state: actualSha256 === declaredSha256 ? 'verified' : 'hash_mismatch', actualSha256 };
  }
  return { path, declaredSha256, state: await leavesDir(dir, path) ? 'out_of_scope' : 'missing', actualSha256: null };
}

/**
 * Reads the report and its evidence index from one task's evidence directory, and nothing else. A report that is not a
 * regular file inside the directory, is too large, is not JSON or does not match the schema is `invalid`; an absent one is
 * `missing`. Each indexed file is hashed against its declared digest.
 */
export async function readSelfTestFacts(dir: string): Promise<ReportFacts> {
  const file = await resolveInsideChecked(dir, SELF_TEST_REPORT_FILE);
  if (!file) {
    const present = await lstat(join(dir, SELF_TEST_REPORT_FILE)).then(() => true, () => false);
    return present
      ? { status: 'invalid', detail: '报告不是证据目录内的普通文件', rawSha256: null }
      : { status: 'missing' };
  }
  if ((await stat(file)).size > SELF_TEST_REPORT_MAX_BYTES) {
    return { status: 'invalid', detail: `报告超过 ${SELF_TEST_REPORT_MAX_BYTES} 字节`, rawSha256: null };
  }
  const bytes = await readFile(file);
  const rawSha256 = createHash('sha256').update(bytes).digest('hex');
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'invalid', detail: '不是合法 JSON', rawSha256 };
  }
  const parsed = selfTestReportSchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 5)
      .map(issue => `${issue.path.map(String).join('.') || '(根)'} ${issue.message}`).join('；');
    return { status: 'invalid', detail, rawSha256 };
  }
  const evidence = new Map<string, EvidenceFact>();
  for (const entry of parsed.data.evidence) {
    if (!evidence.has(entry.path)) evidence.set(entry.path, await evidenceFact(dir, entry.path, entry.sha256));
  }
  return { status: 'parsed', rawSha256, report: parsed.data, evidence };
}

/** The task's evidence directory under the runner's evidence root (the root a claim's evidenceDir names); an unsafe id has none. */
export function selfTestDirFor(evidenceRoot: string, taskId: string): string | undefined {
  return /^[A-Za-z0-9_-]{1,128}$/.test(taskId) ? join(evidenceRoot, taskId) : undefined;
}

/** The reader the runner gives the coordinator seat: one task's report and index, or `missing` when the id names no directory. */
export function selfTestReaderFor(evidenceRoot: string): (taskId: string) => Promise<ReportFacts> {
  return async taskId => {
    const dir = selfTestDirFor(evidenceRoot, taskId);
    if (!dir) return { status: 'missing' };
    return readSelfTestFacts(dir);
  };
}
