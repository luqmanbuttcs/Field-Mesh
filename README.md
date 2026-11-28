# FieldMesh

FieldMesh is an offline-first MERN field-operations MVP for a facility-maintenance team. A manager assigns a work order; a technician can open it, complete the inspection checklist, add notes and photos, and save the update without a connection.

## How offline work is stored

- The service worker precaches the app shell so the interface can reopen offline after the first connected visit.
- IndexedDB stores the user's cached assignments, checklist edits, notes, queued photos, and sync outbox. The service worker does not cache private API responses.
- The app retries queued changes when it opens and when the browser reports a connection again. Browsers with Background Sync can retry while the app is closed; the feature is optional because support varies.
- Each update has a unique mutation ID and a server version. The API applies retries once and returns a conflict if another update changed that work order. The technician can keep their field update or use the server version.
- Sign in online once per browser profile before going into the field. Logging out clears the local workspace and its unsynced changes after confirmation.

Offline access is limited to information already loaded on that browser. Browser storage can be cleared or evicted, and it is not encrypted by this project. Do not use a shared device without logging out. The service worker requires HTTPS, except on `localhost` during development.

## Stack and scope

- React + Vite PWA client
- Express + Node.js API
- MongoDB + Mongoose data and session stores
- HttpOnly cookie sessions, role checks, organization scoping, request validation, security headers, and login rate limiting

The MVP includes one seeded organization, manager and technician roles, work-order creation and assignment, an inspection checklist, notes, photo evidence, offline storage, sync, and conflict resolution. Registration, billing, recurring maintenance, custom forms, asset lifecycle, and advanced reports are deferred.

## Run locally

Requirements: Node.js 20 or newer and a MongoDB instance (local MongoDB or MongoDB Atlas).

1. Install packages:

   ```sh
   npm install
   ```

2. Copy `.env.example` to `.env`. Set `MONGO_URI`, a random `SESSION_SECRET` of at least 32 characters, and manager/technician passwords of at least 12 characters. Keep `.env` private.

   PowerShell can generate a session secret with:

   ```powershell
   node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(48).toString('base64url'))"
   ```

3. Seed the demo organization and two accounts:

   ```sh
   npm run seed
   ```

4. Start the development server:

   ```sh
   npm run dev
   ```

   Open the Vite URL shown in the terminal. Sign in with the email and password values from `.env`.

For an offline-capable production build, run `npm run build`, set `NODE_ENV=production`, then run `npm start`. Open the site once while connected so the service worker can install the app shell. On a phone, host it over HTTPS; `localhost` is the only HTTP exception used for local development.

## API outline

- `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`
- `GET /api/work-orders`, `POST /api/work-orders` (manager)
- `GET /api/work-orders/team` (manager)
- `POST /api/work-orders/:id/sync` (assigned technician)
- `GET /api/work-orders/:id/photos/:photoId` (authorized team member)

Uploaded evidence is kept in `server/uploads/` and referenced in MongoDB. A deployed instance needs persistent disk or a storage service before it can safely retain evidence across server replacement.

## Offline smoke-through

1. Sign in as a technician while connected and open the assigned work order.
2. Disable the network, change the checklist/status, add a note and optionally a photo, then save.
3. Reload the app while offline; the assignment and waiting update should still be visible.
4. Restore the network. The app should sync automatically while open, or through Background Sync where supported. The manager sees the saved update after refreshing.

Run `npm run build` to create the production client bundle and service worker.

