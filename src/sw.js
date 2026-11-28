import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";
import { deleteOutbox, deletePhoto, getOutbox, getPhoto, putOrder, putOutbox } from "./offlineDb.js";

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
registerRoute(new NavigationRoute(createHandlerBoundToURL("/index.html")));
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

async function retryOutbox() {
  const queue = (await getOutbox()).sort((a, b) => a.createdAt - b.createdAt);
  for (const item of queue) {
    if (item.state === "conflict") continue;
    const photos = await Promise.all(item.photoIds.map(async id => {
      const photo = await getPhoto(id);
      return photo ? { name: photo.name, type: photo.blob.type, data: await imageAsDataUrl(photo.blob) } : null;
    }));
    let response;
    try {
      response = await fetch(`/api/work-orders/${encodeURIComponent(item.workOrderId)}/sync`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mutationId: item.mutationId, baseVersion: item.baseVersion, ...item.snapshot, photos: photos.filter(Boolean) })
      });
    } catch (error) {
      throw error;
    }
    if (response.status === 401) return;
    const result = await response.json().catch(() => ({}));
    if (response.status === 409 && result.server) {
      await putOutbox({ ...item, state: "conflict", serverSnapshot: result.server });
      await tellClients("FIELDMESH_SYNC_CONFLICT");
      continue;
    }
    if (!response.ok) {
      await putOutbox({ ...item, state: "error", error: result.error || "The saved update needs attention." });
      continue;
    }
    await putOrder(result.workOrder);
    await deleteOutbox(item.mutationId);
    await Promise.all(item.photoIds.map(deletePhoto));
    await tellClients("FIELDMESH_SYNC_COMPLETE");
  }
}

self.addEventListener("sync", event => {
  if (event.tag === "fieldmesh-outbox") event.waitUntil(retryOutbox());
});
