import fsp from 'fs/promises';
import path from 'path';
import { config } from './config';
import { DocumentModel, ShareLinkModel, VersionModel } from './models';
import { purgeDocument } from './services/documents';
import { storage } from './storage';
import { audit } from './audit';

/** Hard-delete documents that have been in the trash longer than the retention period. */
export async function purgeExpiredTrash(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - config.trashRetentionDays * 86400_000);
  const expired = await DocumentModel.find({ deletedAt: { $ne: null, $lte: cutoff } }, { _id: 1, filename: 1 }).lean();
  for (const d of expired) {
    await purgeDocument(d._id);
    await audit(null, 'document.auto_purge', d._id, { filename: d.filename });
  }
  return expired.length;
}

/**
 * Reconcile storage with the database after crashes:
 *  - version rows / links whose document no longer exists (interrupted permanent delete)
 *  - blobs no version row references (interrupted upload or delete)
 *  - abandoned multer temp files
 * A grace period protects blobs belonging to uploads that are still in flight.
 */
export async function sweepOrphans(graceMs = 60 * 60_000, now = Date.now()) {
  const cutoff = new Date(now - graceMs);
  const docIds = await VersionModel.distinct('documentId');
  const existing = new Set((await DocumentModel.find({ _id: { $in: docIds } }, { _id: 1 }).lean()).map((d) => d._id.toString()));
  const missing = docIds.filter((id) => !existing.has(id.toString()));
  if (missing.length) {
    await VersionModel.deleteMany({ documentId: { $in: missing }, createdAt: { $lte: cutoff } });
  }
  const linkDocIds = await ShareLinkModel.distinct('documentId');
  const linkDocsExisting = new Set(
    (await DocumentModel.find({ _id: { $in: linkDocIds } }, { _id: 1 }).lean()).map((d) => d._id.toString()),
  );
  await ShareLinkModel.deleteMany({ documentId: { $in: linkDocIds.filter((id) => !linkDocsExisting.has(id.toString())) } });

  const referenced = new Set((await VersionModel.find({}, { storageKey: 1 }).lean()).map((v) => v.storageKey));
  let removed = 0;
  for (const { key, modifiedAt } of await storage().listKeys()) {
    if (!referenced.has(key) && modifiedAt <= cutoff) {
      await storage().remove(key);
      removed++;
    }
  }
  const tmp = storage().tmpDir();
  for (const name of await fsp.readdir(tmp).catch(() => [] as string[])) {
    const p = path.join(tmp, name);
    const st = await fsp.stat(p).catch(() => null);
    if (st && st.mtime <= cutoff) await fsp.rm(p, { force: true });
  }
  return { removedBlobs: removed };
}

export function startJobs() {
  const run = async () => {
    try {
      const purged = await purgeExpiredTrash();
      const swept = await sweepOrphans();
      if (purged || swept.removedBlobs) console.log(`[jobs] purged ${purged} trashed docs, removed ${swept.removedBlobs} orphan blobs`);
    } catch (err) {
      console.error('[jobs] failed', err);
    }
  };
  void run();
  const t = setInterval(run, config.purgeIntervalMinutes * 60_000);
  t.unref();
  return t;
}
