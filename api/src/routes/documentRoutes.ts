import { Router, Request, Response } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { actorOf } from '../auth';
import {
  DocContext,
  loadDocForActor,
  requirePerm,
  serializeDoc,
  userNames,
  visibilityFilter,
} from '../authz/docAccess';
import { canCreateDocuments, effectiveAccess, permissionsFor } from '../authz/policy';
import { DocumentDoc, DocumentModel, FILE_TYPES, GroupModel, ShareLinkModel, UserModel, VersionModel } from '../models';
import { badRequest, conflict, forbidden, gone, notFound } from '../errors';
import { uploadSingle } from '../upload';
import {
  addVersion,
  createDocument,
  discardTemp,
  purgeDocument,
  restoreDocument,
  trashDocument,
  UploadedFile,
} from '../services/documents';
import { storage } from '../storage';
import { MIME } from '../fileTypes';
import { audit } from '../audit';
import { hashToken, newToken } from '../auth';
import { config } from '../config';

export const documentRouter = Router();

function runUpload(req: Request, res: Response): Promise<UploadedFile> {
  return new Promise((resolve, reject) => {
    uploadSingle(req, res, (err: unknown) => {
      if (err) return reject(err);
      if (!req.file) return reject(badRequest('Choose a file to upload (field name "file").', 'NO_FILE'));
      resolve(req.file);
    });
  });
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Stream a stored version to the client with safe headers. */
function sendVersion(
  res: Response,
  v: { storageKey: string; originalName: string; mimeType: string; size: number },
  disposition: 'attachment' | 'inline',
) {
  res.setHeader('Content-Type', v.mimeType + (v.mimeType.startsWith('text/') ? '; charset=utf-8' : ''));
  res.setHeader('Content-Length', String(v.size));
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(v.originalName)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Even if a user uploads HTML disguised as .txt, the browser will not run scripts from it.
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; plugin-types application/pdf");
  const stream = storage().open(v.storageKey);
  stream.on('error', (err) => {
    console.error('blob read failed', v.storageKey, err);
    if (!res.headersSent) res.status(500).json({ error: { code: 'FILE_MISSING', message: 'The stored file could not be read.' } });
    else res.destroy();
  });
  stream.pipe(res);
}

async function getCtx(req: Request): Promise<DocContext> {
  return loadDocForActor(actorOf(req), String(req.params.id));
}

// ------------------------------------------------------------------ list / search

documentRouter.get('/', async (req, res) => {
  const actor = actorOf(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const type = typeof req.query.type === 'string' ? req.query.type : '';
  const status = typeof req.query.status === 'string' ? req.query.status : 'active';
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

  // Visibility is ALWAYS the base of the filter, so search results and counts never leak.
  const filter: Record<string, unknown> = { ...visibilityFilter(actor) };
  if (status === 'active') filter.deletedAt = null;
  else if (status === 'trashed') filter.deletedAt = { $ne: null };
  else if (status !== 'all') throw badRequest('status must be active, trashed or all');
  if (type) {
    if (!(FILE_TYPES as readonly string[]).includes(type)) throw badRequest('type must be pdf, csv or txt');
    filter.type = type;
  }
  if (q) filter.filename = { $regex: escapeRegex(q), $options: 'i' };

  const [total, docs] = await Promise.all([
    DocumentModel.countDocuments(filter),
    DocumentModel.find(filter)
      .sort({ deletedAt: 1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean() as Promise<DocumentDoc[]>,
  ]);
  const names = await userNames(docs.flatMap((d) => [d.ownerId, d.deletedBy]));
  const items = docs.map((doc) => {
    const access = effectiveAccess(actor, doc);
    return serializeDoc({ doc, access, perms: permissionsFor(access, doc) }, names);
  });
  res.json({ items, total, page, limit, canCreate: canCreateDocuments(actor) });
});

// ------------------------------------------------------------------ create

documentRouter.post('/', async (req, res) => {
  const actor = actorOf(req);
  if (!canCreateDocuments(actor)) throw forbidden('Viewers cannot upload documents.');
  let file: UploadedFile | undefined;
  try {
    file = await runUpload(req, res);
    const doc = await createDocument(actor, file);
    await audit(actor, 'document.upload', doc._id, { filename: doc.filename, size: doc.size });
    const names = await userNames([doc.ownerId]);
    const access = effectiveAccess(actor, doc);
    res.status(201).json({ document: serializeDoc({ doc, access, perms: permissionsFor(access, doc) }, names) });
  } finally {
    await discardTemp(file);
  }
});

// ------------------------------------------------------------------ single document

documentRouter.get('/:id', async (req, res) => {
  const ctx = await getCtx(req);
  const names = await userNames([ctx.doc.ownerId, ctx.doc.deletedBy]);
  res.json({ document: serializeDoc(ctx, names) });
});

documentRouter.get('/:id/download', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canView');
  const v = await VersionModel.findOne({ documentId: ctx.doc._id, versionNo: ctx.doc.currentVersionNo }).lean();
  if (!v) throw notFound('No stored version');
  await audit(actorOf(req), 'document.download', ctx.doc._id, { versionNo: v.versionNo });
  sendVersion(res, v, req.query.inline === '1' ? 'inline' : 'attachment');
});

// ------------------------------------------------------------------ versions

documentRouter.get('/:id/versions', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canView');
  const versions = await VersionModel.find({ documentId: ctx.doc._id }).sort({ versionNo: -1 }).lean();
  const names = await userNames(versions.map((v) => v.uploadedBy));
  res.json({
    items: versions.map((v) => ({
      versionNo: v.versionNo,
      originalName: v.originalName,
      size: v.size,
      createdAt: v.createdAt,
      uploadedBy: { id: v.uploadedBy.toString(), name: names.get(v.uploadedBy.toString()) ?? 'Unknown user' },
      current: v.versionNo === ctx.doc.currentVersionNo,
    })),
  });
});

documentRouter.get('/:id/versions/:no/download', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canView'); // same rule for every version
  const no = Number(req.params.no);
  if (!Number.isInteger(no) || no < 1) throw notFound('Version not found');
  const v = await VersionModel.findOne({ documentId: ctx.doc._id, versionNo: no }).lean();
  if (!v) throw notFound('Version not found');
  await audit(actorOf(req), 'document.download', ctx.doc._id, { versionNo: no });
  sendVersion(res, v, req.query.inline === '1' ? 'inline' : 'attachment');
});

documentRouter.post('/:id/versions', async (req, res) => {
  const actor = actorOf(req);
  let file: UploadedFile | undefined;
  try {
    // Authorise BEFORE reading the request body.
    const ctx = await getCtx(req);
    requirePerm(ctx, 'canUploadVersion');
    file = await runUpload(req, res);
    const v = await addVersion(actor, ctx.doc, file);
    await audit(actor, 'document.new_version', ctx.doc._id, { versionNo: v.versionNo, size: v.size });
    res.status(201).json({ version: { versionNo: v.versionNo, size: v.size, createdAt: v.createdAt } });
  } finally {
    await discardTemp(file);
  }
});

// ------------------------------------------------------------------ trash lifecycle

documentRouter.delete('/:id', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canDelete');
  await trashDocument(actorOf(req), ctx.doc._id);
  await audit(actorOf(req), 'document.trash', ctx.doc._id, { filename: ctx.doc.filename });
  res.json({ ok: true });
});

