import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { SELF_TEST_REPORT_FILE } from '../self-test.ts';
import { privateSubmissionReportReader, readVerifiedReportSnapshot } from '../submission-report-registration-files.ts';
import { RECEIPT_SEGMENT, type SubmissionReportReader, type SubmissionReportScope } from '../submission-report-registration.ts';

export interface ManagedReportSlot {
  base: 'SCK_COMM_DIR';
  relativeFile: string;
  state: 'awaiting-report';
}
type LeaseSlot = Omit<SubmissionReportScope, 'codeSha'>;
type Issue = { holder: string; slot: string };
type Notice = 'slot_cleanup_failed' | 'snapshot_publish_failed' | 'snapshot_cleanup_failed';
const intake = '.self-test-drafts';
const markerName = (scope: LeaseSlot): string | undefined => {
  const { projectId, taskId, deliveryId, fence } = scope;
  if (![projectId, taskId, deliveryId].every(v => typeof v === "string" && RECEIPT_SEGMENT.test(v)) || !Number.isSafeInteger(fence) || fence < 1) return undefined;
  return createHash('sha256').update(JSON.stringify([projectId, taskId, deliveryId, fence])).digest('hex') + '.json';
};
const missing = (e: unknown) => (e as {code?: string})?.code === 'ENOENT';
const exists = (path: string) => lstat(path).then(() => true, e => missing(e) ? false : Promise.reject(e));

/** Sidecar creates a slot for the confirmed lease. Core's official submit consumes it only after the verified head check. */
export class ManagedSubmissionReportSnapshots {
  constructor(private readonly options: { commRoot: string; privateRoot: string; notice?: (kind: Notice) => void;
    /** Optional local storage fault injection for isolated tests only. */
    publish?: (from: string, to: string) => Promise<void>; discardUnpublished?: (path: string) => Promise<void> }) {
    if (!isAbsolute(options.commRoot) || !isAbsolute(options.privateRoot)) throw new Error('Managed report roots must be absolute');
  }
  private async roots(): Promise<{ comm: string; state: string }> {
    const comm = await realpath(this.options.commRoot);
    await mkdir(this.options.privateRoot, { recursive: true, mode: 0o700 });
    const state = await realpath(this.options.privateRoot);
    if (state === comm || state.startsWith(comm + sep) || comm.startsWith(state + sep)) throw new Error('Report roots must be separate');
    return { comm, state };
  }
  private async issuance(path: string): Promise<Issue | undefined> {
    if (!await exists(path)) return undefined;
    const st = await lstat(path);
    if (!st.isFile() || st.size > 512 || await realpath(path) !== path) return undefined;
    const value = JSON.parse(await readFile(path, 'utf8')) as Issue;
    return typeof value?.holder === 'string' && RECEIPT_SEGMENT.test(value.holder) && /^[a-f0-9-]{36}$/.test(value.slot) ? value : undefined;
  }
  private async intakeDir(comm: string, info: Issue): Promise<string | undefined> {
    const dir = join(comm, info.holder, intake, info.slot);
    return await realpath(dir).catch(() => undefined) === dir ? dir : undefined;
  }
  async issue(scope: LeaseSlot, holder: string): Promise<ManagedReportSlot | undefined> {
    const key = markerName(scope);
    if (!key || !RECEIPT_SEGMENT.test(holder)) return undefined;
    const { comm, state } = await this.roots();
    const markerDir = join(state, 'issued');
    await mkdir(markerDir, { recursive: true, mode: 0o700 });
    const marker = join(markerDir, key);
    if (!await exists(marker)) {
      const folder = join(comm, holder, intake);
      if (await realpath(join(comm, holder)) !== join(comm, holder)) return undefined;
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (await realpath(folder) !== folder) return undefined;
      const nonce = randomUUID();
      await mkdir(join(folder, nonce), { mode: 0o700 }); // Never reuse a nonempty draft directory.
      const pending = join(markerDir, '.' + nonce);
      try {
        await writeFile(pending, JSON.stringify({ holder, slot: nonce }), { flag: 'wx', mode: 0o400 });
        await link(pending, marker); // Create once, do not replace the issuer's binding, even on recovery.
      } catch (err) {
        if ((err as { code?: string }).code !== 'EEXIST') throw err;
      } finally {
        await unlink(pending).catch(err => { if (!missing(err)) this.options.notice?.('slot_cleanup_failed'); });
      }
    }
    const info = await this.issuance(marker);
    if (!info || info.holder !== holder || !await this.intakeDir(comm, info)) return undefined;
    return { base: 'SCK_COMM_DIR', relativeFile: [intake, info.slot, SELF_TEST_REPORT_FILE].join('/'), state: 'awaiting-report' };
  }

  /** Reads the slot issued by this service, never a caller path or an older task-level file. */
  readonly readForSubmit: SubmissionReportReader = async (scope, holder) => {
    const key = markerName(scope);
    if (!key) return undefined;
    try {
      const { comm, state } = await this.roots();
      const info = await this.issuance(join(state, 'issued', key));
      if (!info || info.holder !== holder) return undefined;
      const frozenRoot = join(state, 'frozen');
      const target = join(frozenRoot, scope.projectId, scope.taskId, scope.deliveryId, String(scope.fence));
      const read = privateSubmissionReportReader(frozenRoot);
      if (await exists(target)) return read(scope); // A previously frozen snapshot wins, even after draft cleanup.
      const source = await this.intakeDir(comm, info);
      if (!source) return undefined;
      const snapshot = await readVerifiedReportSnapshot(source, scope);
      if (!snapshot) return undefined;
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      if (await realpath(dirname(target)) !== dirname(target)) return undefined;
      const pending = await mkdtemp(join(dirname(target), '.unpublished-'));
      try {
        for (const { relative, data } of snapshot.files) {
          const file = join(pending, relative);
          await mkdir(dirname(file), { recursive: true, mode: 0o700 });
          const fh = await open(file, 'wx', 0o400);
          try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
        }
        // A successful publication is a nonempty directory; a concurrent rename cannot replace it.
        await (this.options.publish ?? rename)(pending, target);
      } catch {
        this.options.notice?.('snapshot_publish_failed');
        // A partially written or undeleted temporary directory is not a snapshot.
        await (this.options.discardUnpublished ?? (p => rm(p, { recursive: true, force: true })))(pending)
          .catch(() => this.options.notice?.('snapshot_cleanup_failed'));
      }
      // Verify the actual committed object; do not return the local validation or the cleanup result as a receipt.
      return read(scope);
    } catch { return undefined; }
  };
}
