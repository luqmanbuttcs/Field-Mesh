/**
 * Shared outbox synchronization engine for FieldMesh.
 *
 * This is the ONE implementation of the offline → server mutation flow. Both
 * sync entry points delegate to runOutboxSync():
 * - src/App.jsx (foreground sync after saving a field update and on reconnect)
 * - src/sw.js (Background Sync retry while the app window is closed)
 *
 * Every IndexedDB state change is delegated to the atomic helpers in
 * src/offlineDb.js:
 * - acknowledgeOutboxMutation() removes the acknowledged mutation, deletes its
 *   delivered photos, stores the server work order and rebases later queued
 *   mutations for the same work order in a SINGLE transaction, so a crash can
 *   never cause duplicate submissions, orphaned photos or stale baseVersions.
 * - putOutbox() persists conflict/error state atomically per entry.
 *
 * Dependencies are injected (storage, submit, photoToDataUrl, onEvent) so the
 * engine is testable in Node without React, fetch or a browser IndexedDB.
 */

import { ApiError } from "./api.js";

/**
 * Process every queued outbox mutation in creation order.
 *
 * @param {object} options
 * @param {{ getOutbox: () => Promise, getPhoto: (id) => Promise, putOutbox: (entry) => Promise, acknowledgeOutboxMutation: (entry, serverOrder) => Promise<{markedConflict: object|null}> }} options.storage
 *   The IndexedDB access layer (src/offlineDb.js).
 * @param {(item: object, photos: Array<{name, type, data}>) => Promise<{workOrder: object}>} options.submit
 *   Sends one mutation to the server. Throws ApiError on failure.
 * @param {(blob: Blob) => Promise<string>} options.photoToDataUrl
 *   Converts a locally stored photo blob into a data URL for transport.
 * @param {(event: object) => void} [options.onEvent]
 *   Receives {type: "synced"|"conflict"|"offline"|"unauthenticated"|"failed", ...}.
 */
export async function runOutboxSync({ storage, submit, photoToDataUrl, onEvent = () => {} }) {
  const queue = (await storage.getOutbox()).sort((left, right) => left.createdAt - right.createdAt);
  // Mutations flagged for review must not be resubmitted, including flags that
  // arise while this run is in progress (an acknowledgement can rebase and
  // conflict-mark later mutations of the same work order).
  const reviewPending = new Set(queue.filter(item => item.state === "conflict").map(item => item.mutationId));

  for (const item of queue) {
    // Conflicts wait for an explicit user decision (resolveQueuedWorkOrderConflict).
    if (reviewPending.has(item.mutationId)) continue;

    const queuedPhotos = await Promise.all((item.photoIds || []).map(async id => {
      const photo = await storage.getPhoto(id);
      if (!photo) return null;
      return { name: photo.name, type: photo.blob.type, data: await photoToDataUrl(photo.blob) };
    }));

    try {
      const result = await submit(item, queuedPhotos.filter(Boolean));
      // Atomic acknowledgement: outbox entry removed, delivered photos removed,
      // server order cached, later mutations for this work order rebased — all
      // in one IndexedDB transaction.
      const { markedConflict } = await storage.acknowledgeOutboxMutation(item, result.workOrder);
      onEvent({ type: "synced", workOrder: result.workOrder });
      if (markedConflict) {
        reviewPending.add(markedConflict.mutationId);
        onEvent({ type: "conflict", entry: markedConflict, fromRebase: true });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.data?.server) {
        // VERSION_CONFLICT: keep the field work and the photos on the device,
        // flag the entry for review, and continue with the rest of the queue.
        const conflicted = { ...item, state: "conflict", serverSnapshot: error.data.server };
        await storage.putOutbox(conflicted);
        onEvent({ type: "conflict", entry: conflicted });
        continue;
      }
      if (error instanceof ApiError && error.status === 0) {
        onEvent({ type: "offline" });
        break;
      }
      if (error instanceof ApiError && error.status === 401) {
        onEvent({ type: "unauthenticated" });
        break;
      }
      // Any other failure (validation, 5xx, photo rules) is retryable: mark the
      // entry so the UI can explain it, and keep it in the outbox with its photos.
      const failed = { ...item, state: "error", error: error.message };
      await storage.putOutbox(failed);
      onEvent({ type: "failed", entry: failed, error });
    }
  }
}
