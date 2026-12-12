import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app';
import { connectDb } from '../src/db';
import { seedDemoUsers } from '../src/seed';
import { LocalDiskStorage, setStorage } from '../src/storage';
import { UserModel } from '../src/models';

export type Agent = ReturnType<typeof request.agent>;

export interface Ctx {
  app: ReturnType<typeof createApp>;
  storageRoot: string;
  mongo: MongoMemoryServer;
}

export async function setup(): Promise<Ctx> {
  const mongo = await MongoMemoryServer.create();
  await connectDb(mongo.getUri());
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docws-test-'));
  setStorage(new LocalDiskStorage(storageRoot));
  await seedDemoUsers(4);
  return { app: createApp(), storageRoot, mongo };
}

export async function teardown(ctx: Ctx) {
  await mongoose.disconnect();
  await ctx.mongo.stop();
  fs.rmSync(ctx.storageRoot, { recursive: true, force: true });
}

export async function login(ctx: Ctx, username: string): Promise<Agent> {
  const agent = request.agent(ctx.app);
  const res = await agent.post('/api/auth/login').send({ username, password: `${username}123` });
  if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status}`);
  return agent;
}

export async function loginAll(ctx: Ctx) {
  const [alice, bob, charlie, david] = await Promise.all(['alice', 'bob', 'charlie', 'david'].map((u) => login(ctx, u)));
  return { alice, bob, charlie, david };
}

export async function userId(username: string) {
  const u = await UserModel.findOne({ username }).lean();
  return u!._id.toString();
}

export const pdf = (text = 'hello') => Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`);
export const csv = (rows = 'a,b\n1,2\n') => Buffer.from(rows);

export async function upload(agent: Agent, name = 'report.pdf', body: Buffer = pdf()) {
  return agent.post('/api/documents').attach('file', body, name);
}

export async function uploadOk(agent: Agent, name = 'report.pdf', body: Buffer = pdf()): Promise<string> {
  const res = await upload(agent, name, body);
  if (res.status !== 201) throw new Error(`upload failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.document.id;
}

export function objectCount(ctx: Ctx) {
  return fs.readdirSync(path.join(ctx.storageRoot, 'objects')).length;
}
