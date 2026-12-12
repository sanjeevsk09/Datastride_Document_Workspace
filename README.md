# Secure Document Workspace

A web app where people upload, version, share and trash documents (PDF, CSV and TXT, up to 5 MB). Each user's
**role** and the **permissions on each document** decide what they can do. Every access decision is made on the server.

- **Architecture, design answers and threat model:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Decision notes, AI corrections and verification:** [DECISIONS.md](DECISIONS.md)

## Tech stack

| Layer | Choice |
|---|---|
| Frontend | React 19 + Vite + React Router (TypeScript) |
| Backend | Express 5 + Mongoose 8 (TypeScript) |
| Database | MongoDB 7 |
| File storage | Local disk (`STORAGE_DIR/objects/<uuid>`), behind a `BlobStorage` interface |
| Tests | Vitest + Supertest + mongodb-memory-server |
| Packaging | Docker Compose (mongo + api + nginx/web) |

## Quick start (Docker, one command)

```bash
docker compose up --build
```

Open **http://localhost:8080**. The demo users are seeded automatically when the API starts (the seed is
idempotent and never overwrites roles an admin has changed). Data lives in the named volumes `mongo-data` and `files`.
To reset everything, run `docker compose down -v`.

## Local development (without Docker for the app)

```bash
docker compose up -d mongo          # MongoDB on 127.0.0.1:27017
cp .env.example api/.env            # template, contains no secrets
npm install
npm run seed                        # create demo users and the "Analysts" group
npm run dev:api                     # API on http://localhost:4000
npm run dev:web                     # SPA on http://localhost:5173 (proxies /api to :4000)
```

## Tests (single command)

```bash
npm test
```

There are 161 tests. They run against an in-memory MongoDB, so no database setup is needed. The first run downloads a MongoDB
binary (about 600 MB) and caches it. The tests cover:

- an **authorization matrix** of every role and relationship against every document action;
- invisibility in lists, search and counts;
- **guessed or malformed IDs**;
- a check that every secured route returns 401 when signed out (routes are discovered automatically);
- upload validation;
- trash, restore and automatic purge;
- temporary links (expiry, revocation, scope);
- role changes during a live session;
- group grants and group removal;
- 8 simultaneous version uploads;
- orphan clean-up.

Other checks: `npm run typecheck` and `npm run build`.

## Demo credentials

| User | Username | Password | Role |
|---|---|---|---|
| Alice | `alice` | `alice123` | Admin |
| Bob | `bob` | `bob123` | Editor |
| Charlie | `charlie` | `charlie123` | Editor |
| David | `david` | `david123` | Viewer |

A seeded group **Analysts** contains Charlie and David. The login page has one-click buttons that fill in each account.

## Environment

[.env.example](.env.example) is the template: `MONGO_URL`, `PORT`, `STORAGE_DIR`, `TRASH_RETENTION_DAYS`,
`PURGE_INTERVAL_MINUTES`, `SESSION_TTL_HOURS`, `SEED_ON_START`, `COOKIE_SECURE`. It contains no secrets, because the app
needs none: session and link tokens are random and only their hashes are stored. The demo passwords above are
public on purpose.

## Feature checklist

| Brief | Feature | Status |
|---|---|---|
| 3 | Login, 4 seeded accounts, roles admin/editor/viewer | ✅ |
| 4.1 | Upload/download PDF/CSV/TXT ≤ 5 MB, clear rejection (extension + content check, 413 over limit) | ✅ |
| 4.1 | Metadata: filename, owner, type, size, created, updated | ✅ |
| 4.1 | Searchable list (filename), type filter, actions shown per role | ✅ |
| 4.2 | Share with users/groups, view/edit, revoke; viewers never edit; editors give view only | ✅ |
| 4.2 | Invisible in lists, search, counts and direct requests (uniform 404) | ✅ |
| 4.3 | Versions with who/when/size, download of old versions, same rules for every version | ✅ |
| 4.4 | Responsive UI with loading, empty, validation and error states; persists across refresh | ✅ |
| 5.1 | Soft delete, tombstone for grantees, owner/admin view/restore/purge, auto purge after 7 days, exact restore | ✅ |
| 5.2 | Temporary view-only links: chosen duration, expiry while viewing ("Link expired"), early end, list of active links | ✅ |
| 5.3 | Role changes apply on the next request; admin UI to change roles | ✅ |
| 5.4 | Groups, combined grants (most generous within role cap), removal applies immediately | ✅ |
| 5.5 | Simultaneous version uploads: no lost or unreferenced files, consistent history | ✅ |
| 5.6 | Authorization tests in one command | ✅ |
| 6/7 | ARCHITECTURE + threat model | ✅ |
| 8 | Audit log with admin-only view | ✅ (extra) |
| 8 | Docker Compose, one command | ✅ (bonus) |
| 8 | CSV inspector service, S3-compatible storage | ❌ not done |

## Assumptions

Where the brief is silent:

- **"Can edit"** means view plus **upload new versions**. Edit-grantees **cannot** delete, share or create links.
- Only the **owner and admins** can delete, restore, purge, share and manage temporary links.
- **Editors grant view only.** Admins may grant edit to users who are not viewers, and to groups. Group members who are
  viewers stay capped at view.
