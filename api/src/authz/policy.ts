/**
 * THE authorization policy. Pure functions, no I/O: given who is asking and the document, decide
 * what they may do. Every document route gets its decision from here via docAccess.ts.
 *
 * Rules (see README "Assumptions"):
 *  - admin: everything, on every document.
 *  - owner (role editor): full control of their own documents; may share VIEW only.
 *  - "edit" grant: may view + upload new versions. Cannot delete, share or create links.
 *  - "view" grant: may view / download (all versions).
 *  - Role caps everything: a viewer's effective access is at most "view", even on a document they
 *    own (e.g. after being demoted) or hold an "edit" grant for (direct or via a group).
 *  - Grants from multiple sources (direct + groups) combine: the most generous wins, then the role cap.
 *  - Trashed documents: only owner/admin keep content access (view/restore/purge); everyone else who
 *    could see it gets a read-only tombstone (name, who deleted it, when).
 */
import { Types } from 'mongoose';
import type { Actor } from '../auth';
import type { GrantDoc } from '../models';

export type Access = 'none' | 'view' | 'edit' | 'owner' | 'admin';
const RANK: Record<Access, number> = { none: 0, view: 1, edit: 2, owner: 3, admin: 4 };
export const atLeast = (a: Access, b: Access) => RANK[a] >= RANK[b];

export interface PolicyDoc {
  ownerId: Types.ObjectId;
  grants: GrantDoc[];
  deletedAt?: Date | null;
}

export interface Permissions {
  /** Read metadata, version history, download any version. */
  canView: boolean;
  canUploadVersion: boolean;
  canShare: boolean;
  /** May grant "edit" (admins only; editors may only grant "view"). */
  canGrantEdit: boolean;
  canDelete: boolean;
  canRestore: boolean;
  canPurge: boolean;
  canManageLinks: boolean;
}

/** Most generous grant held by the actor directly or through any group, before the role cap. */
export function grantLevelFor(actor: Actor, grants: GrantDoc[]): Access {
  let best: Access = 'none';
  const groupIds = new Set(actor.groupIds.map((g) => g.toString()));
  for (const g of grants) {
    const pid = g.principalId.toString();
    const mine = g.principalType === 'user' ? pid === actor.id : groupIds.has(pid);
    if (mine && RANK[g.level] > RANK[best]) best = g.level;
  }
  return best;
}

export function effectiveAccess(actor: Actor, doc: PolicyDoc): Access {
  if (actor.role === 'admin') return 'admin';
  const raw: Access = doc.ownerId.toString() === actor.id ? 'owner' : grantLevelFor(actor, doc.grants);
  // Role cap: a document-level permission can never exceed what the role allows.
  if (actor.role === 'viewer' && RANK[raw] > RANK.view) return 'view';
  return raw;
}

export function permissionsFor(access: Access, doc: PolicyDoc): Permissions {
  const trashed = !!doc.deletedAt;
  const manager = access === 'owner' || access === 'admin';
  return {
    canView: trashed ? manager : atLeast(access, 'view'),
    canUploadVersion: !trashed && atLeast(access, 'edit'),
    canShare: !trashed && manager,
    canGrantEdit: !trashed && access === 'admin',
    canDelete: !trashed && manager,
    canRestore: trashed && manager,
    canPurge: trashed && manager,
    canManageLinks: !trashed && manager,
  };
}

/** Role-level abilities that do not depend on a specific document. */
export const canCreateDocuments = (actor: Actor) => actor.role === 'admin' || actor.role === 'editor';
