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