- The **role cap applies to owners too**: an owner demoted to viewer can only view their own documents. Admins can still manage them.
- Grants from several sources combine: the **most generous** wins, then the role cap applies.
- **Trashed documents** appear to grantees as tombstones (name, who deleted it, when) in the Documents list and the Trash tab.
  Their content returns `410`. Nothing can be changed while a document is in the trash.
- A **new version must be the same file type** as the document.
- **Temporary links always serve the current version.** They stop working while the document is trashed and work again on
  restore if they have not expired. Durations range from 1 minute to 7 days (UI presets: 1 min demo, 15 min, 1 h, 24 h).
- **Admins cannot change their own role**, so nobody can lock out the last admin.
- **Deleting a group removes its grants** from every document.
- The **user and group directory** (names and roles) is visible to every signed-in user so they can share. It contains no document data.
- **Version numbers can have gaps** after a failed upload (v3, v5). History stays consistent.
- **HTTP semantics:** `404` for documents you cannot see (identical to a missing ID), `403` for a visible document
  where the action is not allowed, `410` for trashed documents and expired or revoked links.

### "View only" for temporary links: what we chose

The recipient gets the current version rendered in the page. PDFs go in an iframe with the toolbar hidden, CSV is shown as a
table and TXT as text. Content is held in memory only, served inline with `no-store`, and the right-click menu is
blocked. When the link expires (countdown corrected for server time) or is revoked (server re-check every 10 s), the
content is removed and a clear message is shown. Every request is re-validated on the server.
We **do not** claim this prevents copying. Screenshots, devtools or the browser's PDF viewer can always save a copy,
so "view only" means *no editing, sharing, browsing or new access after expiry*, not DRM.
See ARCHITECTURE.md §4.

## Demo

Screenshots from the Docker build (`http://localhost:8080`):

| # | Screen | |
|---|---|---|
| 1 | Login with demo accounts | ![login](docs/screenshots/01-login.png) |
| 2 | Admin's document list (search, type filter, role-based actions) | ![list](docs/screenshots/02-documents-list.png) |
| 3 | After uploading a PDF | ![upload](docs/screenshots/03-after-upload.png) |
| 4 | Trash (owner/admin view): who deleted, when, purge date, Restore / Delete forever | ![trash](docs/screenshots/04-trash-restore.png) |
| 5 | Admin: change roles (applies on the user's next action) | ![roles](docs/screenshots/05-admin-roles.png) |
| 6 | Validation: a file over 5 MB is rejected with a clear message | ![too large](docs/screenshots/06-upload-too-large.png) |
| 7 | Permanent delete asks for confirmation (owner/admin, trashed docs only) | ![confirm](docs/screenshots/07-delete-forever-confirm.png) |

<!-- TODO add: 06 share dialog (edit greyed out for editors), 07 version history,
     08 temporary link countdown, 09 "Link expired" screen, 10 grantee tombstone ("Deleted by …"),
     11 access restriction (Charlie cannot see Bob's file / David has no Upload button). -->

Recording: _link to be added_.

## Versions

Node 24 LTS · Express 5.3 · Mongoose 9.13 · MongoDB 8.0 · React 19 · Vite 8 · TypeScript 7 · nginx 1.30.
`npm audit` reports 0 vulnerabilities (see DECISIONS.md, "Dependency security upgrade").

> Upgrading an **old local volume** created with MongoDB 7: start `mongo:8.0` once and run
> `docker compose exec mongo mongosh --eval 'db.adminCommand({setFeatureCompatibilityVersion:"8.0",confirm:true})'`.
> A fresh `docker compose up --build` needs nothing.

## Known limitations

- No malware or antivirus scanning of uploads. Only the type and content checks are done.
- No Content-Security-Policy on the SPA itself. Downloads do get a `sandbox` CSP.
- No account lockout, only a per-IP rate limit on login.
- No pagination controls in the UI (the API supports `page`/`limit`; the UI shows the first 50).
- No per-user storage quotas.
- Rate limits and background jobs (purge and orphan sweep) run inside each API process. Running several copies would
  need Redis and a single scheduled job (ARCHITECTURE.md §9).
- No multi-document transactions: standalone Mongo, so consistency relies on ordering, compensation and the sweeper.
- View-only cannot be enforced against screenshots or devtools. An already-open link viewer may keep showing content for up to
  10 s after revocation (expiry itself is exact).
- Public demo through a tunnel (ngrok) uses a random public URL. Anyone with it can reach the login page and any
  temporary links shared. Cookies are not marked `Secure` unless `COOKIE_SECURE=true`.
- The CSV inspector service and the S3-compatible storage extras were not built.
- Demo screenshots or the recording must be captured and added by the candidate (`docs/screenshots/`).

## AI history

This project was built with Claude Code. The **complete conversation** (every prompt, response, follow-up and
debugging exchange) should be exported from Claude Code and submitted alongside this repo, with secrets and unrelated
conversations removed.
