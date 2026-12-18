import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { resolveInsideChecked } from './attachments.ts';
import { SELF_TEST_REPORT_FILE } from './self-test.ts';
import { selfTestReportSchema } from './self-test-files.ts';
import { MAX_RECEIPT_FILES, RECEIPT_SEGMENT, type SubmissionReportReader,
  type SubmissionReportScope, type VerifiedSubmissionReport } from './submission-report-registration.ts';

const MAX_REPORT = 64 * 1024;
const MAX_ATTACHMENTS_TOTAL = 8 * 1024 * 1024;
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function boundedBytes(dir: string, name: string, max: number): Promise<Buffer | undefined> {
  // Only canonical report-relative files may be copied to the private snapshot.
  if (name.includes('\\') || name.split('/').some(p => !p || p === '.' || p === '..')) return undefined;
  const path = await resolveInsideChecked(dir, name);
  if (!path || path !== resolve(dir, name) || max < 1) return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size < 1 || before.size > max) return undefined;
    const bytes = Buffer.alloc(before.size);
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (bytesRead === 0) return undefined;
      pos += bytesRead;
    }
    const after = await file.stat();
    return after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs
      ? bytes : undefined;
  } finally { await file.close(); }
}

/** Used only inside the trusted report writer to copy exactly the bytes which it verified. */
export async function readVerifiedReportSnapshot(dir: string, scope: SubmissionReportScope):
  Promise<(VerifiedSubmissionReport & { files: Array<{ relative: string; data: Buffer }> }) | undefined> {
  try {
    const bytes = await boundedBytes(dir, SELF_TEST_REPORT_FILE, MAX_REPORT);
    if (!bytes) return undefined;
    const parsed = selfTestReportSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!parsed.success || parsed.data.taskId !== scope.taskId || parsed.data.targetSha !== scope.codeSha) return undefined;
    const items = parsed.data.evidence;
    if (items.length === 0 || items.length > MAX_RECEIPT_FILES) return undefined;
    const names = new Set(items.map(e => e.path));
    const refs = [...parsed.data.steps, ...parsed.data.unfinished].flatMap(step => step.evidence);
    if (!refs.length || names.has(SELF_TEST_REPORT_FILE) || names.size !== items.length || refs.some(p => !names.has(p))) return undefined;
    const files = [{ relative: SELF_TEST_REPORT_FILE, data: bytes }];
    let budget = MAX_ATTACHMENTS_TOTAL;
    for (const item of items) {
      const file = await boundedBytes(dir, item.path, budget);
      if (!file || digest(file) !== item.sha256) return undefined;
      files.push({ relative: item.path, data: file });
      budget -= file.length;
    }
    return { reportSha256: digest(bytes), verifiedFiles: items.length, files };
  } catch { return undefined; }
}

/** Existing reader; only private receipt metadata leaves this function. */
export function privateSubmissionReportReader(root: string): SubmissionReportReader {
  if (!isAbsolute(root)) throw new Error('Private report root must be absolute');
  return async scope => {
    const { projectId, taskId, deliveryId, fence, codeSha } = scope;
    if (![projectId, taskId, deliveryId].every(s => RECEIPT_SEGMENT.test(s)) ||
      !Number.isSafeInteger(fence) || fence < 1 || !/^[a-f0-9]{40}$/.test(codeSha)) return undefined;
    try {
      const base = await realpath(root);
      const dir = join(base, projectId, taskId, deliveryId, String(fence));
      if (await realpath(dir) !== dir) return undefined;
      const verified = await readVerifiedReportSnapshot(dir, scope);
      return verified && { reportSha256: verified.reportSha256, verifiedFiles: verified.verifiedFiles };
    } catch { return undefined; }
  };
}
