# FieldMesh — MVP specification

## Objective

Give one facility-maintenance team a working web workspace that continues to display and update previously loaded work orders when the device loses internet access. A manager creates assignments; a technician completes a checklist, adds a note and optional photo evidence, and syncs the changes when the connection returns.

## Stack

- React and Vite for the responsive browser client.
- Express and Node.js for the JSON API.
- MongoDB and Mongoose for users, work orders and session storage.
- A service worker precaches the app shell. IndexedDB stores the technician's cached work and pending changes.

## Commands

- Install: `npm install`
- Configure: copy `.env.example` to `.env` and set a MongoDB URI and long random session secret.
- Seed demo accounts: `npm run seed`
- Develop: `npm run dev`
- Production client build: `npm run build`
- Start API and built client: `npm start`

## Project structure

- `src/`: React application, API client, and IndexedDB offline store.
- `server/`: Express API, models, session authentication, and seed script.
- `docs/`: capability map and product scope.
- `public/`: PWA icon and static assets.

## MVP acceptance criteria

1. A manager and a technician can sign in with seeded accounts; manager-only creation and technician assignment rules are checked by the API.
2. A manager can create an assigned work order and see its latest server status.
3. A technician can open previously loaded work orders, complete checklist items, add a note, and attach a photo while offline.
4. Offline changes remain on-device after a page reload and are visibly marked as waiting to sync.
5. The application attempts synchronization at startup and when connectivity returns; it also registers Background Sync where available.
6. Duplicate sync requests do not apply twice. Stale edits return a conflict and offer an explicit keep-local or use-server choice.
7. The production build precaches the application shell and serves it offline. API responses and private work-order data are not placed in the service-worker cache.

## Boundaries

- Always validate API input, enforce organization and role checks on the server, keep passwords hashed, and use an HttpOnly session cookie.
- Offline data is scoped to the signed-in browser profile and is cleared on logout. A device should not be shared without logging out.
- Do not commit real credentials or `.env` files.
- No registration, billing, recurring maintenance, analytics, maps, push notifications, or production file-storage service in this MVP.

## Out of scope

The full proposal's asset lifecycle, configurable form builder, advanced reporting, subscription plans, and support for multiple industries are later iterations. Reliable offline use is the first vertical slice.
