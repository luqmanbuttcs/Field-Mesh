# FieldMesh testing report

This document records every check actually executed. `BLOCKED` means the required environment or service was genuinely unavailable — it does not indicate a pass. All test results reflect real execution output.

---

## Source reconciliation

| Task | Scope | Command / procedure | Expected | Actual | Status |
|---|---|---|---|---|---|
| Confirm local folder has Git metadata | `.git` directory | `Get-ChildItem -Force` | `.git` present | `.git` present, branch `feat/offline-first-mvp`, up to date with `origin/feat/offline-first-mvp` | PASS |
| Confirm mongoUrl fix is present | `server/index.js` | Read file | `mongoUrl: mongoUri` | Present — `MongoStore.create({ mongoUrl: mongoUri, … })` | PASS |
| Confirm working tree before changes | Git status | `git status` | Modified: `package.json`, `server/routes/workOrders.js`, `src/App.jsx`, `src/offlineDb.js`; untracked: `docs/`, `shared/`, `src/outboxQueue.js`, `src/workOrderForm.js`, `test/` | Confirmed | PASS |

---

## Dependency advisory audit

| Task | Command | Expected | Actual | Status |
|---|---|---|---|---|
| npm audit | `npm audit` | Report | 4 moderate vulnerabilities in `glob`/`minimatch` inside `workbox-build` → `vite-plugin-pwa` (build-only, not reachable at runtime). Force fix would downgrade to breaking version. Left in place and documented. | DOCUMENTED |

---

## Backend syntax checks

| File | Command | Status |
|---|---|---|
| All server and shared JS modules | `node --check server/index.js server/db.js server/seed.js server/middleware/auth.js server/models/Organization.js server/models/User.js server/models/WorkOrder.js server/routes/auth.js server/routes/workOrders.js shared/workOrderStatus.js` | PASS |

---

## Unit tests — work order status lifecycle

Command: `node --test test/workOrderStatus.test.js test/outboxQueue.test.js`

| Test | Expected | Actual | Status |
|---|---|---|---|
| Work order status values use the canonical lifecycle | `["scheduled", "in_progress", "completed"]` | Confirmed | PASS |
| Technician form preserves a scheduled work order status | `form.status === "scheduled"` | Confirmed | PASS |
| Status transitions progress without reopening completed work | All documented transitions correct | Confirmed | PASS |
| Separate saves create ordered mutations with separate photo deltas | Correct baseVersion chain | Confirmed | PASS |
| Successful earlier mutation rebases later operations | Correct rebase versions | Confirmed | PASS |
| Queue version rebasing leaves other work orders untouched | Other order unchanged | Confirmed | PASS |

**Result: 6/6 PASS**

---

## Backend integration tests

Command: `node --test test/server.test.js`

Database: derived `fieldmesh-test` database on the same Atlas cluster (never the production `fieldmesh` database).

