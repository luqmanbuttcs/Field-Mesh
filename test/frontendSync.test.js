/**
 * Frontend synchronization regression tests.
 *
 * These tests exercise the REAL production modules that the React app and the
 * service worker use for offline synchronization:
 * - src/offlineDb.js   (IndexedDB access + atomic outbox helpers)
 * - src/outboxQueue.js (baseVersion chaining and rebasing)
 * - src/syncEngine.js  (the shared sync loop used by App.jsx and sw.js)
 *
 * A small in-memory IndexedDB implementation stands in for the browser API, so
 * every scenario below verifies the persisted IndexedDB state exactly as the
 * app would leave it after a successful sync, a 409 VERSION_CONFLICT, a
 * retryable server error, a conflict resolution or a photo delivery.
 *
 * Run with: node --test test/frontendSync.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";

// ── Minimal IndexedDB implementation (subset used by src/offlineDb.js) ────────

class FakeRequest {
  constructor(transaction, execute) {
    this.transaction = transaction;
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this.readyState = "pending";
    transaction._register(this, execute);
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this.db = db;
    this.mode = mode;
    this.stores = new Map(storeNames.map(name => [name, new FakeObjectStore(this, db, name)]));
    this.error = null;
    this.aborted = false;
    this.finished = false;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    // Real IndexedDB commits once control returns to the event loop with no
    // pending requests. All request callbacks run as microtasks, so a 0 ms
    // timer fires strictly after every handler chain has settled.
    this.timer = setTimeout(() => this._settle(), 0);
  }
  objectStore(name) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`No object store named ${name} in this transaction.`);
    return store;
  }
  abort() {
    if (this.finished) return;
    this.aborted = true;
    clearTimeout(this.timer);
    this._settle();
  }
  _register(request, execute) {
    if (this.aborted) {
      request.error = new Error("Transaction was aborted.");
      request.readyState = "done";
      return;
    }
    try {
      request.result = execute();
      request.readyState = "done";
    } catch (error) {
      request.error = error;
      request.readyState = "done";
      this.error = error;
    }
    queueMicrotask(() => {
      if (this.aborted || this.finished) return;
      if (request.error) request.onerror?.(request);
      else request.onsuccess?.(request);
    });
  }
  _settle() {
    if (this.finished) return;
    this.finished = true;
    if (this.aborted) this.onabort?.({ target: this });
    else this.oncomplete?.({ target: this });
  }
}

class FakeObjectStore {
  constructor(transaction, db, name) {
    this.transaction = transaction;
    this.db = db;
    this.name = name;
    this.keyPath = db.keyPaths[name];
  }
  get(key) {
    return new FakeRequest(this.transaction, () => this.db.data[this.name].get(key));
  }
  getAll() {
    return new FakeRequest(this.transaction, () => [...this.db.data[this.name].values()]);
  }
  put(value) {
    return new FakeRequest(this.transaction, () => {
      const store = this.db.data[this.name];
      const key = value[this.keyPath];
      store.set(key, value);
      return key;
    });
  }
  delete(key) {
    return new FakeRequest(this.transaction, () => this.db.data[this.name].delete(key));
  }
  clear() {
    return new FakeRequest(this.transaction, () => this.db.data[this.name].clear());
  }
}

class FakeDatabase {
  constructor() {
    this.data = { meta: new Map(), workOrders: new Map(), outbox: new Map(), photos: new Map(), team: new Map() };
    this.keyPaths = { meta: "key", workOrders: "id", outbox: "mutationId", photos: "id", team: "id" };
    this.storeNames = Object.keys(this.data);
    this.version = 1;
  }
  get objectStoreNames() {
    const names = this.storeNames;
    return { contains: name => names.includes(name) };
  }
  createObjectStore(name, options = {}) {
    if (!this.data[name]) {
      this.data[name] = new Map();
      this.keyPaths[name] = options.keyPath;
      this.storeNames.push(name);
    }
    return null;
  }
  transaction(storeNames, mode) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeTransaction(this, names, mode);
  }
  close() { /* Data lives on the factory; subsequent opens see the same data. */ }
}

