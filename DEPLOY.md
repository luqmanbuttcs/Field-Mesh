# FieldMesh — Vercel Deployment Guide

This guide takes the `main` branch from GitHub to a public HTTPS deployment with MongoDB Atlas and Vercel Blob photo storage. Nothing here is hypothetical configuration: every setting matches the code in this repository (`vercel.json`, `api/index.js`, `server/app.js`, `server/photoStorage.js`, `.env.example`).

## Architecture on Vercel

| Piece | Where it runs |
|---|---|
| React/Vite PWA (manager + technician UI) | Vercel CDN, static output of `npm run build` in `dist/` |
| Express API (auth, work orders, sync, photos) | Single Node.js function from `api/index.js`, served at `/api` |
| `/api/*` routing | `vercel.json` rewrite `/api/(.*)` → `/api` (declared **before** the SPA fallback, so API requests never fall into the React fallback) |
| Sessions | `express-session` + `connect-mongo`, reusing the function's shared Mongoose connection pool |
| Photos | Vercel Blob store, private access, served only through `GET /api/work-orders/:id/photos/:photoId` |
| Local development | unchanged: `npm run dev`, `npm start`, `npm run build`, `npm test`, `npm run seed` |

## 1. Connect the GitHub repository to Vercel

1. Go to [vercel.com/new](https://vercel.com/new) and sign in.
2. Click **Import Git Repository** and choose `luqmanbuttcs/Field-Mesh` (authorize the GitHub app if asked).
3. Do **not** click Deploy yet — environment variables and the Blob store come first.

## 2. Select the deployment branch

1. In the imported project, open **Settings → Git**.
2. Under **Production Branch**, select `main`.
3. Leave "Deploy Hooks" and every-branch previews as you prefer; previews are safe because each deployment gets the same environment variables.

## 3. Build settings

`vercel.json` in the repository root already pins everything, so the dashboard should show:

| Setting | Value |
|---|---|
| Framework preset | Vite |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Output directory | `dist` |
| Function | `api/index.js`, `maxDuration: 10` (exported in code) |

No overrides are needed in the dashboard.

## 4. Create and connect the Vercel Blob store

1. In the project, open the **Storage** tab → **Create Database** → **Blob**.
2. Name it `fieldmesh-photos`, pick the region closest to your field teams.
3. **Choose the PRIVATE access option** if the creation flow offers an access choice. This is required, not cosmetic: the application uploads every photo with `access: "private"` (see `server/photoStorage.js`), and `retrievePhoto` reads blobs back with private access through the authenticated endpoint `GET /api/work-orders/:id/photos/:photoId`. Field photos must never be reachable through a public or guessable blob URL — a public-access store would bypass the session check entirely. After creating the store you can confirm in **Storage → fieldmesh-photos** that it is private.
4. Click **Connect Store** to this project and select all environments (Production, Preview, Development).

Connecting the store injects the Blob credentials automatically at deploy time — either `BLOB_STORE_ID` plus a Vercel-managed OIDC token (Vercel's current default for newly connected stores) or the legacy static `BLOB_READ_WRITE_TOKEN`. The `@vercel/blob` SDK resolves both shapes automatically (see `server/photoStorage.js`). Do not define either variable manually in the dashboard.

`server/photoStorage.js` selects the backend automatically:

- On Vercel (`VERCEL=1`, injected by the platform) with a connected Blob store present (`BLOB_STORE_ID` for OIDC stores, or `BLOB_READ_WRITE_TOKEN` for legacy stores) → **Vercel Blob**, private access.
- Everywhere else → local `server/uploads/` filesystem (development, unchanged).

If the project runs on Vercel without any connected Blob store, photo sync fails fast with a clear `PhotoStorageConfigError` (HTTP 503) naming both credential variables — it never silently falls back to the ephemeral serverless filesystem.

Optional `PHOTO_STORAGE_BACKEND` (`vercel-blob` | `filesystem`) overrides the automatic choice; see `.env.example`.

## 5. Production environment variables

Open **Settings → Environment Variables** (Production) and add:

| Variable | Value | Notes |
|---|---|---|
| `MONGO_URI` | `mongodb+srv://USER:PASSWORD@CLUSTER.mongodb.net/fieldmesh?retryWrites=true&w=majority` | Keep the database name (`/fieldmesh`) in the path. |
| `SESSION_SECRET` | random 32+ character string | Generate with `node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(48).toString('base64url'))"`. Never reuse a local secret. |
| `SESSION_MAX_AGE_HOURS` | `8` | Optional; defaults to 8, allowed range 1–24. |
| `BLOB_STORE_ID`, `BLOB_READ_WRITE_TOKEN` | *(do not set)* | Supplied automatically by Vercel once the Blob store is connected: OIDC stores inject `BLOB_STORE_ID` (+ managed OIDC token), legacy stores inject `BLOB_READ_WRITE_TOKEN`. |
| `VERCEL`, `NODE_ENV` | *(do not set)* | Supplied automatically by Vercel. |

The `ORGANIZATION_NAME` / `SEED_*` variables are only needed for `npm run seed` locally; on Vercel you bring your own data through your own seeded accounts (run the seed against the Atlas database from your machine before going live, see step 8).

Never commit `.env` or paste secrets into the repo. `.gitignore` already excludes `.env` and `server/uploads/`.

## 6. Configure MongoDB Atlas network access

Vercel Functions are a serverless platform: their egress IPs are dynamic and **not** a fixed range you can allow-list (per-function static egress requires Vercel Secure Compute on Enterprise). For a standard deployment:

1. Atlas dashboard → your cluster → **Network Access**.
2. Add entry `0.0.0.0/0` (allow access from anywhere). This is what Vercel officially recommends for Atlas M0/M2/M5 deployments.
3. Compensate for the open listener with strong credentials: a dedicated database user with a long unique password, scoped to the `fieldmesh` database only (Database Access → Add New Database User → **Built-in Role: readWrite on `fieldmesh`**).
4. Keep `MONGO_URI` only in Vercel's encrypted environment variables — never in the repository, never in client code. Rotate the password if it ever appears in a log or a share.
5. Optional hardening: set Atlas → Database Access so this user can only read/write the `fieldmesh` database, and enable Atlas auditing if your plan supports it.

The connection is authenticated TLS (`mongodb+srv`), sessions are stored server-side in MongoDB (the browser only holds an opaque signed cookie), and no database credential ever reaches the client.

### Understand the risk you are accepting with `0.0.0.0/0`

Broad IP allow-listing is a deliberate trade-off, and it is worth being honest about what it means:

- **The cluster's listener becomes reachable from the entire internet.** Anyone who discovers the cluster host (SRV hostnames are public via DNS) can attempt to authenticate. Your MongoDB version's network-facing code, not just your application, is now exposed to scanners.
- **All network-level defense is gone.** With an allow-list, a leaked `MONGO_URI` (accidental commit, log line, screenshot) is immediately exploitable from anywhere. Without one, the attacker also needs a network path — that second lock is what you are giving up.
- **Credential attacks become the only gate.** Brute-force and credential-stuffing attempts against your database user are the sole remaining barrier, so password quality and rotation stop being optional.

Mitigations already required by this guide: a unique 20+ character password for a user that can only touch the `fieldmesh` database, TLS-only transport, and credentials stored exclusively in Vercel's encrypted environment variables. If your organization needs tighter control, the options are: Vercel Secure Compute (Enterprise) for static egress IPs that Atlas can allow-list, running the API on infrastructure with fixed egress, or a TCP proxy with a static IP in front of Atlas. For a small field team on Atlas M0/M2/M5, `0.0.0.0/0` plus the mitigations above is the accepted industry practice — but treat the database user's password as the sensitive asset it now is.

## 7. Deploy FieldMesh

1. Click **Deploy** in the Vercel project (or push any commit to `main`).
2. Watch the build log: `npm ci` → `vite build` (generates `dist/`, service worker `sw.js`, `manifest.webmanifest`) → function bundling for `api/index.js`.
3. When it finishes, Vercel shows a URL like `https://field-mesh-<team>.vercel.app`. All further pushes to the branch trigger automatic production deployments.

## 8. Seed production accounts (once)

From a machine with the repository cloned:

```bash
cp .env.example .env
# Fill .env: MONGO_URI (Atlas, /fieldmesh), SEED_MANAGER_EMAIL, SEED_MANAGER_PASSWORD (12+ chars),
# SEED_TECH_EMAIL, SEED_TECH_PASSWORD, ORGANIZATION_NAME
npm install
npm run seed
```

The seed script is idempotent (existing accounts are skipped) and only touches the database named in `MONGO_URI`. It never deletes anything. Log in afterwards and change the demo passwords through your own process if needed.

## 9. Test manager and technician login

1. Open the deployment URL on a desktop browser.
2. Sign in with the seeded manager account → the manager dashboard appears, "Connected" pill is green, **New work order** is available.
3. Create a work order assigned to the seeded technician.
4. In a second browser profile (or an incognito window on mobile), sign in as the technician → the assignment appears.
5. Both roles must keep their session across a full page reload — proof the MongoDB-backed sessions work through the serverless function (`SameSite=None; Secure` cookie).

## 10. Test photo uploads and retrieval

1. As the technician, open the new work order, tick checklist items, set status **In Progress**, add a photo (camera or file), save. The update syncs immediately; the photo thumbnail renders from `GET /api/work-orders/:id/photos/:photoId` (authenticated; never a public Blob URL).
2. As the manager, open the same work order → the technician's notes and the photo are visible.
3. Add photos up to the limit: a work order accepts **at most three photos**; the fourth attempt is rejected with "A work order can have up to three photos."
4. Confirm the Vercel function logs (`Deployments → Functions`) show no `PhotoStorageConfigError`. If photos fail with a 503 mentioning `BLOB_STORE_ID` or `BLOB_READ_WRITE_TOKEN`, the Blob store is not connected — repeat step 4.

## 11. Test PWA installation and offline synchronization

1. On Android Chrome: open the deployment → menu → **Install app** (the manifest and service worker make it installable). On iOS Safari: Share → **Add to Home Screen**.
2. With the app open, switch the device to airplane mode, then reload: the app shell and the last synced work orders come from the service-worker cache + IndexedDB, the pill shows **Offline mode**.
3. Offline, edit a work order (status/notes/checklist/photos) and save: the update is stored in the device outbox and the photos in IndexedDB ("Saved on this device · will sync when you reconnect").
4. Reconnect to the network: the queued update syncs automatically (browser `online` event and, on Chromium, Background Sync). The sync-queue counter returns to zero and the technician's change is visible to the manager.
5. Conflict path: make a change to the same work order from another device while one update is still queued — the losing update is flagged **Review needed** and the technician chooses *Use server* or *Keep my field work*.

## 12. Verify the public deployment

- `https://<your-deployment>/` serves the app over HTTPS (required for the PWA install and the service worker).
- `GET /api/health` returns `{"status":"ok"}`.
- The Vercel dashboard shows the function invocations succeeding and Blob storage usage growing after photo uploads.
- MongoDB Atlas → Collections shows the `fieldmesh` database receiving work orders and sessions.

## Cost and limits worth knowing

- Vercel Hobby (free) includes the Blob store's free tier and serverless function limits that comfortably cover a small field team; check usage on the Usage tab.
- The Vercel Functions request-body limit is 4.5 MB. The client compresses photos (max 1280 px, JPEG quality 0.75, ≤1 MB each) so even three queued photos stay below the limit when they sync.
- Atlas M0 (free) allows ~500 connections; the function shares one pooled connection per warm instance via `connect-mongo` reusing the Mongoose client.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `503` from sync mentioning `BLOB_STORE_ID` / `BLOB_READ_WRITE_TOKEN` | Blob store not connected — Project → Storage → Connect Store, redeploy. |
| Login works but reload logs out | Cookies require HTTPS + the proxy header; only test through the deployed HTTPS URL, not by opening the function URL directly. |
| `MongooseServerSelectionError` in function logs | Atlas Network Access does not allow the functions (add `0.0.0.0/0`) or `MONGO_URI` is wrong (check the database name in the path). |
| Photos 404 after a redeploy | Photo records live in MongoDB; the referenced Blob object must exist. Deleting the Blob store orphans photos — recreate the store only with data reset in mind. |
| PWA won't install | Check `GET /manifest.webmanifest` and `GET /sw.js` both return 200; install requires HTTPS. |
