import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from './config';
import { connectDb } from './db';
import { GroupModel, Role, UserModel } from './models';

/** Demo accounts (also listed in README). Not secrets: they exist only for the assessment demo. */
export const DEMO_USERS: { username: string; name: string; role: Role; password: string }[] = [
  { username: 'alice', name: 'Alice', role: 'admin', password: 'alice123' },
  { username: 'bob', name: 'Bob', role: 'editor', password: 'bob123' },
  { username: 'charlie', name: 'Charlie', role: 'editor', password: 'charlie123' },
  { username: 'david', name: 'David', role: 'viewer', password: 'david123' },
];

/**
 * Idempotent: creates missing demo users and the sample group, but never overwrites roles that an
 * admin changed later ($setOnInsert), so re-running on container start is safe.
 */
export async function seedDemoUsers(rounds = 10) {
  for (const u of DEMO_USERS) {
    await UserModel.updateOne(
      { username: u.username },
      { $setOnInsert: { username: u.username, name: u.name, role: u.role, passwordHash: await bcrypt.hash(u.password, rounds) } },
      { upsert: true },
    );
  }
  const charlie = await UserModel.findOne({ username: 'charlie' }).lean();
  const david = await UserModel.findOne({ username: 'david' }).lean();
  await GroupModel.updateOne(
    { name: 'Analysts' },
    { $setOnInsert: { name: 'Analysts', memberIds: [charlie!._id, david!._id] } },
    { upsert: true },
  );
}

if (require.main === module) {
  (async () => {
    await connectDb(config.mongoUrl);
    await seedDemoUsers();
    console.log('Seeded demo users: alice (admin), bob (editor), charlie (editor), david (viewer)');
    await mongoose.disconnect();
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
