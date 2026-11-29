import test from "node:test";
import assert from "node:assert/strict";
import {
  WORK_ORDER_STATUSES,
  canTransitionWorkOrderStatus
} from "../shared/workOrderStatus.js";
import { createTechnicianForm } from "../src/workOrderForm.js";

test("work order status values use the canonical lifecycle", () => {
  assert.deepEqual(WORK_ORDER_STATUSES, ["scheduled", "in_progress", "completed"]);
});

test("technician form preserves a scheduled work order status", () => {
  const form = createTechnicianForm({
    status: "scheduled",
    notes: "",
    checklist: [{ id: "inspect", label: "Inspect the equipment", done: false }]
  });

  assert.equal(form.status, "scheduled");
});

test("status transitions progress without reopening completed work", () => {
  assert.equal(canTransitionWorkOrderStatus("scheduled", "scheduled"), true);
  assert.equal(canTransitionWorkOrderStatus("scheduled", "in_progress"), true);
  assert.equal(canTransitionWorkOrderStatus("scheduled", "completed"), true);
  assert.equal(canTransitionWorkOrderStatus("in_progress", "completed"), true);
  assert.equal(canTransitionWorkOrderStatus("completed", "completed"), true);
  assert.equal(canTransitionWorkOrderStatus("in_progress", "scheduled"), false);
  assert.equal(canTransitionWorkOrderStatus("completed", "in_progress"), false);
  assert.equal(canTransitionWorkOrderStatus("unknown", "scheduled"), false);
});
