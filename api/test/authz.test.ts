/**
 * Role × action authorization matrix, invisibility of other people's documents, identifier guessing,
 * unauthenticated access and upload validation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import request from 'supertest';
import { Agent, Ctx, csv, loginAll, pdf, setup, teardown, upload, uploadOk, userId } from './helpers';
import { documentRouter } from '../src/routes/documentRoutes';
import { adminRouter } from '../src/routes/adminRoutes';
import { directoryRouter } from '../src/routes/directoryRoutes';
import { GroupModel } from '../src/models';

let ctx: Ctx;
let A: Record<'alice' | 'bob' | 'charlie' | 'david', Agent>;
let ids: Record<string, string>;
let analystsId: string;

beforeAll(async () => {
  ctx = await setup();
  A = await loginAll(ctx);
  ids = {
    alice: await userId('alice'),
    bob: await userId('bob'),
    charlie: await userId('charlie'),
    david: await userId('david'),
  };
  analystsId = (await GroupModel.findOne({ name: 'Analysts' }).lean())!._id.toString();
});
afterAll(() => teardown(ctx));

type Who = keyof typeof A;
type Action =
  | 'view'
  | 'download'
  | 'versions'
  | 'downloadV1'
  | 'uploadVersion'
  | 'listGrants'
  | 'shareView'
  | 'unshare'
  | 'createLink'
  | 'listLinks'
  | 'trash';

const ACTIONS: Record<Action, (agent: Agent, docId: string, who: Who) => Promise<request.Response>> = {
  view: (a, d) => a.get(`/api/documents/${d}`),
  download: (a, d) => a.get(`/api/documents/${d}/download`),
  versions: (a, d) => a.get(`/api/documents/${d}/versions`),
  downloadV1: (a, d) => a.get(`/api/documents/${d}/versions/1/download`),
  uploadVersion: (a, d) => a.post(`/api/documents/${d}/versions`).attach('file', pdf('v2'), 'report.pdf'),
  listGrants: (a, d) => a.get(`/api/documents/${d}/grants`),
  shareView: (a, d, who) =>
    a.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids[who === 'david' ? 'charlie' : 'david'], level: 'view' }),
  unshare: (a, d, who) => a.delete(`/api/documents/${d}/grants/user/${ids[who === 'david' ? 'charlie' : 'david']}`),
  createLink: (a, d) => a.post(`/api/documents/${d}/links`).send({ minutes: 15 }),
  listLinks: (a, d) => a.get(`/api/documents/${d}/links`),
  trash: (a, d) => a.delete(`/api/documents/${d}`),
};

const FULL: Record<Action, number> = {
  view: 200, download: 200, versions: 200, downloadV1: 200, uploadVersion: 201,
  listGrants: 200, shareView: 200, unshare: 200, createLink: 201, listLinks: 200, trash: 200,
};
const EDIT: Record<Action, number> = {
  ...FULL, listGrants: 403, shareView: 403, unshare: 403, createLink: 403, listLinks: 403, trash: 403,
};
const VIEW: Record<Action, number> = { ...EDIT, uploadVersion: 403 };
const NONE = Object.fromEntries(Object.keys(FULL).map((k) => [k, 404])) as Record<Action, number>;

interface Case {
  title: string;
  owner: Who;
  actor: Who;
  grant?: { principalType: 'user' | 'group'; who?: Who; level: 'view' | 'edit' };
  expected: Record<Action, number>;
}

const CASES: Case[] = [
  { title: 'admin on an editor-owned doc', owner: 'bob', actor: 'alice', expected: FULL },
  { title: 'editor on own doc', owner: 'bob', actor: 'bob', expected: FULL },
  { title: 'other editor, no grant (separation)', owner: 'bob', actor: 'charlie', expected: NONE },
  { title: 'viewer, no grant', owner: 'bob', actor: 'david', expected: NONE },
  { title: 'editor on admin doc, no grant', owner: 'alice', actor: 'bob', expected: NONE },
  { title: 'editor with direct EDIT grant', owner: 'bob', actor: 'charlie', grant: { principalType: 'user', who: 'charlie', level: 'edit' }, expected: EDIT },
  { title: 'editor with direct VIEW grant', owner: 'bob', actor: 'charlie', grant: { principalType: 'user', who: 'charlie', level: 'view' }, expected: VIEW },
  { title: 'viewer with direct VIEW grant', owner: 'bob', actor: 'david', grant: { principalType: 'user', who: 'david', level: 'view' }, expected: VIEW },
  { title: 'editor with EDIT via group', owner: 'bob', actor: 'charlie', grant: { principalType: 'group', level: 'edit' }, expected: EDIT },
  { title: 'viewer with EDIT via group is capped to VIEW', owner: 'bob', actor: 'david', grant: { principalType: 'group', level: 'edit' }, expected: VIEW },
];

describe('authorization matrix: every role × every document action', () => {
  for (const c of CASES) {
    describe(c.title, () => {
      for (const action of Object.keys(ACTIONS) as Action[]) {
        it(`${c.actor} → ${action} = ${c.expected[action]}`, async () => {
          const docId = await uploadOk(A[c.owner], `${action}-${c.actor}.pdf`);
          if (c.grant) {
            const principalId = c.grant.principalType === 'group' ? analystsId : ids[c.grant.who!];
            // Grants are made by the admin so that "edit" is allowed to be given.
            const g = await A.alice.put(`/api/documents/${docId}/grants`).send({ principalType: c.grant.principalType, principalId, level: c.grant.level });
            expect(g.status).toBe(200);
          }
          const res = await ACTIONS[action](A[c.actor], docId, c.actor);
          expect(res.status, JSON.stringify(res.body)).toBe(c.expected[action]);
        });
      }
    });
  }
});

describe('role-level actions', () => {
  it('viewers can never upload a document', async () => {
    const res = await upload(A.david, 'x.pdf');
    expect(res.status).toBe(403);
  });
  it('editors and admins can upload', async () => {
    expect((await upload(A.bob, 'b.pdf')).status).toBe(201);
    expect((await upload(A.alice, 'a.csv', csv())).status).toBe(201);
  });
  it('editors may only grant VIEW, even on their own document', async () => {
    const d = await uploadOk(A.bob);
    const res = await A.bob.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids.charlie, level: 'edit' });
    expect(res.status).toBe(403);
    const ok = await A.bob.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids.charlie, level: 'view' });
    expect(ok.status).toBe(200);
  });
  it('viewers can never be given edit access, even by an admin', async () => {
    const d = await uploadOk(A.alice);
    const res = await A.alice.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids.david, level: 'edit' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VIEWER_EDIT');
  });
  it('an edit-grantee cannot delete, share or create links', async () => {
    const d = await uploadOk(A.bob);
    await A.alice.put(`/api/documents/${d}/grants`).send({ principalType: 'user', principalId: ids.charlie, level: 'edit' });
    expect((await A.charlie.delete(`/api/documents/${d}`)).status).toBe(403);
    expect((await A.charlie.delete(`/api/documents/${d}/permanent`)).status).toBe(403);
    expect((await A.charlie.post(`/api/documents/${d}/links`).send({ minutes: 15 })).status).toBe(403);
  });
  it('admin-only endpoints refuse every non-admin', async () => {
    for (const who of ['bob', 'charlie', 'david'] as const) {
      expect((await A[who].get('/api/admin/users')).status).toBe(403);
      expect((await A[who].patch(`/api/admin/users/${ids.david}/role`).send({ role: 'admin' })).status).toBe(403);
      expect((await A[who].post('/api/admin/groups').send({ name: `g-${who}` })).status).toBe(403);
      expect((await A[who].delete(`/api/admin/groups/${analystsId}/members/${ids.david}`)).status).toBe(403);
      expect((await A[who].get('/api/admin/audit')).status).toBe(403);
    }
    expect((await A.alice.get('/api/admin/users')).status).toBe(200);
  });
});

describe('invisibility in lists, search and counts', () => {
  it('another user cannot find a private document by listing, searching or counting', async () => {
    await uploadOk(A.bob, 'zz-confidential-merger.pdf');
    for (const who of ['charlie', 'david'] as const) {
      for (const status of ['active', 'trashed', 'all']) {
        const res = await A[who].get(`/api/documents?q=confidential-merger&status=${status}`);
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(0);
        expect(res.body.items).toHaveLength(0);
      }
    }
    const admin = await A.alice.get('/api/documents?q=confidential-merger');
    expect(admin.body.total).toBe(1);
    const owner = await A.bob.get('/api/documents?q=confidential-merger');
    expect(owner.body.total).toBe(1);
  });
  it('regex characters in search are treated literally', async () => {
    const res = await A.bob.get('/api/documents?q=.*');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
  });
  it('type filter only narrows the visible set', async () => {
    await uploadOk(A.charlie, 'charlie-data.csv', csv());
    const res = await A.bob.get('/api/documents?type=csv&q=charlie-data');
    expect(res.body.total).toBe(0);
  });
});

describe('guessing identifiers', () => {
  it('random and malformed ids return 404, same as other users’ documents', async () => {
    const bobDoc = await uploadOk(A.bob);
    const randomId = new Types.ObjectId().toString();
    for (const id of [randomId, 'not-an-id', '../../etc/passwd', bobDoc]) {
      const enc = encodeURIComponent(id);
      for (const path of [`/api/documents/${enc}`, `/api/documents/${enc}/download`, `/api/documents/${enc}/versions`, `/api/documents/${enc}/versions/1/download`]) {
        const res = await A.charlie.get(path);
        expect(res.status, `${path}`).toBe(404);
        // The body must not distinguish "exists but forbidden" from "missing".
        expect(res.body.error.message).toBe('Document not found');
      }
    }
  });
  it('cannot reach another document’s link, grant or permanent-delete endpoints', async () => {
    const bobDoc = await uploadOk(A.bob);
    const link = await A.bob.post(`/api/documents/${bobDoc}/links`).send({ minutes: 15 });
    expect((await A.charlie.delete(`/api/documents/${bobDoc}/links/${link.body.link.id}`)).status).toBe(404);
    // Charlie owns a doc, but cannot revoke Bob's link through his own document id.
    const charlieDoc = await uploadOk(A.charlie);
    expect((await A.charlie.delete(`/api/documents/${charlieDoc}/links/${link.body.link.id}`)).status).toBe(404);
    expect((await A.charlie.delete(`/api/documents/${bobDoc}/permanent`)).status).toBe(404);
    expect((await A.charlie.post(`/api/documents/${bobDoc}/restore`)).status).toBe(404);
    expect((await A.david.put(`/api/documents/${bobDoc}/grants`).send({ principalType: 'user', principalId: ids.david, level: 'view' })).status).toBe(404);
  });
});

describe('no route can be reached without signing in', () => {
  const routes: { method: string; path: string }[] = [];
  const collect = (prefix: string, router: { stack: unknown[] }) => {
    for (const layer of router.stack as { route?: { path: string; methods: Record<string, boolean> } }[]) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        routes.push({ method: m, path: prefix + layer.route.path.replace(/:([a-zA-Z]+)/g, () => new Types.ObjectId().toString()) });
      }
    }
  };
  collect('/api/documents', documentRouter as unknown as { stack: unknown[] });
  collect('/api/admin', adminRouter as unknown as { stack: unknown[] });
  collect('/api/directory', directoryRouter as unknown as { stack: unknown[] });

  it('discovers the routes', () => expect(routes.length).toBeGreaterThan(20));
  it('every secured route answers 401 to an anonymous caller', async () => {
    for (const r of routes) {
      const res = await (request(ctx.app) as unknown as Record<string, (p: string) => request.Test>)[r.method](r.path);
      expect(res.status, `${r.method.toUpperCase()} ${r.path}`).toBe(401);
    }
  });
  it('a forged session cookie is rejected', async () => {
    const res = await request(ctx.app).get('/api/documents').set('Cookie', 'sid=forged-token-value-123456789');
    expect(res.status).toBe(401);
  });
});

describe('upload validation', () => {
  it('rejects unsupported extensions with a clear message', async () => {
    const res = await upload(A.bob, 'malware.exe', Buffer.from('MZ....'));
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Only PDF, CSV and TXT/);
  });
  it('rejects files over 5 MB', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 'a');
    const res = await upload(A.bob, 'big.txt', big);
    expect(res.status).toBe(413);
    expect(res.body.error.message).toMatch(/5 MB/);
  });
  it('accepts exactly 5 MB', async () => {
    const res = await upload(A.bob, 'max.txt', Buffer.alloc(5 * 1024 * 1024, 'a'));
    expect(res.status).toBe(201);
  });
  it('rejects a binary file renamed to .pdf or .txt', async () => {
    expect((await upload(A.bob, 'fake.pdf', Buffer.from('not a pdf'))).status).toBe(400);
    expect((await upload(A.bob, 'fake.txt', Buffer.from([0x4d, 0x5a, 0x00, 0x01]))).status).toBe(400);
  });
  it('a new version must keep the document type', async () => {
    const d = await uploadOk(A.bob, 'r.pdf');
    const res = await A.bob.post(`/api/documents/${d}/versions`).attach('file', csv(), 'r.csv');
    expect(res.status).toBe(400);
  });
  it('stores metadata: filename, owner, type, size, dates', async () => {
    const d = await uploadOk(A.bob, 'meta.csv', csv('x,y\n1,2\n'));
    const res = await A.bob.get(`/api/documents/${d}`);
    expect(res.body.document).toMatchObject({ filename: 'meta.csv', type: 'csv', size: 8, owner: { name: 'Bob' } });
    expect(res.body.document.createdAt).toBeTruthy();
    expect(res.body.document.updatedAt).toBeTruthy();
  });
});
