# FieldMesh

FieldMesh is an offline-first field-operations platform built for facility-maintenance teams. A manager creates and assigns work orders; a technician can open them, work through the inspection checklist, add notes and photographs, and save updates without a network connection. When connectivity returns, all changes synchronise automatically.

## Features

- **Manager dashboard** — create work orders, assign technicians, monitor progress, review field notes and photographs
- **Technician workspace** — view assigned work, complete checklists, add notes and photo evidence, change work status
- **Offline-first** — the application shell caches on first visit; assignments and queued updates survive page reload and app restart without a connection
- **Synchronisation engine** — unique mutation IDs, server-side idempotency, ordered retry, duplicate prevention, and automatic recovery when connectivity returns
- **Conflict detection** — revision-based version tracking; stale updates are flagged and the technician can choose to keep their field work or accept the server state
- **Work-order lifecycle** — Scheduled → In Progress → Completed; invalid status regressions are blocked on both client and server
- **PWA** — installable on supported mobile and desktop browsers; runs standalone
- **Security** — bcrypt password hashing, HttpOnly session cookies, role-based API authorization, organization-level data isolation, login rate limiting, Helmet security headers, Zod input validation, file-type and file-size enforcement on uploads

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite 8, Workbox (PWA) |
| Backend | Node.js 24, Express 5 |
| Database | MongoDB (Atlas or local), Mongoose 9 |
| Sessions | express-session + connect-mongo |
| Local storage | IndexedDB (browser) |
| Validation | Zod |
| Security | bcryptjs, helmet, express-rate-limit |
| Testing | Node.js built-in test runner, supertest |

## Project structure

```
Field-Mesh/
├── api/
│   └── index.js          — Vercel Function entry point (Express handler)
├── server/
│   ├── index.js          — Local/traditional hosting entry point
│   ├── app.js            — Express application factory (shared by both entry points)
│   ├── cookieConfig.js   — Session cookie attributes per environment
│   ├── db.js             — Mongoose connection helper
│   ├── photoStorage.js   — Photo storage abstraction (Vercel Blob / local filesystem)
│   ├── seed.js           — Demo organization and account seed
│   ├── middleware/
│   │   └── auth.js       — requireAuth / requireManager middleware
│   ├── models/
│   │   ├── Organization.js
│   │   ├── User.js
│   │   └── WorkOrder.js
│   ├── routes/
│   │   ├── auth.js       — login, me, logout
│   │   └── workOrders.js — CRUD and sync routes
│   └── uploads/          — Local photo storage (development only)
├── shared/
│   └── workOrderStatus.js — Canonical status values and transition rules
├── src/
│   ├── App.jsx           — Single-page application
│   ├── api.js            — Fetch wrapper for all API calls
│   ├── app.css           — Responsive stylesheet
│   ├── main.jsx          — React entry point
│   ├── offlineDb.js      — IndexedDB helpers and atomic transactions
│   ├── outboxQueue.js    — Outbox entry creation and version rebasing
│   ├── sw.js             — Service worker (Workbox, injectManifest)
│   └── workOrderForm.js  — Technician form initialisation
├── test/
│   ├── server.test.js    — Backend integration tests (supertest)
│   ├── vercelBackend.test.js   — Application factory / Vercel-path integration tests
│   ├── vercelConfig.test.js    — Deployment configuration tests
│   ├── workOrderStatus.test.js — Status lifecycle unit tests
│   └── outboxQueue.test.js     — Outbox queue unit tests
├── docs/
│   ├── TESTING_REPORT.md — Detailed test log
│   ├── MVP-spec.md       — Product specification
│   └── capability-map.md — Capability mapping
├── public/
│   └── fieldmesh.svg     — Application icon
├── DEPLOY.md             — Step-by-step Vercel deployment guide
├── vercel.json           — Vercel build, routing and header configuration
├── .env.example          — Environment variable template
├── index.html
├── package.json
└── vite.config.js
```

## Prerequisites

- **Node.js** 20 or newer (tested on v24.21.0)
- **npm** 10 or newer (tested on v11.19.0)
- **MongoDB** — MongoDB Atlas free tier (M0) or a local MongoDB instance

## Installation

```powershell
npm install
```

## Environment configuration

Copy `.env.example` to `.env` and fill in the values. Never commit `.env`.

```powershell
Copy-Item .env.example .env
```

| Variable | Description |
|---|---|
| `NODE_ENV` | `development` or `production` |
| `PORT` | API port (default `5000`) |
| `MONGO_URI` | Full MongoDB connection string including database name |
| `SESSION_SECRET` | Random string of at least 32 characters |
| `SESSION_MAX_AGE_HOURS` | Session lifetime in hours (default `8`) |
| `ORGANIZATION_NAME` | Display name for the demo organization |
| `SEED_MANAGER_EMAIL` | Email address for the demo manager account |
| `SEED_MANAGER_PASSWORD` | Password for the demo manager (at least 12 characters) |
| `SEED_TECH_EMAIL` | Email address for the demo technician account |
| `SEED_TECH_PASSWORD` | Password for the demo technician (at least 12 characters) |

Generate a session secret with PowerShell:

```powershell
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(48).toString('base64url'))"
```

## MongoDB Atlas connection

