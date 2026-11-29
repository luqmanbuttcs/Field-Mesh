import test from "node:test";
import assert from "node:assert/strict";
import { createFieldUpdateEntry, rebaseQueuedEntries } from "../src/outboxQueue.js";

const update = (overrides = {}) => ({
  workOrderId: "order-1",
  mutationId: "mutation-1",
  baseVersion: 4,
  snapshot: { status: "in_progress", notes: "First pass", checklist: [] },
  photoIds: ["photo-1"],
  createdAt: 100,
  existingEntries: [],
  ...overrides
});

test("separate saves create ordered mutations with separate photo deltas", () => {
  const first = createFieldUpdateEntry(update());
  const second = createFieldUpdateEntry(update({
    mutationId: "mutation-2",
    baseVersion: 4,
    snapshot: { status: "in_progress", notes: "Second pass", checklist: [] },
    photoIds: ["photo-2"],
    createdAt: 100,
    existingEntries: [first]
  }));

  assert.equal(first.baseVersion, 4);
  assert.equal(second.baseVersion, 5);
  assert.ok(second.createdAt > first.createdAt);
  assert.deepEqual(first.photoIds, ["photo-1"]);
  assert.deepEqual(second.photoIds, ["photo-2"]);
});

test("a successful earlier mutation rebases later operations for that work order", () => {
  const first = createFieldUpdateEntry(update());
  const second = createFieldUpdateEntry(update({ mutationId: "mutation-2", existingEntries: [first], createdAt: 101 }));
  const third = createFieldUpdateEntry(update({ mutationId: "mutation-3", existingEntries: [first, second], createdAt: 102 }));
  const rebased = rebaseQueuedEntries([first, second, third], {
    workOrderId: "order-1",
    afterCreatedAt: first.createdAt,
    serverVersion: 5
  });

  assert.deepEqual(rebased.map(entry => entry.baseVersion), [4, 5, 6]);
});

test("queue version rebasing leaves other work orders untouched", () => {
  const first = createFieldUpdateEntry(update());
  const other = createFieldUpdateEntry(update({ workOrderId: "order-2", mutationId: "mutation-other", baseVersion: 9, createdAt: 101 }));
  const next = createFieldUpdateEntry(update({ mutationId: "mutation-2", existingEntries: [first], createdAt: 102 }));
  const rebased = rebaseQueuedEntries([first, other, next], {
    workOrderId: "order-1",
    afterCreatedAt: first.createdAt,
    serverVersion: 5
  });

  assert.deepEqual(rebased.map(entry => entry.baseVersion), [4, 9, 5]);
});
