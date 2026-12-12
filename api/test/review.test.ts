/**
 * Regression tests for issues found in code review, plus edge cases the main suites did not cover.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Agent, Ctx, loginAll, pdf, setup, teardown, uploadOk, userId } from './helpers';
import { DocumentModel, GroupModel, VersionModel } from '../src/models';
import { addVersion } from '../src/services/documents';

let ctx: Ctx;
let A: Record<'alice' | 'bob' | 'charlie' | 'david', Agent>;
let ids: Record<string, string>;
let analystsId: string;

beforeAll(async () => {
  ctx = await setup();
  A = await loginAll(ctx);
  ids = { alice: await userId('alice'), bob: await userId('bob'), charlie: await userId('charlie'), david: await userId('david') };
  analystsId = (await GroupModel.findOne({ name: 'Analysts' }).lean())!._id.toString();
});
afterAll(() => teardown(ctx));

const share = (agent: Agent, docId: string, principalType: 'user' | 'group', principalId: string, level: 'view' | 'edit') =>
  agent.put(`/api/documents/${docId}/grants`).send({ principalType, principalId, level });

describe('sharing edge cases', () => {
  it('editor can share a group with VIEW but not EDIT', async () => {
    const d = await uploadOk(A.bob, 'grp.pdf');
    expect((await share(A.bob, d, 'group', analystsId, 'edit')).status).toBe(403);
    expect((await share(A.bob, d, 'group', analystsId, 'view')).status).toBe(200);
    expect((await A.david.get(`/api/documents/${d}`)).status).toBe(200);
  });

  it('concurrent grants for the same principal never duplicate and the request is not lost', async () => {
    const d = await uploadOk(A.bob, 'race-grant.pdf');
    const results = await Promise.all(Array.from({ length: 6 }, () => share(A.alice, d, 'user', ids.charlie, 'edit')));
    results.forEach((r) => expect(r.status).toBe(200));
    const doc = await DocumentModel.findById(d).lean();
    const mine = doc!.grants.filter((g) => g.principalId.toString() === ids.charlie);
    expect(mine).toHaveLength(1);
    expect(mine[0].level).toBe('edit');
  });

  it('re-sharing changes the level in place', async () => {
    const d = await uploadOk(A.bob, 'relevel.pdf');
    await share(A.alice, d, 'user', ids.charlie, 'edit');
    await share(A.bob, d, 'user', ids.charlie, 'view');
    const doc = await DocumentModel.findById(d).lean();
    expect(doc!.grants).toHaveLength(1);
    expect(doc!.grants[0].level).toBe('view');
  });

  it('unshare only removes the grant of the named principal type', async () => {
    const d = await uploadOk(A.bob, 'unshare-type.pdf');
    await share(A.bob, d, 'user', ids.david, 'view');
    // Wrong type for that id: nothing removed.
    expect((await A.bob.delete(`/api/documents/${d}/grants/group/${ids.david}`)).status).toBe(200);
    expect((await A.david.get(`/api/documents/${d}`)).status).toBe(200);
    // Invalid type is rejected.
    expect((await A.bob.delete(`/api/documents/${d}/grants/robot/${ids.david}`)).status).toBe(404);
    expect((await A.bob.delete(`/api/documents/${d}/grants/user/${ids.david}`)).status).toBe(200);
    expect((await A.david.get(`/api/documents/${d}`)).status).toBe(404);
  });

  it('a share that arrives after the document was trashed is refused', async () => {
    const d = await uploadOk(A.bob, 'late-share.pdf');
    await A.bob.delete(`/api/documents/${d}`);
    expect((await share(A.bob, d, 'user', ids.david, 'view')).status).toBe(410);
    expect((await DocumentModel.findById(d).lean())!.grants).toHaveLength(0);
  });
});

describe('tombstones leak nothing beyond name / who / when', () => {
  it('GET /:id, grants and links for a trashed document reveal no size, owner or versions to a grantee', async () => {
    const d = await uploadOk(A.bob, 'tomb.pdf');
    await share(A.bob, d, 'user', ids.david, 'view');
    await A.bob.delete(`/api/documents/${d}`);
    const res = await A.david.get(`/api/documents/${d}`);
    expect(res.status).toBe(200);
    expect(res.body.document.tombstone).toBe(true);
    for (const k of ['size', 'owner', 'currentVersionNo', 'createdAt', 'updatedAt', 'myAccess', 'purgeAt']) {
      expect(res.body.document[k], k).toBeUndefined();
    }
    expect((await A.david.get(`/api/documents/${d}/grants`)).status).toBe(410);
    expect((await A.david.get(`/api/documents/${d}/links`)).status).toBe(410);
  });
});

describe('links on trashed documents', () => {
  it('owner can list and end links while the document is in the trash; ended links stay dead after restore', async () => {
    const d = await uploadOk(A.bob, 'trash-link.pdf');
    const l = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 60 });
    await A.bob.delete(`/api/documents/${d}`);
    expect((await A.bob.get(`/api/documents/${d}/links`)).body.items).toHaveLength(1);
    expect((await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(410);
    expect((await A.bob.delete(`/api/documents/${d}/links/${l.body.link.id}`)).status).toBe(200);
    await A.bob.post(`/api/documents/${d}/restore`);
    const res = await request(ctx.app).get(`/api/public/links/${l.body.link.token}`);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('LINK_REVOKED');
  });

  it('an edit-grantee cannot end links on a trashed document', async () => {
    const d = await uploadOk(A.bob, 'trash-link2.pdf');
    await share(A.alice, d, 'user', ids.charlie, 'edit');
    const l = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 60 });
    await A.bob.delete(`/api/documents/${d}`);
    expect((await A.charlie.delete(`/api/documents/${d}/links/${l.body.link.id}`)).status).toBe(410);
  });
});

describe('list ordering and public link independence from session cookies', () => {
  it('status=all lists active documents before trashed ones', async () => {
    const t = await uploadOk(A.charlie, 'order-trashed.pdf');
    await uploadOk(A.charlie, 'order-active.pdf');
    await A.charlie.delete(`/api/documents/${t}`);
    const res = await A.charlie.get('/api/documents?status=all&q=order-');
    expect(res.body.items.map((i: { filename: string }) => i.filename)).toEqual(['order-active.pdf', 'order-trashed.pdf']);
  });

  it('public link works with no cookies at all (SameSite=Strict does not affect it)', async () => {
    const d = await uploadOk(A.bob, 'nocookie.pdf');
    const l = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 });
    const res = await request(ctx.app).get(`/api/public/links/${l.body.link.token}/content`);
    expect(res.status).toBe(200);
  });
});

describe('version upload racing a permanent delete', () => {
  it('leaves no version row and no blob when the document disappears mid-upload', async () => {
    const d = await uploadOk(A.bob, 'vanish.pdf');
    const doc = (await DocumentModel.findById(d).lean())!;
    const actor = { _id: doc.ownerId, id: doc.ownerId.toString(), username: 'bob', name: 'Bob', role: 'editor' as const, groupIds: [] };
    const tmp = path.join(ctx.storageRoot, 'tmp', 'race.part');
    fs.writeFileSync(tmp, pdf('late'));
    const objectsBefore = fs.readdirSync(path.join(ctx.storageRoot, 'objects')).length;
    // Simulate the permanent delete landing right after the version row is written.
    const original = VersionModel.create.bind(VersionModel);
    const spy = vi.spyOn(VersionModel, 'create').mockImplementationOnce((async (...args: unknown[]) => {
      const v = await (original as (...a: unknown[]) => Promise<unknown>)(...args);
      await DocumentModel.deleteOne({ _id: doc._id });
      return v;
    }) as never);
    await expect(addVersion(actor, doc as never, { path: tmp, originalname: 'vanish.pdf', size: 20 })).rejects.toMatchObject({ status: 409 });
    spy.mockRestore();
    expect(await VersionModel.countDocuments({ documentId: doc._id, versionNo: 2 })).toBe(0);
    expect(fs.readdirSync(path.join(ctx.storageRoot, 'objects')).length).toBe(objectsBefore);
  });
});