class FakeIDBFactory {
  constructor() { this.databases = new Map(); }
  open(name, version) {
    const request = { onupgradeneeded: null, onsuccess: null, onerror: null, result: undefined, error: null };
    let db = this.databases.get(name);
    let needsUpgrade = false;
    if (!db) {
      db = new FakeDatabase();
      if (version) db.version = version;
      this.databases.set(name, db);
      needsUpgrade = true;
    }
    queueMicrotask(() => {
      try {
        // Real IndexedDB exposes request.result during onupgradeneeded too.
        request.result = db;
        if (needsUpgrade) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      } catch (error) {
        request.error = error;
        request.onerror?.({ target: request });
      }
    });
    return request;
  }
}

// Every test starts from a pristine, empty IndexedDB.
function freshBrowserStorage() {
  globalThis.indexedDB = new FakeIDBFactory();
}

// Load the production modules (after the shim above is defined; they resolve
// `indexedDB` from the global scope on every call).
const { enqueueFieldUpdate, acknowledgeOutboxMutation, resolveQueuedWorkOrderConflict,
  getOrders, getOrder, getOutbox, putOutbox, getPhoto, putPhoto } = await import("../src/offlineDb.js");
const { runOutboxSync } = await import("../src/syncEngine.js");
const { ApiError } = await import("../src/api.js");

// ── Fixtures ──────────────────────────────────────────────────────────────────

const CHECKLIST_LABELS = {
  inspect: "Inspect the equipment",
  safety: "Check safety controls",
  record: "Record the condition"
};

function makeOrder(overrides = {}) {
  return {
    id: "order-1",
    title: "Inspect air handling unit",
    site: "West building · Basement",
    instructions: "Check the filters and record the reading.",
    dueAt: null,
    status: "scheduled",
    notes: "",
    checklist: Object.entries(CHECKLIST_LABELS).map(([id, label]) => ({ id, label, done: false })),
    photos: [],
    assignedTo: "user-tech",
    assignedName: "Sam Rivera",
    version: 4,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

function makeSnapshot(overrides = {}) {
  return {
    status: "in_progress",
    notes: "First field note",
    checklist: [{ id: "inspect", done: true }, { id: "safety", done: false }, { id: "record", done: false }],
    ...overrides
  };
}

function withLabels(checklist) {
  return checklist.map(item => ({ id: item.id, label: CHECKLIST_LABELS[item.id], done: item.done }));
}

function makePhoto(id, name = "site.jpg") {
  // Node ships a global Blob; offlineDb stores photo records as
  // { id, workOrderId, blob, name } exactly like the app does.
  return { id, workOrderId: "order-1", blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }), name };
}

const photoToDataUrl = async blob => `data:${blob.type};base64,AQIDBA==`;

function makeServerRespond() {
  // Mimics the server sync endpoint: applies the mutation, bumps the version,
  // stores the delivered photos and returns the serialized work order (which,
  // like the real serializer, never carries a local syncState flag).
  const calls = [];
  const submit = async (item, photos) => {
    calls.push({ item: { ...item }, photos });
    const cached = (await getOrder(item.workOrderId)) || makeOrder();
    const { syncState: _cachedFlag, ...serverState } = cached;
    const delivered = photos.map((photo, index) => ({
      id: `server-${item.mutationId}-${index}`,
      name: photo.name,
      url: `/api/work-orders/${item.workOrderId}/photos/server-${item.mutationId}-${index}`
    }));
    return {
      workOrder: {
        ...serverState,
        status: item.snapshot.status,
        notes: item.snapshot.notes,
        checklist: withLabels(item.snapshot.checklist),
        photos: [...(serverState.photos || []), ...delivered],
        version: item.baseVersion + 1,
        updatedAt: "2026-01-02T00:00:00.000Z"
      }
    };
  };
  submit.calls = calls;
  return submit;
}

async function seedEntry(overrides = {}) {
  const entry = {
    mutationId: "m-1",
    workOrderId: "order-1",
    baseVersion: 4,
    snapshot: makeSnapshot(),
    photoIds: [],
    state: "pending",
    createdAt: 100,
    ...overrides
  };
  await putOutbox(entry);
  return entry;
}

async function queueThroughSaveFlow({ mutationId = "m-1", snapshot = makeSnapshot(), photos = [], createdAt } = {}) {
  // Mirrors saveFieldWork() in src/App.jsx: the atomic enqueue helper writes
  // the outbox entry, the photos and the optimistic work order in one
  // transaction.
  const cached = (await getOrder("order-1")) || makeOrder();
  const optimisticOrder = { ...cached, ...snapshot, syncState: "pending", checklist: withLabels(snapshot.checklist) };
  const entry = await enqueueFieldUpdate({
    draft: { workOrderId: "order-1", mutationId, baseVersion: cached.version, snapshot, photoIds: photos.map(photo => photo.id), createdAt },
    photos,
    optimisticOrder
  });
  return entry;
}

