import mongoose from 'mongoose';
import { AuditModel, DocumentModel, GroupModel, SessionModel, ShareLinkModel, UserModel, VersionModel } from './models';

export async function connectDb(url: string) {
  await mongoose.connect(url);
  // Build indexes up-front: the unique {documentId, versionNo} index is part of the
  // concurrency guarantee and must exist before the first upload.
  await Promise.all(
    [UserModel, SessionModel, GroupModel, DocumentModel, VersionModel, ShareLinkModel, AuditModel].map((m) => m.init()),
  );
}
