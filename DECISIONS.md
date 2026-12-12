# Decision notes

## Key technical decisions

| Decision | Why |
|---|---|
| **React + Express** over Next.js | One explicit middleware chain: every non-public router is mounted behind `authenticate`, which is easy to reason about and to test with Supertest. It also splits cleanly into containers. |
| **Server-side sessions** (opaque cookie, hashed in Mongo) over JWT | The user's role and groups are re-read on every request, so role and group changes apply on the *next action* with nothing to revoke. A JWT would carry stale claims until it expired. |
| **Grants embedded in `documents`** | They are few per document and always read with it. A multikey index on `grants.principalId` lets one query answer "what can X see", including for counts. |
| **Versions in their own collection** | History is unbounded. A unique `{documentId, versionNo}` index makes inconsistent history impossible at the database level. |
| **404, not 403, for invisible documents** | A guessed ID gets the same response as a missing one, so existence never leaks. 403 is used only when the document is already visible to that user. |
| **One policy module + one document loader** | `authz/policy.ts` (pure functions) and `authz/docAccess.ts` (`loadDocForActor`, `visibilityFilter`). Routes never query documents directly. |
| **Concurrency: file first, atomic `$inc`, unique index, forward-only pointer** | Each upload writes its own UUID file, gets a distinct number from `$inc`, and moves `currentVersionNo` forward only if it is higher (`$lt` guard). Nothing is overwritten and the highest number wins regardless of finishing order. |
| **No Mongo TTL index for trash** | TTL would delete the document row but leave version rows and files behind. A scheduled job purges document, links, versions, then files. |
| **No multi-document transactions** | They need a replica set. Ordering plus compensation plus an orphan sweeper with a 1 h grace period gives the same guarantees here. |
| **Hashed tokens** (sessions and share links) | A database leak cannot be replayed. A link token is shown exactly once. |
| **Multer only after authz** | Unauthorized callers cannot stream bytes to disk. The 5 MB cap is enforced while streaming. |
| **Extension + magic-byte checks** | The browser MIME type is ignored because it is trivially spoofed. PDFs must start with `%PDF-`. CSV/TXT must not contain NUL bytes. |
| **Downloads with `nosniff` + `sandbox` CSP + random storage keys** | HTML disguised as `.txt` cannot run, and filenames can never reach the filesystem path. |

## AI-generated code corrected or rejected

1. **Unstable `onError` callback in `DocumentPanel`.** The parent's error handler was a new function on every
   render. The tabs' `useCallback`/`useEffect` depended on it, so an error triggered a parent reload, which re-ran the tabs' load effect,
   which could fail again: a possible request loop. Caught on review before running the UI. Fixed with a callback
   stabilised through a ref (`web/src/components/DocumentPanel.tsx`).