// ── 1. Successful queued mutation ─────────────────────────────────────────────

test("a successful queued mutation acknowledges atomically (outbox cleared, photo delivered, cached order replaced)", async () => {
  freshBrowserStorage();
  const photo = makePhoto("p-1");
  const entry = await queueThroughSaveFlow({ mutationId: "m-1", photos: [photo] });
  assert.equal(entry.baseVersion, 4);
  assert.equal((await getOutbox()).length, 1);
  assert.ok(await getPhoto("p-1"), "photo stored locally before sync");

  const events = [];
  const respond = makeServerRespond();
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: (item, photos) => respond(item, photos),
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.deepEqual(events.map(event => event.type), ["synced"]);
  assert.equal((await getOutbox()).length, 0, "mutation removed from the outbox");
  assert.equal(await getPhoto("p-1"), undefined, "delivered photo removed from the device");
  const cached = await getOrder("order-1");
  assert.equal(cached.version, 5, "cached work order carries the server version");
  assert.equal(cached.status, "in_progress");
  assert.equal(cached.notes, "First field note");
  assert.deepEqual(cached.checklist, withLabels(makeSnapshot().checklist));
  assert.equal(cached.photos.length, 1, "server confirms the delivered photo");
  assert.equal(cached.syncState, undefined, "sync flag cleared once the server confirms");
  assert.equal(respond.calls.length, 1);
  assert.deepEqual(respond.calls[0].photos, [{ name: "site.jpg", type: "image/jpeg", data: "data:image/jpeg;base64,AQIDBA==" }]);
});

// ── 2. 409 VERSION_CONFLICT ───────────────────────────────────────────────────

test("a 409 VERSION_CONFLICT keeps the mutation, its snapshot and its photos for review", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", photoIds: ["p-1"] });
  await putPhoto(makePhoto("p-1"));
  const serverOrder = makeOrder({ version: 5, notes: "Manager rescheduled this visit.", status: "scheduled" });

  const events = [];
  const submitCalls = [];
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => { submitCalls.push(1); throw new ApiError("This work order changed elsewhere.", 409, { code: "VERSION_CONFLICT", error: "This work order changed elsewhere.", server: serverOrder }); },
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.deepEqual(events.map(event => event.type), ["conflict"]);
  assert.equal(events[0].entry.state, "conflict");
  assert.equal(events[0].entry.serverSnapshot.version, 5);
  assert.equal(events[0].entry.serverSnapshot.notes, "Manager rescheduled this visit.");
  assert.deepEqual(events[0].entry.snapshot, makeSnapshot(), "local field work untouched");
  assert.equal(events[0].entry.baseVersion, 4, "original baseVersion preserved");
  assert.deepEqual(events[0].entry.photoIds, ["p-1"], "photo references preserved");
  assert.ok((await getPhoto("p-1"))?.blob instanceof Blob, "photo blob retained for the retry");
});

// ── 3. Conflict state persists in IndexedDB ───────────────────────────────────

test("the conflict state persists in IndexedDB and blocks further sync attempts until resolved", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", state: "pending", photoIds: [] });
  const serverOrder = makeOrder({ version: 5, status: "scheduled" });
  let submitCalls = 0;
  const sync = () => runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => { submitCalls += 1; throw new ApiError("This work order changed elsewhere.", 409, { code: "VERSION_CONFLICT", server: serverOrder }); },
    photoToDataUrl,
    onEvent: () => {}
  });

  await sync();
  assert.equal(submitCalls, 1);

  // Fresh read — exactly what a page reload would see.
  const persisted = await getOutbox();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].mutationId, "m-1");
  assert.equal(persisted[0].state, "conflict");
  assert.equal(persisted[0].serverSnapshot.version, 5);
  assert.deepEqual(persisted[0].snapshot, makeSnapshot());

  // A later sync run must not resubmit the conflicted mutation.
  await sync();
  assert.equal(submitCalls, 1, "conflicted mutations are skipped until resolved");
});

