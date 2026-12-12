/**
 * Required challenge features: trash & restore, temporary links, groups, role changes,
 * simultaneous version uploads and crash clean-up.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Agent, Ctx, loginAll, objectCount, pdf, setup, teardown, uploadOk, userId } from './helpers';
import { DocumentModel, GroupModel, ShareLinkModel, VersionModel } from '../src/models';
import { purgeExpiredTrash, sweepOrphans } from '../src/jobs';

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

// ====================================================================== 5.1 trash
describe('soft delete, restore and purge', () => {
  it('trash hides content from grantees but shows them a tombstone with who/when', async () => {
    const d = await uploadOk(A.bob, 'quarterly.pdf');
    await share(A.bob, d, 'user', ids.david, 'view');
    expect((await A.bob.delete(`/api/documents/${d}`)).status).toBe(200);

    // Grantee: sees name + deleter + time in the list, nothing more.
    const list = await A.david.get('/api/documents?status=all&q=quarterly');
    expect(list.body.total).toBe(1);
    const item = list.body.items[0];
    expect(item).toMatchObject({ filename: 'quarterly.pdf', trashed: true, tombstone: true, deletedBy: { name: 'Bob' } });
    expect(item.deletedAt).toBeTruthy();
    expect(item.size).toBeUndefined();
    expect(item.owner).toBeUndefined();
    // ...and cannot open content or versions.
    expect((await A.david.get(`/api/documents/${d}/download`)).status).toBe(410);
    expect((await A.david.get(`/api/documents/${d}/versions`)).status).toBe(410);
    expect((await A.david.get(`/api/documents/${d}/versions/1/download`)).status).toBe(410);
    expect((await A.david.post(`/api/documents/${d}/restore`)).status).toBe(410);

    // Not in the active list.
    expect((await A.david.get('/api/documents?status=active&q=quarterly')).body.total).toBe(0);
    // A stranger still sees nothing at all.
    expect((await A.charlie.get('/api/documents?status=all&q=quarterly')).body.total).toBe(0);
    expect((await A.charlie.get(`/api/documents/${d}`)).status).toBe(404);
  });

  it('owner and admin can open trashed content; nobody can modify it until restored', async () => {
    const d = await uploadOk(A.bob, 'trash-content.pdf');
    await A.bob.delete(`/api/documents/${d}`);
    expect((await A.bob.get(`/api/documents/${d}/download`)).status).toBe(200);
    expect((await A.alice.get(`/api/documents/${d}/versions`)).status).toBe(200);
    expect((await A.bob.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'x.pdf')).status).toBe(410);
    expect((await A.bob.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids.david, level: 'view' })).status).toBe(410);
    expect((await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(410);
  });

  it('restore brings back versions, sharing and links exactly as they were', async () => {
    const d = await uploadOk(A.bob, 'restore-me.pdf');
    await A.bob.post(`/api/documents/${d}/versions`).attach('file', pdf('v2'), 'restore-me.pdf');
    await share(A.bob, d, 'user', ids.david, 'view');
    await share(A.alice, d, 'group', analystsId, 'edit');
    const link = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 60 });
    const before = await DocumentModel.findById(d).lean();

    await A.bob.delete(`/api/documents/${d}`);
    // Link is dead while trashed.
    expect((await request(ctx.app).get(`/api/public/links/${link.body.link.token}`)).status).toBe(410);

    expect((await A.bob.post(`/api/documents/${d}/restore`)).status).toBe(200);
    const after = await DocumentModel.findById(d).lean();
    expect(after!.grants).toEqual(before!.grants);
    expect(after!.currentVersionNo).toBe(2);
    expect(after!.deletedAt).toBeNull();
    expect((await A.bob.get(`/api/documents/${d}/versions`)).body.items).toHaveLength(2);
    expect((await A.david.get(`/api/documents/${d}/download`)).status).toBe(200);
    // Link works again (it had not expired).
    expect((await request(ctx.app).get(`/api/public/links/${link.body.link.token}`)).status).toBe(200);
  });

  it('only owner/admin can restore or purge; grantees and strangers cannot', async () => {
    const d = await uploadOk(A.bob, 'perm.pdf');
    await share(A.alice, d, 'user', ids.charlie, 'edit');
    await A.bob.delete(`/api/documents/${d}`);
    expect((await A.charlie.post(`/api/documents/${d}/restore`)).status).toBe(410);
    expect((await A.charlie.delete(`/api/documents/${d}/permanent`)).status).toBe(410);
    expect((await A.david.delete(`/api/documents/${d}/permanent`)).status).toBe(404);
    expect((await A.alice.post(`/api/documents/${d}/restore`)).status).toBe(200);
  });

  it('permanent delete removes the document, all versions, links and files', async () => {
    const d = await uploadOk(A.bob, 'gone.pdf');
    await A.bob.post(`/api/documents/${d}/versions`).attach('file', pdf('v2'), 'gone.pdf');
    await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 });
    const keys = (await VersionModel.find({ documentId: d }).lean()).map((v) => v.storageKey);
    expect(keys).toHaveLength(2);
    expect((await A.bob.delete(`/api/documents/${d}/permanent`)).status).toBe(400); // must trash first
    await A.bob.delete(`/api/documents/${d}`);
    expect((await A.bob.delete(`/api/documents/${d}/permanent`)).status).toBe(200);
    expect(await DocumentModel.findById(d)).toBeNull();
    expect(await VersionModel.countDocuments({ documentId: d })).toBe(0);
    expect(await ShareLinkModel.countDocuments({ documentId: d })).toBe(0);
    for (const k of keys) expect(fs.existsSync(path.join(ctx.storageRoot, 'objects', k))).toBe(false);
    expect((await A.bob.get(`/api/documents/${d}`)).status).toBe(404);
  });

  it('documents trashed more than 7 days ago are purged automatically; newer ones are kept', async () => {
    const old = await uploadOk(A.bob, 'old.pdf');
    const recent = await uploadOk(A.bob, 'recent.pdf');
    await A.bob.delete(`/api/documents/${old}`);
    await A.bob.delete(`/api/documents/${recent}`);
    await DocumentModel.updateOne({ _id: old }, { $set: { deletedAt: new Date(Date.now() - 7 * 86400_000 - 60_000) } });
    await DocumentModel.updateOne({ _id: recent }, { $set: { deletedAt: new Date(Date.now() - 6 * 86400_000) } });
    const n = await purgeExpiredTrash();
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await DocumentModel.findById(old)).toBeNull();
    expect(await DocumentModel.findById(recent)).not.toBeNull();
  });
});

// ====================================================================== 5.2 temporary links
describe('temporary view-only links', () => {
  it('lets an anonymous person view only that document, until it expires', async () => {
    const d = await uploadOk(A.bob, 'linked.pdf', pdf('link content'));
    const created = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 });
    expect(created.status).toBe(201);
    const token = created.body.link.token as string;
    const anon = request(ctx.app);

    const meta = await anon.get(`/api/public/links/${token}`);
    expect(meta.status).toBe(200);
    expect(meta.body.filename).toBe('linked.pdf');
    const content = await anon.get(`/api/public/links/${token}/content`);
    expect(content.status).toBe(200);
    expect(content.headers['content-disposition']).toMatch(/^inline/);
    expect(content.headers['cache-control']).toMatch(/no-store/);
    expect(content.body.toString()).toContain('link content');

    // The token is not a session: it opens nothing else.
    expect((await anon.get('/api/documents').set('Cookie', `sid=${token}`)).status).toBe(401);
    expect((await anon.get(`/api/documents/${d}`)).status).toBe(401);

    // Time passes: simulate expiry. Every request re-checks, so access ends mid-viewing.
    await ShareLinkModel.updateOne({ tokenHash: { $exists: true }, documentId: d }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await anon.get(`/api/public/links/${token}/content`);
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe('LINK_EXPIRED');
    expect((await anon.get(`/api/public/links/${token}`)).body.error.code).toBe('LINK_EXPIRED');
  });

  it('creator can see active links and end one early', async () => {
    const d = await uploadOk(A.bob, 'revoke.pdf');
    const l1 = await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 60 });
    await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 15 });
    expect((await A.bob.get(`/api/documents/${d}/links`)).body.items).toHaveLength(2);
    expect((await A.bob.delete(`/api/documents/${d}/links/${l1.body.link.id}`)).status).toBe(200);
    const after = await A.bob.get(`/api/documents/${d}/links`);
    expect(after.body.items).toHaveLength(1);
    const res = await request(ctx.app).get(`/api/public/links/${l1.body.link.token}/content`);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('LINK_REVOKED');
    // Admin can also manage links on someone else's document.
    expect((await A.alice.get(`/api/documents/${d}/links`)).body.items).toHaveLength(1);
  });

  it('only owner/admin can create links; tokens are never stored in plain text', async () => {
    const d = await uploadOk(A.bob, 'nolink.pdf');
    await share(A.alice, d, 'user', ids.charlie, 'edit');
    await share(A.bob, d, 'user', ids.david, 'view');
    expect((await A.charlie.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(403);
    expect((await A.david.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(403);
    const ok = await A.alice.post(`/api/documents/${d}/links`).send({ minutes: 15 });
    const stored = await ShareLinkModel.findById(ok.body.link.id).lean();
    expect(stored!.tokenHash).not.toBe(ok.body.link.token);
    expect(JSON.stringify(stored)).not.toContain(ok.body.link.token);
  });

  it('rejects invalid durations and unknown tokens', async () => {
    const d = await uploadOk(A.bob, 'dur.pdf');
    expect((await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 0 })).status).toBe(400);
    expect((await A.bob.post(`/api/documents/${d}/links`).send({ minutes: 999999 })).status).toBe(400);
    expect((await request(ctx.app).get('/api/public/links/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
  });
});

// ====================================================================== 5.3 role changes
describe('role changes take effect on the very next request', () => {
  it('demoting a signed-in editor removes their write abilities immediately', async () => {
    const d = await uploadOk(A.charlie, 'charlie-own.pdf');
    // Same signed-in session (cookie) before and after the change.
    expect((await A.alice.patch(`/api/admin/users/${ids.charlie}/role`).send({ role: 'viewer' })).status).toBe(200);
    expect((await A.charlie.get('/api/auth/me')).body.user.role).toBe('viewer');
    expect((await A.charlie.post('/api/documents').attach('file', pdf(), 'new.pdf')).status).toBe(403);
    expect((await A.charlie.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'v2.pdf')).status).toBe(403);
    expect((await A.charlie.delete(`/api/documents/${d}`)).status).toBe(403);
    expect((await A.charlie.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(403);
    // Still sees their own document (read-only).
    expect((await A.charlie.get(`/api/documents/${d}/download`)).status).toBe(200);
    // Promote back: abilities return on the next request.
    await A.alice.patch(`/api/admin/users/${ids.charlie}/role`).send({ role: 'editor' });
    expect((await A.charlie.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'v2.pdf')).status).toBe(201);
  });

  it('promoting a viewer lets them upload without signing in again; an edit grant then applies', async () => {
    const d = await uploadOk(A.bob, 'promo.pdf');
    await share(A.alice, d, 'group', analystsId, 'edit'); // david is in Analysts
    expect((await A.david.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'p.pdf')).status).toBe(403);
    await A.alice.patch(`/api/admin/users/${ids.david}/role`).send({ role: 'editor' });
    expect((await A.david.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'p.pdf')).status).toBe(201);
    expect((await A.david.post('/api/documents').attach('file', pdf(), 'mine.pdf')).status).toBe(201);
    await A.alice.patch(`/api/admin/users/${ids.david}/role`).send({ role: 'viewer' });
    expect((await A.david.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'p.pdf')).status).toBe(403);
  });

  it('an admin cannot change their own role', async () => {
    expect((await A.alice.patch(`/api/admin/users/${ids.alice}/role`).send({ role: 'viewer' })).status).toBe(400);
  });
});

// ====================================================================== 5.4 groups
describe('groups', () => {
  it('access combines direct and group grants; the more generous wins', async () => {
    const d = await uploadOk(A.bob, 'combined.pdf');
    await share(A.bob, d, 'user', ids.charlie, 'view');
    expect((await A.charlie.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'c.pdf')).status).toBe(403);
    await share(A.alice, d, 'group', analystsId, 'edit');
    expect((await A.charlie.get(`/api/documents/${d}`)).body.document.myAccess).toBe('edit');
    expect((await A.charlie.post(`/api/documents/${d}/versions`).attach('file', pdf(), 'c.pdf')).status).toBe(201);
  });

  it('removing someone from a group removes that access immediately', async () => {
    const g = await A.alice.post('/api/admin/groups').send({ name: 'Temp team' });
    const gid = g.body.group.id;
    await A.alice.post(`/api/admin/groups/${gid}/members`).send({ userId: ids.charlie });
    const d = await uploadOk(A.bob, 'group-only.pdf');
    await share(A.bob, d, 'group', gid, 'view');
    expect((await A.charlie.get(`/api/documents/${d}`)).status).toBe(200);
    expect((await A.charlie.get('/api/documents?q=group-only')).body.total).toBe(1);

    expect((await A.alice.delete(`/api/admin/groups/${gid}/members/${ids.charlie}`)).status).toBe(200);
    expect((await A.charlie.get(`/api/documents/${d}`)).status).toBe(404);
    expect((await A.charlie.get('/api/documents?q=group-only')).body.total).toBe(0);
  });

  it('removing from a group keeps access granted directly', async () => {
    const g = await A.alice.post('/api/admin/groups').send({ name: 'Second team' });
    const gid = g.body.group.id;
    await A.alice.post(`/api/admin/groups/${gid}/members`).send({ userId: ids.charlie });
    const d = await uploadOk(A.bob, 'both.pdf');
    await share(A.alice, d, 'group', gid, 'edit');
    await share(A.bob, d, 'user', ids.charlie, 'view');
    await A.alice.delete(`/api/admin/groups/${gid}/members/${ids.charlie}`);
    const res = await A.charlie.get(`/api/documents/${d}`);
    expect(res.status).toBe(200);
    expect(res.body.document.myAccess).toBe('view');
  });

  it('deleting a group removes its grants', async () => {
    const g = await A.alice.post('/api/admin/groups').send({ name: 'Doomed' });
    const gid = g.body.group.id;
    await A.alice.post(`/api/admin/groups/${gid}/members`).send({ userId: ids.charlie });
    const d = await uploadOk(A.bob, 'doomed.pdf');
    await share(A.bob, d, 'group', gid, 'view');
    await A.alice.delete(`/api/admin/groups/${gid}`);
    expect((await A.charlie.get(`/api/documents/${d}`)).status).toBe(404);
    expect((await DocumentModel.findById(d).lean())!.grants).toHaveLength(0);
  });
});

// ====================================================================== 5.5 concurrency
describe('simultaneous version uploads', () => {
  it('N parallel uploads all land as distinct, consecutive versions with every file referenced', async () => {
    const d = await uploadOk(A.bob, 'race.pdf');
    await share(A.alice, d, 'user', ids.charlie, 'edit');
    const before = objectCount(ctx);
    const N = 8;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        (i % 2 ? A.charlie : A.bob).post(`/api/documents/${d}/versions`).attach('file', pdf(`concurrent ${i}`), 'race.pdf'),
      ),
    );
    results.forEach((r) => expect(r.status, JSON.stringify(r.body)).toBe(201));
    const nos = results.map((r) => r.body.version.versionNo).sort((a, b) => a - b);
    expect(nos).toEqual(Array.from({ length: N }, (_, i) => i + 2));

    const versions = await VersionModel.find({ documentId: d }).lean();
    expect(versions).toHaveLength(N + 1);
    expect(new Set(versions.map((v) => v.storageKey)).size).toBe(N + 1);
    for (const v of versions) expect(fs.existsSync(path.join(ctx.storageRoot, 'objects', v.storageKey))).toBe(true);
    expect(objectCount(ctx) - before).toBe(N);
    const doc = await DocumentModel.findById(d).lean();
    expect(doc!.currentVersionNo).toBe(N + 1);
    // Each uploader's bytes are intact (nothing overwritten).
    const contents = await Promise.all(
      nos.map(async (no) => (await A.bob.get(`/api/documents/${d}/versions/${no}/download`).buffer(true)).body.toString()),
    );
    expect(new Set(contents).size).toBe(N);
  });

  it('the orphan sweeper removes unreferenced blobs and leftovers of an interrupted delete', async () => {
    const orphanKey = '00000000-0000-4000-8000-000000000000';
    const p = path.join(ctx.storageRoot, 'objects', orphanKey);
    fs.writeFileSync(p, 'orphan');
    const old = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(p, old, old);
    const d = await uploadOk(A.bob, 'crash.pdf');
    const v = await VersionModel.findOne({ documentId: d }).lean();
    // Simulate a crash after the document row was deleted but before versions/files were.
    await DocumentModel.deleteOne({ _id: d });
    await VersionModel.updateOne({ _id: v!._id }, { $set: { createdAt: old } });
    fs.utimesSync(path.join(ctx.storageRoot, 'objects', v!.storageKey), old, old);

    await sweepOrphans();
    expect(fs.existsSync(p)).toBe(false);
    expect(await VersionModel.findById(v!._id)).toBeNull();
    expect(fs.existsSync(path.join(ctx.storageRoot, 'objects', v!.storageKey))).toBe(false);
  });

  it('the sweeper leaves fresh blobs (in-flight uploads) alone', async () => {
    const key = '11111111-1111-4111-8111-111111111111';
    const p = path.join(ctx.storageRoot, 'objects', key);
    fs.writeFileSync(p, 'in flight');
    await sweepOrphans();
    expect(fs.existsSync(p)).toBe(true);
  });
});
