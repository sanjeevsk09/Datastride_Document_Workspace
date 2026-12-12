# ARCHITECTURE — Secure Document Workspace

> A short v0 of this file (the "decisions taken up-front") was written before any code; it was
> expanded into this version while building. Code references are relative to the repo root.

## 1. Main parts and request flow

```mermaid
flowchart LR
  B[Browser<br/>React SPA] -- "HTTPS, cookie sid (httpOnly, SameSite=Strict)" --> N[nginx<br/>static SPA + /api proxy]
  A2[Anonymous browser<br/>/s/:token] --> N
  N -- /api/* --> E[Express API]
  subgraph E [Express API · Node/TypeScript]
    direction TB
    R1[/api/auth · /api/public<br/>no session/] 
    G[authenticate<br/>session → user + groups<br/>read fresh from DB]
    R2[/api/documents · /api/directory · /api/admin/]
    P[authz/policy.ts<br/>pure decision functions]
    L[authz/docAccess.ts<br/>loadDocForActor + visibilityFilter]
    S[services/documents.ts<br/>create · version · trash · purge]
    ST[storage.ts<br/>BlobStorage interface]
    J[jobs.ts<br/>purge after 7 days · orphan sweep]
    G --> R2 --> L --> P
    R2 --> S --> ST
  end
  E <--> M[(MongoDB<br/>users · sessions · groups · documents · versions · shareLinks · audits)]
  ST <--> F[(Local disk<br/>storage/objects/&lt;uuid&gt;)]
  J --> M
  J --> F
```

**Download, end to end:** the browser sends `GET /api/documents/:id/download` with its session cookie →
nginx proxies it to Express → `authenticate` hashes the cookie, finds the session, then loads the
user **and their current groups** → the route calls `loadDocForActor(actor, id)`, which runs a single
query `{_id: id, ...visibilityFilter(actor)}`. If that returns nothing, the answer is 404 → `effectiveAccess` and
`permissionsFor` decide whether `canView` holds → the route looks up the version row for
`currentVersionNo` → `storage.open(storageKey)` streams the file back with `Content-Disposition`,
`Cache-Control: no-store`, `nosniff` and a `sandbox` CSP → nginx → browser.

Uploads take the same path. `multer` only starts reading the body **after** authentication and
authorization, streams it to a temp file under a random name, and cuts it off at 5 MB.

## 2. Data model

| Collection | Holds | Why this shape |
|---|---|---|
| `users` | username, name, bcrypt hash, `role` | Role is one field, read on every request. |
| `sessions` | SHA-256(token), userId, expiresAt (TTL index) | Stolen DB rows cannot be replayed as cookies; logout or deletion is instant. |
| `groups` | name, `memberIds[]` (indexed) | "Which groups is X in?" is one indexed query per request. |
| `documents` | filename, type, ownerId, size, `versionCounter`, `currentVersionNo`, `grants[]`, `deletedAt`, `deletedBy`, timestamps | Grants are **embedded**: they are few per document, always needed together with the document, and can be matched in the same query as visibility. |
| `versions` | documentId, versionNo, storageKey, originalName, size, mime, uploadedBy, createdAt | Separate because the history is unbounded. A **unique index `{documentId, versionNo}`** enforces consistent history. |
| `shareLinks` | SHA-256(token), documentId, createdBy, expiresAt, revokedAt | The raw token is shown once and never stored. |
| `audits` | at, actor, action, documentId, details | Admin activity log (optional extra). |

File bytes live on disk under random UUID keys (`storage/objects/<uuid>`). Keys are never derived from
user input, so path traversal is impossible. Mongo holds only the metadata.

**Finding what a person may see:** one filter built in one place (`visibilityFilter`):
`admin → {}`; otherwise `{$or: [{ownerId: me}, {"grants.principalId": {$in: [me, ...myGroupIds]}}]}`.
Lists, search (`filename` regex with special characters escaped), the type filter, **counts**, and single-document fetches all
start from this filter, so they can never disagree. That is why invisible documents don't show up in counts.
It stays fast because of two indexes: `{ownerId, deletedAt, updatedAt}` and the multikey
`{"grants.principalId", deletedAt}`. Each `$or` branch is an index scan bounded by what the user can see,
not by the total number of documents. Results are paginated (`limit ≤ 100`). At very large scale the
unanchored filename regex would move to a text or Atlas Search index (see §10).

## 3. Deciding every request

- **One policy, pure functions:** `api/src/authz/policy.ts`.
  `effectiveAccess(actor, doc)` returns `admin | owner | edit | view | none`. It takes the most generous
  of owner, direct grant and group grants, **then applies the role cap**: a viewer is capped at
  `view`, even on a document they own or hold an edit grant for. `permissionsFor(access, doc)` turns that
  into `canView / canUploadVersion / canShare / canGrantEdit / canDelete / canRestore / canPurge /
  canManageLinks`, taking trash state into account.