1. Create a free M0 cluster at [cloud.mongodb.com](https://cloud.mongodb.com).
2. Add a database user with read/write access.
3. Allow your IP address (or `0.0.0.0/0` for development) in Network Access.
4. Copy the connection string from **Connect → Drivers** and set it as `MONGO_URI` in `.env`. Include the database name in the URI, for example:
   ```
   mongodb+srv://username:password@cluster.mongodb.net/fieldmesh?retryWrites=true&w=majority
   ```

## Database seeding

Seed the demo organization and two accounts:

```powershell
npm run seed
```

The seed script is idempotent — running it again will not create duplicate users or organizations. It will print confirmation when complete:

```
Seeded manager manager@fieldmesh.local and technician tech@fieldmesh.local for Northstar Facilities.
```

## Development startup

Start both the Express API and the Vite development server simultaneously:

```powershell
npm run dev
```

- Vite client: `http://localhost:5173`
- API: `http://localhost:5000`

Vite proxies `/api` requests to the Express server automatically.

To start only the server or only the client:

```powershell
npm run dev:server
npm run dev:client
```

## Production build and startup

```powershell
npm run build
$env:NODE_ENV = "production"
npm start
```

The production server serves the compiled React application from `dist/` and the API from the same port (`5000` by default). Open `http://localhost:5000`.

**Note:** The service worker requires HTTPS in production (except on `localhost`). For a public deployment, use the built-in Vercel pipeline instead of a custom reverse proxy — see **[DEPLOY.md](DEPLOY.md)**.

## Deploying to Vercel

FieldMesh deploys to Vercel as a static Vite frontend plus a single Express serverless function:

- `vercel.json` builds the frontend (`npm run build` → `dist/`) and rewrites `/api/*` to the `api/index.js` function before any SPA fallback applies.
- Photographs are stored in a private Vercel Blob store (OIDC-connected stores inject `BLOB_STORE_ID` with Vercel-managed authentication; legacy stores inject `BLOB_READ_WRITE_TOKEN` — both are recognized automatically when a store is connected) and served only through the authenticated photo endpoint.
- MongoDB Atlas network access, environment variables, Blob wiring and post-deployment test plans are documented step by step in **[DEPLOY.md](DEPLOY.md)**.

All local commands keep working unchanged.

## Demo accounts

After seeding, sign in with the credentials you configured in `.env`:

| Role | Email | Notes |
|---|---|---|
| Manager | `SEED_MANAGER_EMAIL` value | Full dashboard, work order creation |
| Technician | `SEED_TECH_EMAIL` value | Field workspace, assigned orders only |

## PWA installation

1. Open the application in Chrome, Edge, or another supported browser.
2. The browser will offer an **Install** prompt in the address bar or a system prompt.
3. Accept to install FieldMesh as a standalone application.
4. On mobile, use **Add to Home Screen** in the browser menu.

The service worker installs during the first connected visit and caches the application shell and static assets. After installation, the application will open offline.

## Offline testing

1. Sign in as a technician while connected to the internet.
2. Open the assigned work order and check that it loads.
3. In Chrome DevTools → Network, select **Offline** (or disconnect your network adapter).
4. Reload the page. The application should reopen from the service worker cache.
5. Update the checklist, change the status, add a field note, and optionally attach a photograph.
6. Press **Save offline update**. The update is stored in IndexedDB with `syncState: pending`.
7. Reload while still offline. The pending update and checklist changes should still be visible.
8. Restore the network connection. The application detects online status and syncs automatically.
9. Refresh the manager's browser. The updated status and notes should now be visible.

## Synchronisation behaviour

- Each saved field update is assigned a unique `mutationId` and stored in the IndexedDB **outbox**.
- When online, the client sends queued mutations to `POST /api/work-orders/:id/sync` in creation order.
- The server checks the mutation's `baseVersion` against the current document version. If they match, the update is applied and the version is incremented.
- Duplicate `mutationId` values are ignored (idempotent).
- Successfully synced mutations are removed from the outbox.
- Photo blobs are stored in IndexedDB until synced, then deleted locally after server confirmation.

## Conflict resolution

A conflict arises when:

1. Device A downloads version N of a work order and goes offline.
2. Device B updates the same order online; the server advances it to version N+1.
3. Device A reconnects and tries to sync based on version N.

The server returns HTTP 409 with `code: VERSION_CONFLICT` and the current server state. FieldMesh displays a conflict card in the technician workspace. The technician can:

- **Use server** — discard the local update and accept the server state.
- **Keep my field work** — rebase the local update against the latest server version and retry the sync.

No conflicting data is silently discarded.

## Running tests

Unit and backend integration tests:

```powershell
# Unit tests only (no network required)
node --test test/workOrderStatus.test.js test/outboxQueue.test.js

# Backend integration tests (requires MONGO_URI in .env)
node --test test/server.test.js

# All tests
npm test
```

The integration tests use a separate `fieldmesh-test` database derived from your `MONGO_URI`. They never modify the production database.

## Troubleshooting

**Server fails to start with "MONGO_URI is required"**
Set `MONGO_URI` in your `.env` file and ensure dotenv loads it.

**Server fails to start with "Set SESSION_SECRET"**
Generate a random secret of at least 32 characters and set it in `.env`.

**Work orders do not appear after refresh**
Ensure `NODE_ENV` is set correctly. In development, the client runs on port 5173 and proxies API calls to port 5000; in production, both are served from port 5000. If you have leftover IndexedDB data from a different account or session, signing out and signing back in will clear local storage and fetch fresh server data.

**Service worker not activating**
Run `npm run build` before testing production mode. The service worker is generated by Vite + Workbox during the build and is not available in development.

**npm audit reports vulnerabilities**
The four reported moderate vulnerabilities are in `glob` and `minimatch` within `workbox-build`, a build-time-only dependency. They are not reachable at runtime. The only available automated fix downgrades `vite-plugin-pwa` to a breaking version. These can be safely ignored until `vite-plugin-pwa` releases an updated dependency chain.

**Photographs are lost after server restart**
Uploaded photographs are stored in `server/uploads/`. This directory is excluded from Git. For a production deployment, mount this directory on persistent storage or configure an object storage service (e.g. S3) and update the upload and retrieval routes accordingly.