2. **Smoke-test script bug (not an app bug).** The first curl smoke test extracted the document ID with a greedy
   `sed`, which grabbed the *owner's* user ID from the JSON. That produced false 404s. Caught by reading the output
   (the "doc" ID matched Bob's user ID). Fixed the extraction and re-ran: all flows passed.
3. **Mutation testing exposed how the tests depend on each other.** Removing the visibility filter made only **2** list and search
   tests fail, not the single-document ones, because `loadDocForActor` also rejects `effectiveAccess === 'none'`.
   We kept the double guard on purpose and documented it (ARCHITECTURE.md §3). Removing the viewer role cap was caught by
   the role-change tests.
4. **Rejected designs:** JWT sessions (stale roles), a TTL index for trash purge (leaves orphan files),
   trusting the browser-supplied MIME type (spoofable).
5. **Web build script:** the generated `tsc -b` (needs project references or composite settings) was replaced with
   `tsc --noEmit && vite build`.

### Candidate's own corrections

> _TODO (candidate): add the points where you questioned, rejected or changed what the AI produced, and why._

## How it was verified

- **161 automated tests** (`npm test`): role × action matrix, guessed IDs, 401 on every discovered secured route,
  upload validation, trash/restore/purge, links (expiry, revocation, scope, hashed storage), role changes in a
  live session, groups, 8 parallel version uploads, orphan sweeper.
- **Mutation tests:** removing the role cap and removing the visibility filter were each caught by failing tests;
  files restored afterwards.
- **Typecheck** of both packages and a **production build** of the SPA.
- **Docker:** `docker compose up --build` from scratch; Mongo healthy, API seeded, nginx serving on :8080.
- **curl smoke test through nginx:** 404 before sharing and 200 after, viewer upload 403, temporary link 200,
  SPA route `/s/:token` 200, link while trashed 410 `DOC_UNAVAILABLE`, restore brings the link back (200),
  6 MB upload 413 with a clear message.
- **Public test over ngrok (HTTPS → nginx → API):** health OK; SPA served; Bob uploaded (201); Charlie got 404 on Bob's doc; anonymous list 401; temporary link served content (200) then `LINK_REVOKED` (410) after early revocation; a 1-minute link disappeared from the active list after 65 s. Observed behind the tunnel: all clients share one IP for rate limiting (`trust proxy` = 1 hop) and the cookie lacks `Secure` unless `COOKIE_SECURE=true`.

## Independent review pass (second agent) — and how it was checked

A separate review agent audited the API against the brief and fixed four issues (all re-verified by
re-running the full suite: 161/161 pass, and by reading each diff):

1. `addVersion` failure after the version row was inserted removed the blob but left the row → now removes both.
2. Permanent delete racing an in-flight version upload could return 201 with an orphan row → now 409 `DOC_GONE` + cleanup (tested with a spy).
3. Grant upsert: a concurrent push of the same principal could drop the second request's level, and a share could be written to a just-trashed document → retry loop + `deletedAt:null` guard (410 if trashed).
4. Unshare ignored `principalType` → now matches type + id.

Behaviour change accepted: owners/admins may list and **end** temporary links while a document is in the trash (reduces exposure; creation still blocked).
Caveat recorded honestly: the agent's concurrent-share test does not discriminate (it would also have passed before fix 3); that fix is justified by reasoning, not by a failing test.

## Dependency security upgrade (security prioritised)

`npm audit` reported **7 vulnerabilities (6 critical)**. The one that mattered in production was the
**MongoDB Node.js driver inside mongoose 8** (SRV redirect, cross-user replies on timeout, OIDC token leak —
GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm, GHSA-c5cf-gf4q-92vj). The rest were dev/test-only
(`tinypool` RCE via prototype pollution and `@vitest/mocker` path traversal, both via vitest 3).

Action: upgraded every dependency to its latest major — mongoose 9.13 (driver 7.9.1), Express 5.3, multer 2.5,
express-rate-limit 8, dotenv 18, vitest 5, mongodb-memory-server 12, TypeScript 7, Vite 8, React 19 latest —
and the images to **node:24-alpine (LTS), nginx:1.30-alpine, mongo:8.0**.

Breakages found and fixed:
- TypeScript 7 removed `moduleResolution: node` → API now uses `module/moduleResolution: nodenext` (still CommonJS output).
- TypeScript 7 requires declarations for CSS side-effect imports → added `web/src/vite-env.d.ts`.
- `mongo:8` resolved to 8.3, which refuses data with featureCompatibilityVersion 7.0 (existing local volume).
  Pinned **mongo:8.0** (self-managed stable line, can open 7.0 data) and ran
  `setFeatureCompatibilityVersion: "8.0"` — data preserved. Fresh checkouts are unaffected.

Verified: `npm audit` → 0 vulnerabilities (repo, and `--omit=dev` inside the built API image); typecheck both
packages; 161/161 tests on the new versions; Docker rebuilt; smoke test (health, existing documents intact,
viewer upload 403, admin upload 201, ngrok reachable); runtime versions confirmed in containers
(Node 24.24, nginx 1.30.9, mongod 8.0.40, mongoose 9.13.4 / driver 7.9.1).