documentRouter.post('/:id/restore', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canRestore');
  await restoreDocument(ctx.doc._id);
  await audit(actorOf(req), 'document.restore', ctx.doc._id, { filename: ctx.doc.filename });
  res.json({ ok: true });
});

documentRouter.delete('/:id/permanent', async (req, res) => {
  const ctx = await getCtx(req);
  if (!ctx.doc.deletedAt && (ctx.access === 'owner' || ctx.access === 'admin')) {
    throw badRequest('Move the document to the trash before deleting it permanently.');
  }
  requirePerm(ctx, 'canPurge');
  await purgeDocument(ctx.doc._id);
  await audit(actorOf(req), 'document.purge', ctx.doc._id, { filename: ctx.doc.filename });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ sharing (grants)

documentRouter.get('/:id/grants', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canShare');
  const userIds = ctx.doc.grants.filter((g) => g.principalType === 'user').map((g) => g.principalId);
  const groupIds = ctx.doc.grants.filter((g) => g.principalType === 'group').map((g) => g.principalId);
  const [users, groups] = await Promise.all([
    UserModel.find({ _id: { $in: userIds } }, { name: 1, role: 1 }).lean(),
    GroupModel.find({ _id: { $in: groupIds } }, { name: 1 }).lean(),
  ]);
  const label = new Map<string, { name: string; role?: string }>();
  users.forEach((u) => label.set(u._id.toString(), { name: u.name, role: u.role }));
  groups.forEach((g) => label.set(g._id.toString(), { name: g.name }));
  res.json({
    items: ctx.doc.grants.map((g) => ({
      principalType: g.principalType,
      principalId: g.principalId.toString(),
      name: label.get(g.principalId.toString())?.name ?? '(removed)',
      role: label.get(g.principalId.toString())?.role ?? null,
      level: g.level,
      grantedAt: g.grantedAt,
    })),
  });
});

documentRouter.put('/:id/grants', async (req, res) => {
  const actor = actorOf(req);
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canShare');
  const { principalType, principalId, level } = req.body ?? {};
  if (principalType !== 'user' && principalType !== 'group') throw badRequest('principalType must be user or group');
  if (level !== 'view' && level !== 'edit') throw badRequest('level must be view or edit');
  if (typeof principalId !== 'string' || !isValidObjectId(principalId)) throw badRequest('Unknown user or group');
  if (level === 'edit' && !ctx.perms.canGrantEdit) throw forbidden('Editors can only give view access.');

  const pid = new Types.ObjectId(principalId);
  if (principalType === 'user') {
    const target = await UserModel.findById(pid, { role: 1 }).lean();
    if (!target) throw badRequest('Unknown user or group');
    if (pid.equals(ctx.doc.ownerId)) throw badRequest('The owner already has full access.');
    if (level === 'edit' && target.role === 'viewer') throw badRequest('Viewers can never be given edit access.', 'VIEWER_EDIT');
  } else {
    if (!(await GroupModel.exists({ _id: pid }))) throw badRequest('Unknown user or group');
  }
  const grant = { principalType, principalId: pid, level, grantedBy: actor._id, grantedAt: new Date() };
  // Upsert without duplicates: update in place if present, else push guarded by $ne. If a
  // concurrent request pushed the same principal between our two steps, the push matches nothing,
  // so we retry the in-place update instead of silently dropping this request's level.
  // deletedAt:null guards against the document being trashed after we loaded it.
  const live = { _id: ctx.doc._id, deletedAt: null };
  let applied = false;
  for (let attempt = 0; attempt < 3 && !applied; attempt++) {
    const upd = await DocumentModel.updateOne(
      { ...live, 'grants.principalId': pid },
      { $set: { 'grants.$.level': level, 'grants.$.grantedBy': actor._id, 'grants.$.grantedAt': grant.grantedAt } },
      { timestamps: false },
    );
    if (upd.matchedCount > 0) {
      applied = true;
      break;
    }
    const push = await DocumentModel.updateOne(
      { ...live, 'grants.principalId': { $ne: pid } },
      { $push: { grants: grant } },
      { timestamps: false },
    );
    applied = push.matchedCount > 0;
  }
  if (!applied) {
    if (!(await DocumentModel.exists(live))) throw gone('This document is in the trash.', 'IN_TRASH');
    throw conflict('Could not update sharing, please retry.');
  }
  await audit(actor, 'document.share', ctx.doc._id, { principalType, principalId, level });
  res.json({ ok: true });
});

documentRouter.delete('/:id/grants/:principalType/:principalId', async (req, res) => {
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canShare');
  const { principalType, principalId } = req.params;
  if ((principalType !== 'user' && principalType !== 'group') || !isValidObjectId(principalId)) {
    throw notFound('Grant not found');
  }
  await DocumentModel.updateOne(
    { _id: ctx.doc._id },
    { $pull: { grants: { principalType, principalId: new Types.ObjectId(String(principalId)) } } },
    { timestamps: false },
  );
  await audit(actorOf(req), 'document.unshare', ctx.doc._id, { principalId });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ temporary links

/**
 * Listing and ENDING links only reduces exposure, so owner/admin may also do it while the document
 * is in the trash (otherwise a link they want dead would silently revive on restore).
 * Creating links still requires an active document.
 */
function requireLinkOversight(ctx: DocContext) {
  if (ctx.perms.canManageLinks || ctx.perms.canRestore) return;
  requirePerm(ctx, 'canManageLinks');
}

documentRouter.get('/:id/links', async (req, res) => {
  const ctx = await getCtx(req);
  requireLinkOversight(ctx);
  const links = await ShareLinkModel.find({
    documentId: ctx.doc._id,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  })
    .sort({ createdAt: -1 })
    .lean();
  const names = await userNames(links.map((l) => l.createdBy));
  res.json({
    items: links.map((l) => ({
      id: l._id.toString(),
      createdAt: l.createdAt,
      expiresAt: l.expiresAt,
      createdBy: { id: l.createdBy.toString(), name: names.get(l.createdBy.toString()) ?? 'Unknown user' },
    })),
  });
});

documentRouter.post('/:id/links', async (req, res) => {
  const actor = actorOf(req);
  const ctx = await getCtx(req);
  requirePerm(ctx, 'canManageLinks');
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < config.linkMinMinutes || minutes > config.linkMaxMinutes) {
    throw badRequest(`Duration must be between ${config.linkMinMinutes} minute and ${config.linkMaxMinutes / 1440} days.`);
  }
  const token = newToken();
  const link = await ShareLinkModel.create({
    tokenHash: hashToken(token),
    documentId: ctx.doc._id,
    createdBy: actor._id,
    expiresAt: new Date(Date.now() + minutes * 60_000),
  });
  await audit(actor, 'link.create', ctx.doc._id, { linkId: link._id.toString(), minutes });
  // The raw token is returned exactly once; only its hash is stored.
  res.status(201).json({ link: { id: link._id.toString(), token, path: `/s/${token}`, expiresAt: link.expiresAt } });
});

documentRouter.delete('/:id/links/:linkId', async (req, res) => {
  const ctx = await getCtx(req);
  requireLinkOversight(ctx);
  if (!isValidObjectId(req.params.linkId)) throw notFound('Link not found');
  const r = await ShareLinkModel.updateOne(
    { _id: req.params.linkId, documentId: ctx.doc._id, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
  if (r.matchedCount === 0) throw notFound('Link not found');
  await audit(actorOf(req), 'link.revoke', ctx.doc._id, { linkId: req.params.linkId });
  res.json({ ok: true });
});

export { sendVersion, MIME };