// ── 4. Retryable server error ─────────────────────────────────────────────────

test("a retryable server error (503) marks the mutation for retry and the next sync resubmits it", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", photoIds: ["p-1"] });
  await putPhoto(makePhoto("p-1"));

  let attempts = 0;
  const events = [];
  const run = () => runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => {
      attempts += 1;
      if (attempts === 1) throw new ApiError("Photo storage is not configured.", 503, { error: "Photo storage is not configured." });
      return { workOrder: makeOrder({ version: 5, status: "in_progress", notes: "First field note", checklist: withLabels(makeSnapshot().checklist), photos: [] }) };
    },
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  await run();
  assert.deepEqual(events.map(event => event.type), ["failed"]);
  const stored = (await getOutbox())[0];
  assert.equal(stored.state, "error");
  assert.equal(stored.error, "Photo storage is not configured.");

  await run();
  assert.equal(attempts, 2, "error-state mutations are retried on the next sync");
  assert.equal((await getOutbox()).length, 0, "retry succeeds and clears the outbox");
  assert.deepEqual(events.map(event => event.type), ["failed", "synced"]);
});

// ── 5. Mutation remains in the outbox after failure ───────────────────────────

test("a failed mutation remains in the outbox with its baseVersion, snapshot and photos", async () => {
  freshBrowserStorage();
  const entry = await seedEntry({ mutationId: "m-1", baseVersion: 4, photoIds: ["p-1", "p-2"] });
  await putPhoto(makePhoto("p-1"));
  await putPhoto(makePhoto("p-2", "equipment.png"));

  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => { throw new ApiError("A work order can have up to three photos.", 400, { error: "A work order can have up to three photos." }); },
    photoToDataUrl,
    onEvent: () => {}
  });

  const queue = await getOutbox();
  assert.equal(queue.length, 1, "nothing lost from the outbox");
  const stored = queue[0];
  assert.equal(stored.mutationId, entry.mutationId);
  assert.equal(stored.baseVersion, 4, "baseVersion unchanged by the failure");
  assert.deepEqual(stored.snapshot, makeSnapshot(), "snapshot unchanged by the failure");
  assert.deepEqual(stored.photoIds, ["p-1", "p-2"]);
  assert.equal(stored.state, "error");
  assert.ok(await getPhoto("p-1"), "photo 1 still on the device");
  assert.ok(await getPhoto("p-2"), "photo 2 still on the device");
});

// ── 6. Resolution using the server version ────────────────────────────────────

test("resolving a conflict with the server version clears every queued mutation, deletes the queued photos and caches the server order", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", state: "conflict", serverSnapshot: makeOrder({ version: 5, notes: "Manager edit" }), photoIds: ["p-1"], createdAt: 100 });
  await seedEntry({ mutationId: "m-2", baseVersion: 5, snapshot: makeSnapshot({ notes: "Second pass" }), photoIds: ["p-2"], createdAt: 200 });
  await putPhoto(makePhoto("p-1"));
  await putPhoto(makePhoto("p-2", "equipment.png"));
  const serverSnapshot = makeOrder({ version: 5, notes: "Manager edit" });

  const resolved = await resolveQueuedWorkOrderConflict({
    workOrderId: "order-1",
    choice: "server",
    serverSnapshot
  });

  assert.equal(resolved, serverSnapshot);
  assert.equal((await getOutbox()).length, 0, "conflict and sibling entries both removed");
  assert.equal(await getPhoto("p-1"), undefined, "discarded local photo 1 removed");
  assert.equal(await getPhoto("p-2"), undefined, "discarded local photo 2 removed");
  const cached = await getOrder("order-1");
  assert.equal(cached.version, 5);
  assert.equal(cached.notes, "Manager edit", "server content wins");
});

// ── 7. Resolution keeping local field work ────────────────────────────────────