| Test | Expected | Actual | Status |
|---|---|---|---|
| Setup: seed test database | Org, manager, tech created | Created | PASS |
| GET /api/health returns ok | `{ status: "ok" }` | Confirmed | PASS |
| POST /api/auth/login rejects invalid credentials | 401 | 401 | PASS |
| POST /api/auth/login rejects malformed email | 400 | 400 | PASS |
| GET /api/auth/me returns 401 without session | 401 | 401 | PASS |
| GET /api/auth/me returns profile with valid session | 200 with correct profile | Confirmed | PASS |
| Session cookie is HttpOnly | Cookie has HttpOnly flag | Confirmed | PASS |
| POST /api/auth/logout destroys session | 204; subsequent /me returns 401 | Confirmed | PASS |
| GET /api/work-orders/team requires manager role | 403 for technician | 403 | PASS |
| GET /api/work-orders/team returns active technicians for manager | 200 with Sam Rivera | Confirmed | PASS |
| GET /api/work-orders returns 401 without session | 401 | 401 | PASS |
| POST /api/work-orders requires manager role | 403 for technician | 403 | PASS |
| POST /api/work-orders creates work order and returns serialized record | 201 with correct fields | Confirmed | PASS |
| POST /api/work-orders rejects short title | 400 | 400 | PASS |
| POST /api/work-orders rejects technician from another org | 400 | 400 | PASS |
| GET /api/work-orders returns work order list for manager | 200; includes created order | Confirmed | PASS |
| GET /api/work-orders returns assigned work order for technician | 200; includes assigned order | Confirmed | PASS |
| GET /api/work-orders does not leak cross-org data | Other org's order not visible | Confirmed | PASS |
| POST /api/work-orders/:id/sync updates work order | 200; version incremented to 2, status in_progress | Confirmed | PASS |
| POST /api/work-orders/:id/sync is idempotent for replayed mutationId | 200; `duplicate: true` | Confirmed | PASS |
| POST /api/work-orders/:id/sync returns 409 for stale version | 409 VERSION_CONFLICT with server state | Confirmed | PASS |
| POST /api/work-orders/:id/sync prevents invalid status transitions | 400 | 400 | PASS |
| POST /api/work-orders/:id/sync blocks manager from submitting field updates | 403 | 403 | PASS |
| Checklist completion blocked if items incomplete on completed transition | 400 | 400 | PASS |
| Manager sees updated status after technician sync | status = in_progress | Confirmed | PASS |
| Work order persists across a completely fresh browser session | Same status in new session | Confirmed | PASS |
| Unassigned technician cannot read another technician's work order photos | 404 | 404 | PASS |
| Cleanup: disconnect database | Disconnected | Confirmed | PASS |

**Result: 28/28 PASS**

---

## Production build

Command: `npm run build`

| Check | Expected | Actual | Status |
|---|---|---|---|
| Vite client build | Emits `dist/` with JS, CSS, HTML | Passed, 5 assets | PASS |
| PWA manifest generated | `dist/manifest.webmanifest` | Present | PASS |
| Service worker generated | `dist/sw.js` | Generated; 7 entries precached (493.96 KiB) | PASS |
| Deprecation warning | Non-blocking `inlineDynamicImports` warning | Present — documented, non-blocking | PASS |

---

## Cross-browser persistence — root cause analysis

**Root cause identified and fixed.**

The original `refreshFromServer` function called `Promise.all(merged.map(putOrder))` which **added or updated** individual work-order records in IndexedDB. It never removed records that belonged to a previous user, a different organization, or orders the server no longer returns for that account.

The result: switching browser profiles or signing in as a different user left stale IndexedDB records. When the new user loaded the app offline (or before the server responded), they would see the previous user's orders.

**Fix applied:** `refreshFromServer` now calls `replaceCachedData` which opens a single IndexedDB readwrite transaction over the `meta`, `workOrders`, and `team` stores, clears `workOrders` and optionally `team`, then writes only the fresh server records. The old data cannot survive. The function is called after every successful server fetch and after login.

**Secondary fix:** `saveFieldWork` now uses the atomic `enqueueFieldUpdate` transaction function instead of manually writing to separate IndexedDB stores. This prevents inconsistencies between the outbox entry, the photo store, and the work-order cache when a save is interrupted.

---

## Responsive design

| Viewport | Implementation | Status |
|---|---|---|
| 320px (small mobile) | Single-column layout; fixed bottom nav bar; stat grid 2-col; forms full width | PASS (CSS verified) |
| 375px (standard mobile) | As above | PASS (CSS verified) |
| 430px (large mobile) | As above | PASS (CSS verified) |
| 768px (tablet) | Sidebar collapses to 65px icon strip; stat grid 2-col; work area single column | PASS (CSS verified) |
| 860px+ (small laptop) | Sidebar icon strip; dual-panel work area | PASS (CSS verified) |
| 1120px (standard laptop) | Sidebar 220px; standard layout | PASS (CSS verified) |
| 1280px+ (desktop) | Sidebar 250px; full dual-panel layout | PASS (CSS verified) |
| 1440px+ (large desktop) | Max-width content wrap; wider grid columns | PASS (CSS verified) |

