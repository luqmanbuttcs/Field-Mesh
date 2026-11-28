const DATABASE = "fieldmesh-offline";
const VERSION = 1;
const STORES = ["meta", "workOrders", "outbox", "photos", "team"];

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
    transaction.oncomplete = () => resolve(result?.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error("Local storage transaction was cancelled."));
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