test("keeping local field work consolidates all queued mutations into one re-based entry with the photos retained, then syncs against the server version", async () => {
  freshBrowserStorage();
  const first = await seedEntry({ mutationId: "m-1", state: "conflict", serverSnapshot: makeOrder({ version: 5, notes: "Manager edit" }), photoIds: ["p-1"], createdAt: 100 });
  await seedEntry({ mutationId: "m-2", baseVersion: 5, snapshot: makeSnapshot({ notes: "Second pass", status: "completed" }), photoIds: ["p-2"], createdAt: 200 });
  await putPhoto(makePhoto("p-1"));
  await putPhoto(makePhoto("p-2", "equipment.png"));

  const resolved = await resolveQueuedWorkOrderConflict({
    workOrderId: "order-1",
    choice: "local",
    serverSnapshot: first.serverSnapshot,
    mutationId: "m-resolved",
    createdAt: 999
  });

  assert.equal(resolved.status, "completed", "cached order shows the latest local snapshot");
  assert.equal(resolved.notes, "Second pass");
  assert.equal(resolved.version, 5, "carries the server version until the retry lands");
  assert.equal(resolved.syncState, "pending");

  const queue = await getOutbox();
  assert.equal(queue.length, 1, "two queued mutations consolidated into one");
  const consolidated = queue[0];
  assert.equal(consolidated.mutationId, "m-resolved");
  assert.equal(consolidated.state, "pending");
  assert.equal(consolidated.baseVersion, 5, "re-based onto the server version");
  assert.deepEqual(consolidated.snapshot, makeSnapshot({ notes: "Second pass", status: "completed" }), "latest snapshot wins");
  assert.deepEqual(consolidated.photoIds, ["p-1", "p-2"], "no local work dropped");
  assert.ok(await getPhoto("p-1"), "photo 1 retained for the retry");
  assert.ok(await getPhoto("p-2"), "photo 2 retained for the retry");

  // The consolidated mutation now syncs cleanly against the server version.
  const respond = makeServerRespond();
  const events = [];
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: (item, photos) => respond(item, photos, respond.calls),
    photoToDataUrl,
    onEvent: event => events.push(event)
  });
  assert.deepEqual(events.map(event => event.type), ["synced"]);
  assert.equal((await getOutbox()).length, 0);
  assert.equal(await getPhoto("p-1"), undefined);
  assert.equal(await getPhoto("p-2"), undefined);
  const cached = await getOrder("order-1");
  assert.equal(cached.version, 6, "server applied the consolidated mutation");
  assert.equal(cached.status, "completed");
  assert.equal(cached.photos.length, 2, "both photos delivered with the retry");
});

// ── 8. Multiple pending updates for the same work order ───────────────────────

test("multiple pending updates for the same work order sync in creation order with chained baseVersions", async () => {
  freshBrowserStorage();
  await queueThroughSaveFlow({ mutationId: "m-1", snapshot: makeSnapshot({ notes: "First pass" }), createdAt: 100 });
  await queueThroughSaveFlow({ mutationId: "m-2", snapshot: makeSnapshot({ notes: "Second pass", status: "completed", checklist: [{ id: "inspect", done: true }, { id: "safety", done: true }, { id: "record", done: true }] }), createdAt: 200 });

  const queue = await getOutbox();
  assert.equal(queue.length, 2);
  assert.deepEqual(queue.map(entry => entry.baseVersion), [4, 5], "second save chains onto the first");

  const respond = makeServerRespond();
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: (item, photos) => respond(item, photos, respond.calls),
    photoToDataUrl,
    onEvent: () => {}
  });

  assert.equal(respond.calls.length, 2);
  assert.deepEqual(respond.calls.map(call => call.item.mutationId), ["m-1", "m-2"]);
  assert.deepEqual(respond.calls.map(call => call.item.baseVersion), [4, 5], "each mutation submits the version it was captured against");
  assert.equal(respond.calls[0].item.snapshot.notes, "First pass");
  assert.equal(respond.calls[1].item.snapshot.notes, "Second pass");
  assert.equal((await getOutbox()).length, 0);
  const cached = await getOrder("order-1");
  assert.equal(cached.version, 6, "both mutations applied server-side");
  assert.equal(cached.notes, "Second pass");
});

// ── 9. Sequential baseVersion handling ────────────────────────────────────────

test("each acknowledgement rebases the remaining mutations of that work order to the server version", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", baseVersion: 4, createdAt: 100 });
  await seedEntry({ mutationId: "m-2", baseVersion: 5, createdAt: 200 });
  await seedEntry({ mutationId: "m-3", baseVersion: 6, createdAt: 300 });

  const respond = makeServerRespond();
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: (item, photos) => respond(item, photos, respond.calls),
    photoToDataUrl,
    onEvent: () => {}
  });

  assert.equal(respond.calls.length, 3);
  assert.deepEqual(respond.calls.map(call => call.item.baseVersion), [4, 5, 6], "sequential submissions use sequential baseVersions");
  assert.equal((await getOutbox()).length, 0);
});

