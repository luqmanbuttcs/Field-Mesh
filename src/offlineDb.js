const DATABASE = "fieldmesh-offline";
const VERSION = 1;
const STORES = ["meta", "workOrders", "outbox", "photos", "team"];
import { createFieldUpdateEntry, rebaseQueuedEntries } from "./outboxQueue.js";

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
      if (!db.objectStoreNames.contains("workOrders")) db.createObjectStore("workOrders", { keyPath: "id" });
      if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "mutationId" });
      if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "id" });
      if (!db.objectStoreNames.contains("team")) db.createObjectStore("team", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact(storeNames, mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeNames, mode);
    let result;
    try {
      result = operation(transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
      return;
    }
    transaction.oncomplete = () => { db.close(); resolve(result?.result); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
    transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Local storage transaction was cancelled.")); };
  });
}

function request(storeNames, name, mode, method, value) {
  return transact(storeNames, mode, transaction => {
    const store = transaction.objectStore(name);
    return method === "get" ? store.get(value) : store[method](value);
  });
}

export const getMeta = key => request(["meta"], "meta", "readonly", "get", key);
export const putMeta = (key, value) => request(["meta"], "meta", "readwrite", "put", { key, value });
export const getOrders = () => request(["workOrders"], "workOrders", "readonly", "getAll");
export const getOrder = id => request(["workOrders"], "workOrders", "readonly", "get", id);
export const putOrder = order => request(["workOrders"], "workOrders", "readwrite", "put", order);
export const getOutbox = () => request(["outbox"], "outbox", "readonly", "getAll");
export const putOutbox = entry => request(["outbox"], "outbox", "readwrite", "put", entry);
export const deleteOutbox = id => request(["outbox"], "outbox", "readwrite", "delete", id);
export const getPhoto = id => request(["photos"], "photos", "readonly", "get", id);
export const putPhoto = photo => request(["photos"], "photos", "readwrite", "put", photo);
export const deletePhoto = id => request(["photos"], "photos", "readwrite", "delete", id);
export const getTeam = () => request(["team"], "team", "readonly", "getAll");
export const putTeam = person => request(["team"], "team", "readwrite", "put", person);

export function enqueueFieldUpdate({ draft, photos, optimisticOrder }) {
  const dbPromise = openDatabase();
  return dbPromise.then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction(["outbox", "photos", "workOrders"], "readwrite");
    const outbox = transaction.objectStore("outbox");
    let entry;
    const readQueue = outbox.getAll();

    readQueue.onsuccess = () => {
      entry = createFieldUpdateEntry({ ...draft, existingEntries: readQueue.result });
      for (const photo of photos) transaction.objectStore("photos").put(photo);
      outbox.put(entry);
      transaction.objectStore("workOrders").put(optimisticOrder);
    };
    readQueue.onerror = () => transaction.abort();
    transaction.oncomplete = () => { db.close(); resolve(entry); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
    transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Local field update was cancelled.")); };
  }));
}

export function acknowledgeOutboxMutation(entry, serverOrder) {
  const dbPromise = openDatabase();
  return dbPromise.then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction(["outbox", "photos", "workOrders"], "readwrite");
    const outbox = transaction.objectStore("outbox");
    const queueRequest = outbox.getAll();
    let markedConflict = null;

    queueRequest.onsuccess = () => {
      const queue = queueRequest.result;
      const rebased = rebaseQueuedEntries(queue, {
        workOrderId: entry.workOrderId,
        afterCreatedAt: entry.createdAt,
        serverVersion: serverOrder.version
      });
      outbox.delete(entry.mutationId);
      (entry.photoIds || []).forEach(id => transaction.objectStore("photos").delete(id));
      transaction.objectStore("workOrders").put(serverOrder);

      for (const updated of rebased) {
        if (updated !== queue.find(item => item.mutationId === updated.mutationId)) outbox.put(updated);
      }

      if (serverOrder.version !== entry.baseVersion + 1) {
        const next = rebased
          .filter(item => item.workOrderId === entry.workOrderId && item.createdAt > entry.createdAt && item.state !== "conflict")
          .sort((left, right) => left.createdAt - right.createdAt)[0];
        if (next) {
          // The server state moved past this acknowledgement (for example the
          // mutation was applied by a previous, crashed sync attempt). Flag the
          // next queued mutation for review inside the SAME transaction.
          markedConflict = { ...next, state: "conflict", serverSnapshot: serverOrder };
          outbox.put(markedConflict);
        }
      }
    };
    queueRequest.onerror = () => transaction.abort();
    transaction.oncomplete = () => { db.close(); resolve({ markedConflict }); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
    transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Sync acknowledgement was cancelled.")); };
  }));
}

export function resolveQueuedWorkOrderConflict({ workOrderId, choice, serverSnapshot, mutationId, createdAt }) {
  const dbPromise = openDatabase();
  return dbPromise.then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction(["outbox", "photos", "workOrders"], "readwrite");
    const outbox = transaction.objectStore("outbox");
    const queueRequest = outbox.getAll();
    let resultOrder = serverSnapshot;

    queueRequest.onsuccess = () => {
      const entries = queueRequest.result
        .filter(entry => entry.workOrderId === workOrderId)
        .sort((left, right) => left.createdAt - right.createdAt);
      const photos = [...new Set(entries.flatMap(entry => entry.photoIds || []))];
      entries.forEach(entry => outbox.delete(entry.mutationId));

      if (choice === "server") {
        photos.forEach(id => transaction.objectStore("photos").delete(id));
      } else {
        const latest = entries.at(-1);
        if (latest) {
          const entry = {
            mutationId,
            workOrderId,
            baseVersion: serverSnapshot.version,
            snapshot: latest.snapshot,
            photoIds: photos,
            state: "pending",
            createdAt
          };
          outbox.put(entry);
          resultOrder = { ...serverSnapshot, ...latest.snapshot, syncState: "pending" };
        }
      }

      transaction.objectStore("workOrders").put(resultOrder);
    };
    queueRequest.onerror = () => transaction.abort();
    transaction.oncomplete = () => { db.close(); resolve(resultOrder); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
    transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Conflict resolution was cancelled.")); };
  }));
}

export async function replaceCachedData({ user, workOrders, team }) {
  return transact(["meta", "workOrders", "team"], "readwrite", transaction => {
    transaction.objectStore("meta").put({ key: "profile", value: user });
    const orders = transaction.objectStore("workOrders");
    orders.clear();
    workOrders.forEach(order => orders.put(order));
    if (team) {
      const technicians = transaction.objectStore("team");
      technicians.clear();
      team.forEach(person => technicians.put(person));
    }
  });
}

export async function clearLocalWorkspace() {
  return transact(STORES, "readwrite", transaction => {
    for (const name of STORES) transaction.objectStore(name).clear();
    transaction.objectStore("meta").put({ key: "localLogout", value: true });
  });
}

export async function unlockLocalWorkspace() {
  return request(["meta"], "meta", "readwrite", "delete", "localLogout");
}
