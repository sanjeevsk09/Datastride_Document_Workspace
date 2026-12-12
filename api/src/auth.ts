import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { config } from './config';
import { GroupModel, Role, SessionModel, UserModel } from './models';
import { forbidden, unauthorized } from './errors';

export const SESSION_COOKIE = 'sid';

/** The authenticated caller, rebuilt from the database on EVERY request. */
export interface Actor {
  _id: Types.ObjectId;
  id: string;
  username: string;
  name: string;
  role: Role;
  groupIds: Types.ObjectId[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      actor?: Actor;
    }
  }
}

export const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
export const newToken = () => crypto.randomBytes(32).toString('base64url');

export async function createSession(userId: Types.ObjectId): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600_000);
  await SessionModel.create({ tokenHash: hashToken(token), userId, expiresAt });
  return { token, expiresAt };
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.cookieSecure,
    expires: expiresAt,
    path: '/',
  });
}

/**
 * Resolves the session cookie to a fresh Actor. Role and group membership are read live, so an
 * admin's change is applied on the user's very next request with no token to revoke.
 */
export async function loadActor(req: Request): Promise<Actor | null> {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== 'string' || token.length < 20) return null;
  const session = await SessionModel.findOne({ tokenHash: hashToken(token) }).lean();
  if (!session || session.expiresAt.getTime() <= Date.now()) return null;
  const user = await UserModel.findById(session.userId).lean();
  if (!user) return null;
  const groups = await GroupModel.find({ memberIds: user._id }, { _id: 1 }).lean();
  return {
    _id: user._id,
    id: user._id.toString(),
    username: user.username,
    name: user.name,
    role: user.role as Role,
    groupIds: groups.map((g) => g._id),
  };
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const actor = await loadActor(req);
  if (!actor) throw unauthorized();
  req.actor = actor;
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.actor) throw unauthorized();
    if (!roles.includes(req.actor.role)) throw forbidden(`This action requires role: ${roles.join(' or ')}`);
    next();
  };
}

export function actorOf(req: Request): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}
