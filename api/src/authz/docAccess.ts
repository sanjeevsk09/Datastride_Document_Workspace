/**
 * The ONLY way route handlers obtain documents. Every query is scoped by visibilityFilter(), so a
 * document the caller may not see is indistinguishable from one that does not exist (404).
 */
import { isValidObjectId, Types } from 'mongoose';
import type { Actor } from '../auth';
import { DocumentDoc, DocumentModel, UserModel } from '../models';
import { forbidden, gone, notFound } from '../errors';
import { Access, effectiveAccess, Permissions, permissionsFor } from './policy';
import { config } from '../config';

export interface DocContext {
  doc: DocumentDoc;
  access: Access;
  perms: Permissions;
}

/**
 * Mongo filter matching every document the actor can see at all (active or trashed). Kept in one
 * place so lists, searches, counts and single fetches can never disagree.
 */
export function visibilityFilter(actor: Actor): Record<string, unknown> {
  if (actor.role === 'admin') return {};
  return {
    $or: [{ ownerId: actor._id }, { 'grants.principalId': { $in: [actor._id, ...actor.groupIds] } }],
  };
}

export async function loadDocForActor(actor: Actor, id: string): Promise<DocContext> {
  if (!isValidObjectId(id)) throw notFound('Document not found');
  const doc = (await DocumentModel.findOne({
    _id: new Types.ObjectId(id),
    ...visibilityFilter(actor),
  }).lean()) as DocumentDoc | null;
  if (!doc) throw notFound('Document not found');
  const access = effectiveAccess(actor, doc);
  if (access === 'none') throw notFound('Document not found');
  return { doc, access, perms: permissionsFor(access, doc) };
}

type PermKey = keyof Permissions;

/** Throws the right error when the actor can see the document but lacks a permission. */
export function requirePerm(ctx: DocContext, perm: PermKey) {
  if (ctx.perms[perm]) return;
  if (ctx.doc.deletedAt && perm === 'canView') {
    throw gone('This document is in the trash. Only its owner or an admin can open it.', 'IN_TRASH');
  }
  if (ctx.doc.deletedAt) throw gone('This document is in the trash.', 'IN_TRASH');
  throw forbidden();
}

// ------------------------------------------------------------------ serialisation

export async function userNames(ids: (Types.ObjectId | null | undefined)[]) {
  const uniq = [...new Set(ids.filter(Boolean).map((i) => i!.toString()))];
  const users = await UserModel.find({ _id: { $in: uniq } }, { name: 1 }).lean();
  return new Map(users.map((u) => [u._id.toString(), u.name]));
}

const ref = (id: Types.ObjectId | null | undefined, names: Map<string, string>) =>
  id ? { id: id.toString(), name: names.get(id.toString()) ?? 'Unknown user' } : null;

export function serializeDoc(ctx: DocContext, names: Map<string, string>) {
  const { doc, access, perms } = ctx;
  const trashed = !!doc.deletedAt;
  const base = {
    id: doc._id.toString(),
    filename: doc.filename,
    type: doc.type,
    trashed,
    deletedAt: doc.deletedAt ?? null,
    deletedBy: ref(doc.deletedBy, names),
    permissions: perms,
  };
  // Tombstone: a grantee of a trashed document sees only its name and who/when it was deleted.
  if (trashed && !perms.canView) return { ...base, tombstone: true as const };
  return {
    ...base,
    tombstone: false as const,
    size: doc.size,
    owner: ref(doc.ownerId, names),
    myAccess: access,
    currentVersionNo: doc.currentVersionNo,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    purgeAt: trashed ? new Date(doc.deletedAt!.getTime() + config.trashRetentionDays * 86400_000) : null,
  };
}
