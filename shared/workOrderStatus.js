export const WORK_ORDER_STATUSES = Object.freeze([
  "scheduled",
  "in_progress",
  "completed"
]);

export const workOrderStatusLabels = Object.freeze({
  scheduled: "Scheduled",
  in_progress: "In Progress",
  completed: "Completed"
});

const allowedTransitions = Object.freeze({
  scheduled: Object.freeze(["scheduled", "in_progress", "completed"]),
  in_progress: Object.freeze(["in_progress", "completed"]),
  completed: Object.freeze(["completed"])
});

export function canTransitionWorkOrderStatus(currentStatus, nextStatus) {
  return allowedTransitions[currentStatus]?.includes(nextStatus) ?? false;
}