test("a version jump during acknowledgement flags the next queued mutation as a conflict inside the same transaction", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", baseVersion: 4, createdAt: 100 });
  await seedEntry({ mutationId: "m-2", baseVersion: 5, createdAt: 200, snapshot: makeSnapshot({ notes: "Second pass" }) });

  const events = [];
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => ({ workOrder: makeOrder({ version: 7, notes: "Two other devices synced first." }) }),
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.deepEqual(events.map(event => event.type), ["synced", "conflict"]);
  assert.equal(events[1].fromRebase, true, "conflict produced by the atomic acknowledgement");
  const queue = await getOutbox();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].mutationId, "m-2");
  assert.equal(queue[0].state, "conflict");
  assert.equal(queue[0].baseVersion, 7, "next mutation re-based onto the jumped version");
  assert.equal(queue[0].serverSnapshot.version, 7);
  assert.deepEqual(queue[0].snapshot, makeSnapshot({ notes: "Second pass" }), "local work retained");
});

// ── 10. Photo blobs retained until the server confirms ────────────────────────

test("photo blobs are retained through offline and retryable failures and deleted only after the server confirms", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", photoIds: ["p-1"] });
  await putPhoto(makePhoto("p-1"));

  let attempts = 0;
  const run = () => runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async (item, photos) => {
      attempts += 1;
      if (attempts === 1) throw new ApiError("No connection to the FieldMesh server.", 0, null);
      if (attempts === 2) throw new ApiError("Each photo must be 3 MB or smaller.", 400, { error: "Each photo must be 3 MB or smaller." });
      assert.equal(photos.length, 1, "the retained blob is still transported on the retry");
      assert.equal(photos[0].data, "data:image/jpeg;base64,AQIDBA==");
      return { workOrder: makeOrder({ version: 5, status: "in_progress", notes: "First field note", checklist: withLabels(makeSnapshot().checklist), photos: [{ id: "server-1", name: "site.jpg", url: "/api/work-orders/order-1/photos/server-1" }] }) };
    },
    photoToDataUrl,
    onEvent: () => {}
  });

  await run();
  assert.equal(attempts, 1);
  assert.ok((await getPhoto("p-1"))?.blob instanceof Blob, "offline: photo still stored");
  assert.equal((await getOutbox())[0].state, "pending", "offline leaves the mutation untouched (no error state)");

  await run();
  assert.equal(attempts, 2);
  assert.ok((await getPhoto("p-1"))?.blob instanceof Blob, "retryable failure: photo still stored");
  assert.equal((await getOutbox())[0].state, "error");

  await run();
  assert.equal(attempts, 3);
  assert.equal(await getPhoto("p-1"), undefined, "photo deleted only after the server confirmed");
  assert.equal((await getOutbox()).length, 0);
  const cached = await getOrder("order-1");
  assert.equal(cached.photos[0].id, "server-1");
});

// ── Additional atomic-helper guarantees ───────────────────────────────────────

test("an outbox entry already applied by a crashed previous sync (duplicate acknowledgement) is cleared without inventing a conflict", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", baseVersion: 4, photoIds: [] });
  // The server replays the mutation (duplicate: true) and returns its current
  // state, which has moved on to version 9 through other devices.
  const events = [];
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => ({ workOrder: makeOrder({ version: 9, status: "in_progress", notes: "Server current state" }) }),
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.deepEqual(events.map(event => event.type), ["synced"], "no conflict without a later queued mutation");
  assert.equal((await getOutbox()).length, 0);
  const cached = await getOrder("order-1");
  assert.equal(cached.version, 9);
  assert.equal(cached.notes, "Server current state");
});

test("rebasing after an acknowledgement leaves other work orders untouched", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", baseVersion: 4, createdAt: 100 });
  await seedEntry({ mutationId: "m-other", workOrderId: "order-2", baseVersion: 9, createdAt: 150 });
  await seedEntry({ mutationId: "m-2", baseVersion: 5, createdAt: 200 });

  await acknowledgeOutboxMutation(await getOutbox().then(queue => queue.find(entry => entry.mutationId === "m-1")), makeOrder({ version: 5 }));

  const queue = await getOutbox();
  const other = queue.find(entry => entry.mutationId === "m-other");
  const next = queue.find(entry => entry.mutationId === "m-2");
  assert.equal(other.baseVersion, 9, "other work order untouched");
  assert.equal(other.state, "pending");
  assert.equal(next.baseVersion, 5, "same-work-order mutation re-based to the server version");
  const cachedOther = await getOrder("order-2");
  assert.equal(cachedOther, undefined, "no phantom cache entries for other work orders");
});

