import { Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { actorOf, requireRole } from '../auth';
import { AuditModel, DocumentModel, GroupModel, ROLES, Role, UserModel } from '../models';
import { badRequest, notFound } from '../errors';
import { audit } from '../audit';

export const adminRouter = Router();
// Every route below is admin-only.
adminRouter.use(requireRole('admin'));

adminRouter.get('/users', async (_req, res) => {
  const users = await UserModel.find({}, { passwordHash: 0 }).sort({ name: 1 }).lean();
  const groups = await GroupModel.find({}).lean();
  res.json({
    items: users.map((u) => ({
      id: u._id.toString(),
      username: u.username,
      name: u.name,
      role: u.role,
      groups: groups.filter((g) => g.memberIds.some((m) => m.equals(u._id))).map((g) => ({ id: g._id.toString(), name: g.name })),
    })),
  });
});

adminRouter.patch('/users/:id/role', async (req, res) => {
  const actor = actorOf(req);
  const role = req.body?.role as Role;
  if (!ROLES.includes(role)) throw badRequest('role must be admin, editor or viewer');
  if (!isValidObjectId(req.params.id)) throw notFound('User not found');
  if (req.params.id === actor.id) throw badRequest('You cannot change your own role (prevents locking out the last admin).');
  const user = await UserModel.findByIdAndUpdate(req.params.id, { $set: { role } }, { new: true }).lean();
  if (!user) throw notFound('User not found');
  // No session invalidation needed: roles are read from the DB on every request.
  await audit(actor, 'user.role_change', null, { userId: req.params.id, role });
  res.json({ user: { id: user._id.toString(), name: user.name, role: user.role } });
});

adminRouter.get('/groups', async (_req, res) => {
  const groups = await GroupModel.find({}).sort({ name: 1 }).lean();
  const users = await UserModel.find({}, { name: 1 }).lean();
  const name = new Map(users.map((u) => [u._id.toString(), u.name]));
  res.json({
    items: groups.map((g) => ({
      id: g._id.toString(),
      name: g.name,
      members: g.memberIds.map((m) => ({ id: m.toString(), name: name.get(m.toString()) ?? 'Unknown user' })),
    })),
  });
});

adminRouter.post('/groups', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 60) throw badRequest('Group name is required (max 60 characters).');
  if (await GroupModel.exists({ name })) throw badRequest('A group with that name already exists.');
  const g = await GroupModel.create({ name, memberIds: [] });
  await audit(actorOf(req), 'group.create', null, { groupId: g._id.toString(), name });
  res.status(201).json({ group: { id: g._id.toString(), name: g.name, members: [] } });
});

adminRouter.delete('/groups/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw notFound('Group not found');
  const gid = new Types.ObjectId(String(req.params.id));
  const r = await GroupModel.deleteOne({ _id: gid });
  if (r.deletedCount === 0) throw notFound('Group not found');
  // Drop any grants made to the deleted group so they cannot be revived by a reused id.
  await DocumentModel.updateMany({ 'grants.principalId': gid }, { $pull: { grants: { principalId: gid } } }, { timestamps: false });
  await audit(actorOf(req), 'group.delete', null, { groupId: req.params.id });
  res.json({ ok: true });
});

adminRouter.post('/groups/:id/members', async (req, res) => {
  const userId = req.body?.userId;
  if (!isValidObjectId(req.params.id)) throw notFound('Group not found');
  if (typeof userId !== 'string' || !isValidObjectId(userId) || !(await UserModel.exists({ _id: userId }))) {
    throw badRequest('Unknown user');
  }
  const r = await GroupModel.updateOne({ _id: req.params.id }, { $addToSet: { memberIds: new Types.ObjectId(userId) } });
  if (r.matchedCount === 0) throw notFound('Group not found');
  await audit(actorOf(req), 'group.add_member', null, { groupId: req.params.id, userId });
  res.json({ ok: true });
});

adminRouter.delete('/groups/:id/members/:userId', async (req, res) => {
  if (!isValidObjectId(req.params.id) || !isValidObjectId(req.params.userId)) throw notFound('Not found');
  const r = await GroupModel.updateOne(
    { _id: req.params.id },
    { $pull: { memberIds: new Types.ObjectId(String(req.params.userId)) } },
  );
  if (r.matchedCount === 0) throw notFound('Group not found');
  // Takes effect immediately: group membership is resolved per request.
  await audit(actorOf(req), 'group.remove_member', null, { groupId: req.params.id, userId: req.params.userId });
  res.json({ ok: true });
});

adminRouter.get('/audit', async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const items = await AuditModel.find({}).sort({ at: -1 }).limit(limit).lean();
  res.json({ items });
});