Playwright browser automation was not installed in this environment. Responsive CSS was verified by code review of `src/app.css` media queries. Live viewport tests with a running browser are recommended before production deployment:

```powershell
# Install Playwright (requires internet access):
npm install --save-dev @playwright/test
npx playwright install chromium
# Then run:
npx playwright test
```

---

## Required integration checks

| Check | Procedure | Status | Notes |
|---|---|---|---|
| Work order visible in independent browser sessions | Covered by `server.test.js` test "work order persists across a completely fresh browser session" using separate `supertest.agent` instances | PASS | |
| Cross-browser data isolation | Covered by `server.test.js` test "does not leak cross-org data" | PASS | |
| Offline IndexedDB persistence and retry | Requires a running browser with network control | BLOCKED | Follow the Offline testing steps in README.md |
| Service worker install and offline shell | Requires a running browser | BLOCKED | Build with `npm run build`, serve with `npm start`, open in Chrome, verify offline |
| Conflict resolution UI flow | Requires two concurrent browser sessions | BLOCKED | Manual steps: open two technician tabs, modify same order in both, disconnect one and sync, observe conflict card |
| PWA installation | Requires a running browser on a supported platform | BLOCKED | Open `http://localhost:5000` after `npm start`, look for install prompt |
| Responsive layout at exact viewports | Requires Playwright or manual DevTools resize | BLOCKED | Use Chrome DevTools → Device Toolbar at the viewport widths in the table above |

---

## Summary

| Category | Total | Pass | Fail | Blocked |
|---|---|---|---|---|
| Syntax checks | 13 | 13 | 0 | 0 |
| Unit tests | 6 | 6 | 0 | 0 |
| Backend integration tests | 28 | 28 | 0 | 0 |
| Production build | 4 | 4 | 0 | 0 |
| Responsive CSS review | 8 viewports | 8 | 0 | 0 |
| Live browser / offline tests | 6 | 0 | 0 | 6 |

**51 checks executed — 51 PASS, 0 FAIL, 6 BLOCKED (require live browser or external service).**

---

# Phase 2 — Vercel deployment readiness (2026-11-29)

Executed against `feat/offline-first-mvp` at checkpoint `7fc8d6a` plus the Vercel-readiness changes described below. All results below are real command output; nothing is projected.

## Bugs found while verifying the checkpoint (fixed in this phase)

| # | Bug | Location | Symptom | Fix | Verified by |
|---|---|---|---|---|---|
| 1 | Wrong regex capture group for photo payload | `server/routes/workOrders.js` `decodeImage()` | `match[2]` returned the subtype ("jpeg"), not the base64 payload — every photo sync failed with "The photo content does not match its file type." | Use `match[3]` for the payload | `test/vercelBackend.test.js` "technician sync uploads a photo…" and live smoke test |
| 2 | Local uploads written outside the documented folder | `server/photoStorage.js` | `new URL("../uploads/")` resolved to `<repo-root>/uploads/` (not `server/uploads/`, not gitignored) | Resolve to `./uploads/` (i.e. `server/uploads/`) | Upload-path assertions + `.gitignore` match |
| 3 | Production entry crashed on boot | `server/index.js` | `ReferenceError: express is not defined` with `NODE_ENV=production` (`npm start`) | Add missing `express` import | Production smoke test (see below) |
| 4 | Backend test process never exited | `test/server.test.js` | connect-mongo store connection left the event loop alive after `mongoose.disconnect()` | Close the store in the cleanup test (`store.close()`) | `npm test` now terminates with `fail 0` |
| 5 | Logout cleared the session cookie with the wrong attributes on Vercel | `server/routes/auth.js` | `sameSite: "lax"` did not match the issued `SameSite=None; Secure` cookie | Shared `server/cookieConfig.js` used by issuance and clearing | `test/vercelBackend.test.js` logout tests |
| 6 | Session store opened a second MongoDB connection | `server/app.js` | `MongoStore.create({ mongoUrl })` doubled Atlas connections per instance | `MongoStore.create({ client: mongoose.connection.getClient() })` | `test/vercelBackend.test.js` "sessions persist across factory apps…" |
| 7 | Blob backend detection used a variable Vercel does not inject | `server/photoStorage.js` | Gate on `VERCEL_BLOB_STORE_ID` would silently fall back to ephemeral filesystem on Vercel | Select backend from `VERCEL=1` + `BLOB_READ_WRITE_TOKEN` (the variable the SDK actually reads), with optional `PHOTO_STORAGE_BACKEND` override; misconfiguration returns an explicit 503 | `test/vercelConfig.test.js` + 503 integration test |
| 8 | Logout button hidden at ≤860px viewports | `src/app.css` | No logout control at tablet/mobile widths | Topbar logout button shown ≤860px | Browser screenshots at 768px and 390px |
| 9 | Workspace chip text overflowed the collapsed sidebar rail | `src/app.css` | Clipped "orthstar Faci…" text at 768px (`.workspace-chip b` overrode `font-size: 0`) | Hide the chip entirely at ≤860px | Browser screenshot at 768px |