- **Routes cannot forget it:**
  1. Every router except `/api/auth` and `/api/public` is mounted on a `secured` router whose first
     middleware is `authenticate` (`app.ts`). A test enumerates every registered route and asserts
     401 without a session, so a new route that slipped past the gate would fail CI.
  2. Document routes can only obtain documents through `loadDocForActor()` or the
     `visibilityFilter()` list query. A document the caller cannot see is a **404 with the same body as a
     random id**. They can't tell "forbidden" apart from "missing".
  3. Each handler states the permission it needs (`requirePerm(ctx, 'canShare')`) before doing any work.
  4. The same permission object is sent to the UI, which only *hides* buttons. The server
     re-checks everything.
- **Defense in depth:** a mutation test (removing the visibility filter) showed that single-document routes
  were still protected by `effectiveAccess` returning `none`, and the list tests caught the leak.

## 4. Life of a temporary link

1. **Create:** the owner or an admin picks a duration (1 min demo, 15 min, 1 h, 24 h; the server accepts 1 min to 7 days).
   The server generates 32 random bytes (base64url), stores **only the SHA-256 hash** with `expiresAt`, and
   returns `/s/<token>` once.
2. **Use:** `/s/<token>` is a standalone page with no app shell. It calls `GET /api/public/links/:token`
   (metadata plus server time) and `GET …/content` (inline bytes). Every call re-checks: the link exists,
   is not revoked, has not expired, and the document exists and is **not in the trash**. The recipient can
   view only the **current** version of that one document. No public route lists, edits, shares or
   touches anything else, and the token is not a session.
3. **Expiry while viewing:** the content is held in memory only (a blob URL or a string). A countdown corrected for
   clock skew with the server's time removes the content and shows **"Link expired"** at the exact second. Even if
   the client were tampered with, any further request returns `410 LINK_EXPIRED`.
4. **Ending early:** the owner or an admin sees the active links (not expired, not revoked) and can end one. The viewer
   polls every 10 s, so a revoked or trashed link disappears within 10 s, and immediately for any new request.
5. **What we accept:** "view only" cannot be fully enforced in a browser. Someone who can see a
   document can screenshot it, save the in-memory copy with devtools, or use the PDF viewer's own controls.
   We hide the PDF toolbar, block the context menu, send `no-store` and serve inline, which deters
   casual saving. We **do not** claim DRM. We also accept up to a 10 s revocation lag for an already-open page,
   and that a forwarded link works for whoever holds it until it expires (it is a bearer token). Mitigations:
   short lifetimes, early revocation, rate limiting, `Referrer-Policy: no-referrer`, and an audit entry for every view.

## 5. Life of a deleted document

- **Trash** (`DELETE /documents/:id`, owner or admin only) sets `deletedAt` and `deletedBy` and touches nothing
  else. Grants, version rows, files and links all stay. People who had access through grants (direct or group)
  see a **tombstone**: name, who deleted it, when. They get `410` on content. Owner and admin can still view
  and download every version, and can restore or purge. No new versions, shares or links are allowed while it is trashed.
  Temporary links stop working (`DOC_UNAVAILABLE`).
- **Restore** clears the two fields. Versions, sharing and unexpired links come back exactly as they were.
- **Permanent delete** (manual, or `jobs.ts` once `deletedAt` is older than 7 days, checked hourly)
  first deletes the document row (it vanishes everywhere at once), then the links, then the version rows, then the files.
  A Mongo TTL index was rejected for this: it would drop the row but leave the versions and files behind.

## 6. Role and group changes for signed-in users

There are no claims in the cookie. `authenticate` re-reads the user's **role** and **group memberships**
from Mongo on every request, so the **next action** after an admin's change uses the new rights. Nothing has to be
revoked. The UI also refreshes `/auth/me` on window focus, every 30 s, and after any refused action,
so buttons catch up. The server never depends on that. Removing someone from a group removes the access it
gave on their next request, while access granted directly stays. Deleting a group also removes its grants.
Admins cannot change their own role, which prevents locking everyone out.

## 7. Failure part-way through

| Operation | Order | If it dies between steps |
|---|---|---|
| Upload | temp file → validate → `rename` to `objects/<uuid>` → insert document → insert version 1 | Errors are compensated in code (delete document row and file). On a crash, the sweeper removes files with no version row after a 1 h grace period, plus stale temp files. |
| New version | file stored → `$inc versionCounter` → insert version → move `currentVersionNo` forward (`$lt` guard) | A failed insert deletes the file. A crash leaves at most a gap in numbering (v3, v5) or an unreferenced file. History is never inconsistent. |
| Simultaneous versions | each upload writes its own UUID file, and the atomic `$inc` hands out distinct numbers | The unique index rejects duplicates. The pointer only moves forward, so the highest number wins whatever the finishing order. Tested with 8 parallel uploads. |
| Permanent delete | document → links → versions → files | Leftover version rows, links and files for a missing document are removed by the sweeper. A visible document never loses its files. |

