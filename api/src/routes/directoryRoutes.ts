import { Router } from 'express';
import { GroupModel, UserModel } from '../models';

/** Names of people and groups, used by the share dialog. Contains no document information. */
export const directoryRouter = Router();

directoryRouter.get('/', async (_req, res) => {
  const [users, groups] = await Promise.all([
    UserModel.find({}, { name: 1, role: 1 }).sort({ name: 1 }).lean(),
    GroupModel.find({}, { name: 1 }).sort({ name: 1 }).lean(),
  ]);
  res.json({
    users: users.map((u) => ({ id: u._id.toString(), name: u.name, role: u.role })),
    groups: groups.map((g) => ({ id: g._id.toString(), name: g.name })),
  });
});