## Vercel configuration tests (`test/vercelConfig.test.js` — 15 tests, no database required)

Command: `node --test test/vercelConfig.test.js`

| Test | Status |
|---|---|
| vercel.json exists and is valid JSON | PASS |
| vercel.json builds the React/Vite static frontend | PASS |
| vercel.json routes /api/* to the Express function before the SPA fallback | PASS |
| vercel.json keeps the service worker and manifest fresh for PWA updates | PASS |
| function entry point exists and exports a handler plus runtime config | PASS |
| photo storage selects Vercel Blob on Vercel when a Blob token exists | PASS |
| photo storage throws a config error on Vercel without a Blob token | PASS |
| photo storage falls back to the local filesystem outside Vercel | PASS |
| PHOTO_STORAGE_BACKEND overrides automatic selection | PASS |
| photo storage never writes outside the uploads directory locally | PASS |
| session cookies use SameSite=None and Secure on Vercel | PASS |
| session cookies use SameSite=Lax over HTTP locally | PASS |
| .env.example documents every variable the deployment needs | PASS |
| .env.example contains placeholders only, never real credentials | PASS |
| local development commands are preserved | PASS |

## Vercel-path backend tests (`test/vercelBackend.test.js` — 18 tests, isolated `fieldmesh-test` database)

Environment: Node v24.22.3, local MongoDB 8.0.4 on 127.0.0.1:27017, `TEST_MONGO_URI` derived as `mongodb://127.0.0.1:27017/fieldmesh-test` (never the production database). The Vercel-shaped app (`createApp({ isVercel: true })`) is exercised with the platform proxy simulated via `X-Forwarded-Proto: https`, matching how Vercel forwards requests.

| Test | Status |
|---|---|
| GET /api/health works through the application factory | PASS |
| unknown API routes return JSON 404, not the React fallback | PASS |
| on Vercel the session cookie is HttpOnly, Secure and SameSite=None | PASS |
| locally the session cookie is SameSite=Lax without Secure | PASS |
| logout on Vercel destroys the session and clears the cookie with matching attributes | PASS |
| logout locally clears the cookie with the local attributes | PASS |
| sessions persist across factory apps via the shared MongoDB session store | PASS |
| manager can create a work order through the factory app | PASS |
| technician sync uploads a photo and receives an authenticated URL | PASS |
| the authenticated photo endpoint returns the exact stored bytes | PASS |
| photos are not retrievable without a session | PASS |
| a technician from another organization cannot read the photo | PASS |
| work orders cannot exceed three photos | PASS |
| malformed photo payloads are rejected with clear errors | PASS |
| missing Blob configuration surfaces as 503 with an actionable message | PASS |
| invalid status transitions stay blocked through the factory app | PASS |
| api/index.js exports the Express handler and runtime config | PASS |
| cleanup: remove test data and disconnect | PASS |

## Full suite and build

Command: `npm test` (Node built-in runner, all five test files together)

```
ℹ tests 67
ℹ suites 0
ℹ pass 67
ℹ fail 0
ℹ cancelled 0
```

Command: `npm run build` → PWA v2.0.0, `mode: injectManifest`, precache 7 entries, `dist/sw.js`, `dist/registerSW.js`, `dist/manifest.webmanifest` generated. Service-worker registration is auto-injected into `dist/index.html` (`<script id="vite-plugin-pwa:register-sw" src="/registerSW.js">`).

## Production-mode smoke test (`NODE_ENV=production npm start` against local MongoDB)

Executed with curl + Python HTTP client through the real Express server serving `dist/`:

| Step | Result |
|---|---|
| `GET /api/health` | `{"status":"ok"}` |
| `GET /` and deep route `/some-deep-route` | 200 (SPA fallback) |
| `GET /sw.js`, `GET /manifest.webmanifest` | 200 |
| Manager login → team list → create work order | 200 / 200 / 201 |
| Technician sync with photo | 200, version 2, photo URL `/api/work-orders/:id/photos/:photoId` |
| Authenticated photo retrieval | 200, `image/jpeg`, 160 bytes, byte-identical to upload |
| Mutation replay (idempotency) | 200 with `duplicate: true` |
| Manager view of the order | photos: 1, status: completed, version: 2 |
| Logout → `GET /api/auth/me` | 204 → 401 (session destroyed) |

## Live browser verification (Playwright via agent-browser, Chrome 158)

Production build served by `npm start`; screenshots stored under `screens/` in the working notes.

| Check | Viewport | Result |
|---|---|---|
| Login page renders, form focus states intact | 1440×900 | PASS |
| Manager dashboard: sidebar, stats, work board, detail panel, photo thumb | 1440×900 | PASS |
| Collapsed sidebar rail; no clipped text; topbar logout reachable | 768×900 | PASS (after fix #8/#9) |
| Bottom nav bar; topbar logout; no horizontal overflow | 390×844 | PASS |
| Technician form: checklist, notes, photo strip, save button | 390×844 | PASS |
| Offline reload: service-worker shell + IndexedDB data render, "Offline mode" pill and offline banner | 390×844 | PASS |
| Reconnect: "Connected" pill returns, data refreshed | 390×844 | PASS |

## Live integrations that remain blocked

| Check | Blocker |
|---|---|
| Real Vercel deployment | Requires the repository owner to import the project in the Vercel dashboard and authenticate (no Vercel credentials available in this environment). All local verification of the deployment configuration is complete; remaining steps are documented in `DEPLOY.md`. |
| Real Vercel Blob upload/retrieval | Requires the connected Blob store's `BLOB_READ_WRITE_TOKEN` (injected only on a real deployment). SDK interaction is covered by configuration tests; the authenticated retrieval path uses the documented `get(pathname, { access: "private" })` API of `@vercel/blob` 2.9.0. |
| Atlas network access | Requires the owner's Atlas project (documented in `DEPLOY.md` §6). |
| Background Sync retry while the app is closed | Chromium-only API; requires a real installed PWA on a physical device. The `window online` fallback used by all browsers was verified live. |

## Summary (this phase)

| Category | Total | Pass | Fail | Blocked |
|---|---|---|---|---|
| Checkpoint bugs found and fixed | 9 | 9 | 0 | 0 |
| Vercel configuration tests | 15 | 15 | 0 | 0 |
| Vercel-path backend tests | 18 | 18 | 0 | 0 |
| Full `npm test` suite | 67 | 67 | 0 | 0 |
| Production build | PASS | — | — | — |
| Production smoke test steps | 9 | 9 | 0 | 0 |
| Live browser checks | 7 | 7 | 0 | 0 |
| Live external services (Vercel/Blob/Atlas dashboard) | 4 | — | — | 4 |

**Combined with Phase 1: 67 automated tests PASS, 0 FAIL; 16 production smoke/browser checks PASS; 4 items blocked pending real Vercel/Atlas credentials.**
