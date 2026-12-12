import { Types } from 'mongoose';
import type { Actor } from './auth';
import { AuditModel } from './models';

/** Best-effort audit record. Never lets a logging failure break the user's action. */
export async function audit(
  actor: Actor | null,
  action: string,
  documentId: Types.ObjectId | string | null,
  details: Record<string, unknown> = {},
) {
  try {
    await AuditModel.create({
      actorId: actor?._id ?? null,
      actorName: actor?.name ?? null,
      action,
      documentId: documentId ? new Types.ObjectId(documentId.toString()) : null,
      details,
    });
  } catch (err) {
    console.error('audit write failed', err);
  }
}
