import mongoose, { Schema, Types, InferSchemaType } from 'mongoose';

export const ROLES = ['admin', 'editor', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const FILE_TYPES = ['pdf', 'csv', 'txt'] as const;
export type FileType = (typeof FILE_TYPES)[number];

export const GRANT_LEVELS = ['view', 'edit'] as const;
export type GrantLevel = (typeof GRANT_LEVELS)[number];

// ---------------------------------------------------------------- users
const userSchema = new Schema(
  {
    username: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ROLES, required: true },
  },
  { timestamps: true },
);
export type UserDoc = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId };
export const UserModel = mongoose.model('User', userSchema);

// ---------------------------------------------------------------- sessions
const sessionSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  expiresAt: { type: Date, required: true },
});
// Mongo removes expired sessions on its own; we also check expiresAt on every request.
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const SessionModel = mongoose.model('Session', sessionSchema);

// ---------------------------------------------------------------- groups
const groupSchema = new Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    memberIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: true },
);
// "Which groups is user X in?" is asked on every request.
groupSchema.index({ memberIds: 1 });
export const GroupModel = mongoose.model('Group', groupSchema);

// ---------------------------------------------------------------- documents
const grantSchema = new Schema(
  {
    principalType: { type: String, enum: ['user', 'group'], required: true },
    principalId: { type: Schema.Types.ObjectId, required: true },
    level: { type: String, enum: GRANT_LEVELS, required: true },
    grantedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    grantedAt: { type: Date, required: true },
  },
  { _id: false },
);

const documentSchema = new Schema(
  {
    filename: { type: String, required: true, trim: true },
    type: { type: String, enum: FILE_TYPES, required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Size of the current version, denormalised for listing. */
    size: { type: Number, required: true },
    /** Monotonic counter used to allocate version numbers atomically ($inc). */
    versionCounter: { type: Number, required: true, default: 0 },
    /** Highest version number whose row has been committed. */
    currentVersionNo: { type: Number, required: true, default: 0 },
    grants: { type: [grantSchema], default: [] },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);
// Visibility lookups: "docs I own" and "docs granted to me or my groups".
documentSchema.index({ ownerId: 1, deletedAt: 1, updatedAt: -1 });
documentSchema.index({ 'grants.principalId': 1, deletedAt: 1 });
documentSchema.index({ deletedAt: 1 }); // purge job
export type GrantDoc = {
  principalType: 'user' | 'group';
  principalId: Types.ObjectId;
  level: GrantLevel;
  grantedBy: Types.ObjectId;
  grantedAt: Date;
};
export type DocumentDoc = InferSchemaType<typeof documentSchema> & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
export const DocumentModel = mongoose.model('Document', documentSchema);

// ---------------------------------------------------------------- versions
const versionSchema = new Schema({
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
  versionNo: { type: Number, required: true },
  storageKey: { type: String, required: true, unique: true },
  originalName: { type: String, required: true },
  size: { type: Number, required: true },
  mimeType: { type: String, required: true },
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, required: true, default: () => new Date() },
});
// Guarantees two concurrent uploads can never claim the same number.
versionSchema.index({ documentId: 1, versionNo: 1 }, { unique: true });
export const VersionModel = mongoose.model('Version', versionSchema);

// ---------------------------------------------------------------- share links
const shareLinkSchema = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, required: true, default: () => new Date() },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null },
});
export const ShareLinkModel = mongoose.model('ShareLink', shareLinkSchema);

// ---------------------------------------------------------------- audit log
const auditSchema = new Schema({
  at: { type: Date, required: true, default: () => new Date() },
  actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  actorName: { type: String, default: null },
  action: { type: String, required: true },
  documentId: { type: Schema.Types.ObjectId, default: null },
  details: { type: Schema.Types.Mixed, default: {} },
});
auditSchema.index({ at: -1 });
export const AuditModel = mongoose.model('Audit', auditSchema);
