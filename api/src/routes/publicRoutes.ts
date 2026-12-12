/**
 * Unauthenticated access through a temporary link. The token is the ONLY credential and it grants
 * exactly one thing: reading the current version of one document. There is no route here that
 * lists, edits, shares or reaches any other document.
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { DocumentModel, ShareLinkModel, VersionModel } from '../models';
import { hashToken } from '../auth';
import { gone, notFound } from '../errors';
import { audit } from '../audit';
import { sendVersion } from './documentRoutes';

export const publicRouter = Router();

publicRouter.use(
  rateLimit({
    windowMs: 60_000,
    limit: process.env.NODE_ENV === 'test' ? 10_000 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests.' } },
  }),
);

/** Re-validated on EVERY request: expiry, early revocation and trash state. */
async function resolveLink(token: string) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw notFound('Link not found');
  const link = await ShareLinkModel.findOne({ tokenHash: hashToken(token) }).lean();
  if (!link) throw notFound('Link not found');
  if (link.revokedAt) throw gone('This link has been ended by its owner.', 'LINK_REVOKED');
  if (link.expiresAt.getTime() <= Date.now()) throw gone('This link has expired.', 'LINK_EXPIRED');
  const doc = await DocumentModel.findById(link.documentId).lean();
  if (!doc || doc.deletedAt) throw gone('This document is no longer available.', 'DOC_UNAVAILABLE');
  return { link, doc };
}

publicRouter.get('/links/:token', async (req, res) => {
  const { link, doc } = await resolveLink(req.params.token);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    filename: doc.filename,
    type: doc.type,
    size: doc.size,
    expiresAt: link.expiresAt,
    serverTime: new Date(),
  });
});

publicRouter.get('/links/:token/content', async (req, res) => {
  const { link, doc } = await resolveLink(req.params.token);
  const v = await VersionModel.findOne({ documentId: doc._id, versionNo: doc.currentVersionNo }).lean();
  if (!v) throw gone('This document is no longer available.', 'DOC_UNAVAILABLE');
  await audit(null, 'link.view', doc._id, { linkId: link._id.toString() });
  sendVersion(res, v, 'inline');
});
