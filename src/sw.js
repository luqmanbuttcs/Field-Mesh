import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";
import { ApiError } from "./api.js";
import { runOutboxSync } from "./syncEngine.js";
import { acknowledgeOutboxMutation, getOutbox, getPhoto, putOutbox } from "./offlineDb.js";

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
// denylist: navigations to the authenticated API (photo endpoints included)
// must reach the network instead of being answered with the SPA shell —
// otherwise opening a photo URL reloaded the FieldMesh homepage. Everything
// else keeps the offline application-shell behavior.
registerRoute(new NavigationRoute(createHandlerBoundToURL("/index.html"), {
  denylist: [/^\/api(?:\/|$)/]
}));
self.skipWaiting();

async function imageAsDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

async function tellClients(type) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  clients.forEach(client => client.postMessage({ type }));
}

// Background Sync reuses the shared outbox engine (src/syncEngine.js), so the
// service worker and the app sync identically: atomic acknowledgement via
// acknowledgeOutboxMutation (mutation removed, delivered photos removed, cached
// work order updated, later mutations rebased in one IndexedDB transaction),
// conflict entries persisted through putOutbox, photos retained until the
// server confirms the mutation.
async function retryOutbox() {
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    photoToDataUrl: imageAsDataUrl,
    submit: async (item, photos) => {
      let response;
      try {
        response = await fetch(`/api/work-orders/${encodeURIComponent(item.workOrderId)}/sync`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mutationId: item.mutationId, baseVersion: item.baseVersion, ...item.snapshot, photos })
        });
      } catch {
        throw new ApiError("No connection to the FieldMesh server.", 0, null);
      }
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) throw new ApiError(result.error || "Sign in again to sync saved work.", 401, result);
      if (response.status === 409 && result.server) throw new ApiError(result.error || "This work order changed elsewhere.", 409, result);
      if (!response.ok) throw new ApiError(result.error || "The saved update needs attention.", response.status, result);
      return result;
    },
    onEvent: event => {
      if (event.type === "synced") tellClients("FIELDMESH_SYNC_COMPLETE");
      else if (event.type === "conflict") tellClients("FIELDMESH_SYNC_CONFLICT");
      else if (event.type === "offline") {
        // Reject the sync event so the browser schedules another background
        // sync attempt when connectivity returns.
        throw new Error("Network unavailable while syncing the outbox. It will be retried.");
      }
    }
  });
}

self.addEventListener("sync", event => {
  if (event.tag === "fieldmesh-outbox") event.waitUntil(retryOutbox());
});