Multi-document transactions were not used because they need a replica set, and the ordering and compensation above
are enough. On Atlas or a replica set, the document and version inserts would go in one transaction.

## 8. Running on AWS

- **Files:** a private S3 bucket (block public access, SSE-KMS, versioning, lifecycle rule for
  temp uploads). `BlobStorage` gets an S3 implementation. Downloads use short-lived (60 s) **pre-signed GET URLs**
  issued only *after* the same authorization check, or a stream through the API for link viewers.
- **Data:** MongoDB Atlas (VPC peering / PrivateLink) or Amazon DocumentDB, with backups.
- **App:** container images in ECR, running on ECS Fargate behind an ALB with an ACM certificate (HTTPS, `COOKIE_SECURE=true`). The SPA
  is served from S3 + CloudFront, with `/api/*` routed to the ALB.
- **Secrets:** Secrets Manager / SSM Parameter Store injected as ECS task secrets. The task's IAM role is
  scoped to the bucket and KMS key. Nothing goes in images or the repo.
- **Jobs:** the purge and sweep jobs run as an EventBridge-scheduled ECS task instead of inside every web task.
- **Deploy:** GitHub Actions runs typecheck and tests, builds the images, pushes to ECR, then does a rolling ECS deploy. WAF and
  rate limits sit on the ALB, and logs and metrics go to CloudWatch.

## 9. Several copies behind a load balancer

| Breaks | Fix |
|---|---|
| Local-disk files are only on the instance that received the upload | Shared object storage (S3, or MinIO locally). The interface already exists. |
| `express-rate-limit` counters are per process | Redis-backed store, or WAF rate rules. |
| Purge/sweep jobs run in every copy (harmless but wasteful, and the sweeper could race in-flight uploads elsewhere) | A single scheduled job, or a Mongo lease lock. The 1 h grace period already protects in-flight uploads. |
| Sessions | Already stored in Mongo, so no sticky sessions are needed. |
| Role and group freshness | Already read from the DB per request. If a cache is added later, invalidate it on change through pub/sub. |

## 10. Left out deliberately / next

Left out: registration, password reset and SSO (out of scope); CSRF tokens (SameSite=Strict on a single origin covers this
here); antivirus scanning; full-text search; ownership transfer; renaming documents; pagination controls in the UI
(the API supports them); a CSV inspection service; S3/MinIO storage.
Next: MinIO-backed `BlobStorage`; a replica set with transactions; an Atlas Search or text index; scanning uploads for
malware; ownership transfer when a user is demoted or removed; per-document audit view for owners; e2e tests with Playwright.

## Threat model

1. **Guessing or enumerating document IDs** → visibility is scoped in the query, and a uniform 404 is returned. Tested with random, malformed and other users' IDs. *Defended.*
2. **Privilege escalation** (a viewer writing, an editor granting edit, edit given to a viewer, a demoted user keeping rights) → role cap in one policy, role read per request. Covered by the test matrix. *Defended.*
3. **Leaks through search or counts** → the same visibility filter is used for counts and lists, and search input is regex-escaped. *Defended.*
4. **Malicious uploads** (wrong type, oversized, HTML or script disguised as .txt, path-traversal filenames) → extension plus magic-byte checks, a 5 MB streaming cap, random storage keys, cleaned filenames, `nosniff` and a `sandbox` CSP on downloads. *Defended.* **Malware inside a valid PDF is not scanned:** this would need ClamAV or a vendor service, so it was left out for time.
5. **Session theft or CSRF** → httpOnly, SameSite=Strict cookie, hashed session tokens, `Secure` flag in production. XSS is limited by React escaping. *Mostly defended.* There is no CSP on the SPA itself yet.
6. **Brute-force login** → per-IP rate limit and a dummy hash so timing doesn't reveal which usernames exist. *Partly defended.* There is no account lockout.
7. **Link token leakage** (forwarding, Referer, logs) → short lifetimes, revocation, hashed storage, `no-referrer`. *Accepted:* a forwarded link works until it expires, because it is a bearer token by design.
8. **"View only" bypass** (screenshots, devtools) → *accepted and documented.* This cannot be enforced in a browser.
9. **Disk exhaustion by a legitimate editor uploading many 5 MB files** → *not handled.* Quotas would be next.
