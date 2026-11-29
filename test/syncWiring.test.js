/**
 * Synchronization wiring guard tests.
 *
 * Guards against the class of bug where a synchronization module calls an
 * IndexedDB helper that it never imported (the reported case: App.jsx called
 * putOutbox() without importing it, which crashed the sync loop exactly when
 * a 409 conflict or a retryable error occurred). Also verifies that both sync
 * entry points (App.jsx foreground sync and sw.js Background Sync) delegate to
 * the shared, atomic sync engine instead of hand-rolled loops.
 *
 * These checks read the sources as text, so no DOM/JSX tooling is needed.
 *
 * Run with: node --test test/syncWiring.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = relative => readFileSync(new URL(relative, import.meta.url), "utf8");

const offlineDbSource = read("../src/offlineDb.js");
const offlineDbExports = [...offlineDbSource.matchAll(/export (?:async )?(?:function|const) ([A-Za-z0-9_]+)/g)].map(match => match[1]);
assert.ok(offlineDbExports.includes("putOutbox"), "offlineDb exports putOutbox (sanity check for this guard)");

const syncEntryPoints = [
  { file: "../src/App.jsx", label: "src/App.jsx" },
  { file: "../src/sw.js", label: "src/sw.js" }
];

function parseSource(source) {
  const importMatch = source.match(/import\s*\{([^}]+)\}\s*from\s*"\.\/offlineDb\.js"/);
  const imported = importMatch ? importMatch[1].split(",").map(name => name.trim()).filter(Boolean) : [];
  const body = source.replace(/import[\s\S]*?from\s*"[^"]+";/g, "");
  return { imported, body };
}

for (const { file, label } of syncEntryPoints) {
  test(`${label} imports every offlineDb helper it references (guards the missing putOutbox import bug)`, () => {
    const source = read(file);
    const { imported, body } = parseSource(source);
    for (const name of offlineDbExports) {
      const referenced = new RegExp(`\\b${name}\\b`).test(body);
      if (referenced) {
        assert.ok(imported.includes(name), `${label} references ${name} but does not import it from offlineDb.js`);
      }
    }
  });

  test(`${label} never imports an offlineDb helper it does not use`, () => {
    const source = read(file);
    const { imported, body } = parseSource(source);
    for (const name of imported) {
      assert.ok(offlineDbExports.includes(name), `${label} imports unknown helper ${name}`);
      assert.ok(new RegExp(`\\b${name}\\b`).test(body), `${label} imports ${name} but never uses it`);
    }
  });

  test(`${label} delegates synchronization to the shared atomic sync engine`, () => {
    const source = read(file);
    assert.match(source, /import\s*\{\s*runOutboxSync\s*\}\s*from\s*"\.\/syncEngine\.js"/, "imports runOutboxSync from src/syncEngine.js");
    assert.match(source, /runOutboxSync\(/, "calls runOutboxSync");
    assert.match(source, /acknowledgeOutboxMutation/, "uses the atomic acknowledgement helper");
  });
}

test("App.jsx resolves conflicts through the atomic resolveQueuedWorkOrderConflict helper", () => {
  const source = read("../src/App.jsx");
  assert.match(source, /resolveQueuedWorkOrderConflict\(/, "conflict resolution uses the atomic helper");
  assert.match(source, /enqueueFieldUpdate\(/, "field updates are enqueued atomically");
  assert.match(source, /replaceCachedData\(/, "server refreshes replace cached data atomically");
  // The old hand-rolled success path (three separate IndexedDB writes) must not return.
  assert.doesNotMatch(source, /deleteOutbox\(item\.mutationId\)/, "no non-atomic outbox deletion in the sync loop");
  assert.doesNotMatch(source, /await putOrder\(result\.workOrder\);\s*await deleteOutbox/, "no putOrder/deleteOutbox race in the sync loop");
});

test("sw.js no longer duplicates the sync loop with its own non-atomic success path", () => {
  const source = read("../src/sw.js");
  assert.doesNotMatch(source, /await putOrder\(result\.workOrder\);\s*await deleteOutbox\(item\.mutationId\)/, "success path must go through acknowledgeOutboxMutation");
  assert.doesNotMatch(source, /addEventListener\("fetch"/, "no unexpected fetch handler in the worker");
});

test("App.jsx passes the attached photo ids into the enqueueFieldUpdate draft (guards the offline photo-loss bug)", () => {
  // Release-verification finding: the draft omitted photoIds, so attached
  // photos were stored in IndexedDB but never referenced by the outbox entry —
  // they vanished from the UI after a reload, were never uploaded and were
  // never cleaned up. The draft and the photo records must travel together.
  const source = read("../src/App.jsx");
  const call = source.match(/enqueueFieldUpdate\(\{[\s\S]*?\n\s{6}\}\);/);
  assert.ok(call, "App.jsx calls enqueueFieldUpdate in saveFieldWork");
  assert.match(call[0], /draft:\s*\{[\s\S]*?photoIds:\s*newPhotos\.map\(photo => photo\.id\)/,
    "the draft must carry photoIds derived from the same photos that are stored");
  assert.match(call[0], /photos:\s*newPhotos/,
    "the photo blobs must be stored in the same transaction as the entry");
});

test("offlineDb exports the four atomic helpers the sync flows rely on", () => {
  for (const helper of ["enqueueFieldUpdate", "acknowledgeOutboxMutation", "resolveQueuedWorkOrderConflict", "replaceCachedData"]) {
    assert.ok(offlineDbExports.includes(helper), `${helper} is exported`);
  }
});
