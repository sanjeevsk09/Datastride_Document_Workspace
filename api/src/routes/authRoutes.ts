import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { UserModel, SessionModel } from '../models';
import { badRequest, unauthorized } from '../errors';
import { createSession, hashToken, loadActor, SESSION_COOKIE, setSessionCookie } from '../auth';

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: process.env.NODE_ENV === 'test' ? 10_000 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' } },
});

// A real hash to compare against when the username does not exist, so timing does not reveal it.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

authRouter.post('/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    throw badRequest('Username and password are required.');
  }
  const user = await UserModel.findOne({ username: username.toLowerCase().trim() });
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) throw unauthorized('Invalid username or password.');
  const { token, expiresAt } = await createSession(user._id);
  setSessionCookie(res, token, expiresAt);
  res.json({ user: { id: user._id.toString(), username: user.username, name: user.name, role: user.role } });
});

authRouter.post('/logout', async (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token === 'string') await SessionModel.deleteOne({ tokenHash: hashToken(token) });
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

/** Returns the caller's CURRENT role/groups; the UI re-fetches this to stay in sync with role changes. */
authRouter.get('/me', async (req, res) => {
  const actor = await loadActor(req);
  if (!actor) throw unauthorized();
  res.json({
    user: { id: actor.id, username: actor.username, name: actor.name, role: actor.role, groupIds: actor.groupIds.map(String) },
  });
});
