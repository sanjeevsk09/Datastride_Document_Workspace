import fsp from 'fs/promises';
import { Types } from 'mongoose';
import type { Actor } from '../auth';
import { DocumentDoc, DocumentModel, ShareLinkModel, VersionModel } from '../models';
import { storage } from '../storage';
import { detectFileType, MIME, safeFilename } from '../fileTypes';
import { badRequest, conflict } from '../errors';

export interface UploadedFile {
  path: string;
  originalname: string;
  size: number;
}

/** Remove a multer temp file if it is still there (no-op after a successful commit/rename). */
export async function discardTemp(file?: UploadedFile) {
  if (file) await fsp.rm(file.path, { force: true }).catch(() => undefined);
}

/**
 * Create a document with its first version.
 * Order: validate → commit blob → insert document → insert version. Any failure after the blob is
 * committed deletes the blob (and the document row), so nothing is left half-created. A crash in
 * between is cleaned up by the orphan sweeper (see jobs.ts).
 */
export async function createDocument(actor: Actor, file: UploadedFile) {
  const originalName = safeFilename(file.originalname);
  const type = await detectFileType(originalName, file.path);
  const key = await storage().commitFromTemp(file.path);
  let docId: Types.ObjectId | null = null;
  try {
    const doc = await DocumentModel.create({
      filename: originalName,
      type,
      ownerId: actor._id,
      size: file.size,
      versionCounter: 1,
      currentVersionNo: 1,
    });
    docId = doc._id;
    await VersionModel.create({
      documentId: doc._id,
      versionNo: 1,
      storageKey: key,
      originalName,
      size: file.size,
      mimeType: MIME[type],
      uploadedBy: actor._id,
    });
    return doc.toObject() as DocumentDoc;
  } catch (err) {
    if (docId) await DocumentModel.deleteOne({ _id: docId }).catch(() => undefined);
    await storage().remove(key).catch(() => undefined);
    throw err;
  }
}

/**
 * Add a new version. Safe under concurrency:
 *  1. The blob is stored under its own random key first, so concurrent uploads never overwrite.
 *  2. The version number is allocated with an atomic $inc on the document — two concurrent
 *     uploads always get different numbers (and a unique index on {documentId, versionNo}
 *     backs this up at the database level).
 *  3. The "current version" pointer only moves forward ($lt guard), so whichever upload got
 *     the higher number becomes current regardless of which finishes last.
 * If any step fails the blob is removed. A failed insert can leave a gap in numbering (v3, v5);
 * that is accepted — history stays consistent and no file is unreferenced.
 */
export async function addVersion(actor: Actor, doc: DocumentDoc, file: UploadedFile) {
  const originalName = safeFilename(file.originalname);
  const type = await detectFileType(originalName, file.path);
  if (type !== doc.type) {
    throw badRequest(`A new version must be the same type as the document (${doc.type.toUpperCase()}).`, 'TYPE_MISMATCH');
  }
  const key = await storage().commitFromTemp(file.path);
  let versionId: Types.ObjectId | null = null;
  try {
    const updated = await DocumentModel.findOneAndUpdate(
      { _id: doc._id, deletedAt: null },
      { $inc: { versionCounter: 1 } },
      { new: true, timestamps: false },
    ).lean();
    if (!updated) throw conflict('The document was moved to the trash while uploading.', 'IN_TRASH');
    const versionNo = updated.versionCounter;
    const version = await VersionModel.create({
      documentId: doc._id,
      versionNo,
      storageKey: key,
      originalName,
      size: file.size,
      mimeType: MIME[type],
      uploadedBy: actor._id,
    });
    versionId = version._id;
    await DocumentModel.updateOne(
      { _id: doc._id, currentVersionNo: { $lt: versionNo } },
      { $set: { currentVersionNo: versionNo, size: file.size } },
    );
    // A permanent delete may have run between the $inc and the insert: do not report success
    // for (or leave behind) a version of a document that no longer exists.
    if (!(await DocumentModel.exists({ _id: doc._id }))) {
      throw conflict('The document was permanently deleted while uploading.', 'DOC_GONE');
    }
    return version.toObject();
  } catch (err) {
    // Remove the version row together with its blob, so no row ever points at a missing file.
    if (versionId) await VersionModel.deleteOne({ _id: versionId }).catch(() => undefined);
    await storage().remove(key).catch(() => undefined);
    throw err;
  }
}

export async function trashDocument(actor: Actor, docId: Types.ObjectId) {
  // Only the deletion markers change: grants, versions and links are left exactly as they are
  // so that restore is lossless. timestamps:false keeps updatedAt meaning "content changed".
  const res = await DocumentModel.updateOne(
    { _id: docId, deletedAt: null },
    { $set: { deletedAt: new Date(), deletedBy: actor._id } },
    { timestamps: false },
  );
  return res.modifiedCount === 1;
}

export async function restoreDocument(docId: Types.ObjectId) {
  const res = await DocumentModel.updateOne(
    { _id: docId, deletedAt: { $ne: null } },
    { $set: { deletedAt: null, deletedBy: null } },
    { timestamps: false },
  );
  return res.modifiedCount === 1;
}

/**
 * Permanent delete. The document row goes first so the document vanishes everywhere at once;
 * then links, version rows and finally blobs. If the process dies part-way, what remains are
 * version rows / links pointing at a missing document and unreferenced blobs — exactly what the
 * orphan sweeper removes. We never end up with a visible document whose files are gone.
 */
export async function purgeDocument(docId: Types.ObjectId) {
  const versions = await VersionModel.find({ documentId: docId }, { storageKey: 1 }).lean();
  await DocumentModel.deleteOne({ _id: docId });
  await ShareLinkModel.deleteMany({ documentId: docId });
  await VersionModel.deleteMany({ documentId: docId });
  for (const v of versions) {
    await storage().remove(v.storageKey).catch((e) => console.error('blob delete failed', v.storageKey, e));
  }
}