test("an offline server error stops the sync loop so later mutations keep their original order in the queue", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", createdAt: 100 });
  await seedEntry({ mutationId: "m-2", createdAt: 200, snapshot: makeSnapshot({ notes: "Second pass" }) });

  const events = [];
  let submitCalls = 0;
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => { submitCalls += 1; throw new ApiError("No connection to the FieldMesh server.", 0, null); },
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.equal(submitCalls, 1, "loop stops on the network failure");
  assert.deepEqual(events.map(event => event.type), ["offline"]);
  const queue = await getOutbox();
  assert.equal(queue.length, 2, "both mutations kept");
  assert.deepEqual(queue.map(entry => entry.mutationId).sort(), ["m-1", "m-2"]);
  assert.deepEqual(queue.map(entry => entry.state), ["pending", "pending"], "no artificial error states on a network failure");
});

test("an unauthenticated server response stops the loop but keeps every mutation for after re-login", async () => {
  freshBrowserStorage();
  await seedEntry({ mutationId: "m-1", createdAt: 100 });
  await seedEntry({ mutationId: "m-2", createdAt: 200, photoIds: ["p-1"] });
  await putPhoto(makePhoto("p-1"));

  const events = [];
  let submitCalls = 0;
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: async () => { submitCalls += 1; throw new ApiError("Sign in again.", 401, null); },
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.equal(submitCalls, 1);
  assert.deepEqual(events.map(event => event.type), ["unauthenticated"]);
  assert.equal((await getOutbox()).length, 2, "mutations survive the session loss");
  assert.ok(await getPhoto("p-1"), "photos survive the session loss");
});

// ── 16. Offline photo linkage across an app restart ───────────────────────────
// Regression for the release-verification finding: saveFieldWork() built the
// enqueueFieldUpdate draft WITHOUT photoIds, so the photos were stored in the
// photos store but the outbox entry never referenced them. The queued photos
// vanished from the UI after a reload, were never delivered to the server and
// were never cleaned up — silent photo loss on every offline save with photos.

test("photos attached offline stay linked to their queued mutation across an app restart and sync after reconnection", async () => {
  freshBrowserStorage();
  const photos = [makePhoto("p-1", "first.jpg"), makePhoto("p-2", "second.jpg")];
  const entry = await queueThroughSaveFlow({ mutationId: "m-1", photos });

  assert.deepEqual(entry.photoIds, ["p-1", "p-2"],
    "enqueueFieldUpdate must reference every stored photo id on the created entry");

  // Simulate an app restart: all state is re-read from IndexedDB exactly like
  // App.jsx does after a reload (readLocal + the queued-photo effect).
  const persisted = await getOutbox();
  const queued = persisted.find(item => item.mutationId === "m-1");
  assert.ok(queued, "the mutation survives the restart");
  assert.deepEqual(queued.photoIds, ["p-1", "p-2"], "photo links survive the restart");
  assert.deepEqual(
    (await Promise.all(queued.photoIds.map(id => getPhoto(id)))).map(photo => photo?.name),
    ["first.jpg", "second.jpg"],
    "every linked photo blob is still present after the restart"
  );

  // Reconnect: the sync engine delivers exactly those photos to the server.
  const respond = makeServerRespond();
  const events = [];
  await runOutboxSync({
    storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
    submit: (item, delivered) => respond(item, delivered),
    photoToDataUrl,
    onEvent: event => events.push(event)
  });

  assert.deepEqual(events.map(event => event.type), ["synced"]);
  assert.deepEqual(respond.calls[0].photos.map(photo => photo.name), ["first.jpg", "second.jpg"],
    "the queued photos are delivered to the server after reconnection");
  assert.equal((await getOutbox()).length, 0, "the acknowledged mutation is removed");
  assert.equal(await getPhoto("p-1"), undefined, "delivered photos are cleaned up");
});
