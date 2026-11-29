function byCreationTime(left, right) {
  return left.createdAt - right.createdAt || left.mutationId.localeCompare(right.mutationId);
}

export function createFieldUpdateEntry({
  workOrderId,
  mutationId,
  baseVersion,
  snapshot,
  photoIds = [],
  createdAt = Date.now(),
  existingEntries = []
}) {
  const previous = existingEntries
    .filter(entry => entry.workOrderId === workOrderId)
    .sort(byCreationTime)
    .at(-1);

  return {
    mutationId,
    workOrderId,
    baseVersion: previous ? previous.baseVersion + 1 : baseVersion,
    snapshot,
    photoIds: [...new Set(photoIds)],
    state: "pending",
    createdAt: Math.max(createdAt, (previous?.createdAt ?? 0) + 1)
  };
}

export function rebaseQueuedEntries(entries, { workOrderId, afterCreatedAt, serverVersion }) {
  const ordered = entries.filter(entry => entry.workOrderId === workOrderId).sort(byCreationTime);
  const rebased = new Map();
  let nextVersion = serverVersion;
  let reachedPreviousMutation = false;

  for (const entry of ordered) {
    if (entry.createdAt === afterCreatedAt) {
      reachedPreviousMutation = true;
      continue;
    }
    if (!reachedPreviousMutation || entry.createdAt < afterCreatedAt) continue;
    if (entry.state === "conflict") break;

    rebased.set(entry.mutationId, { ...entry, baseVersion: nextVersion });
    nextVersion += 1;
  }

  return entries.map(entry => rebased.get(entry.mutationId) || entry);
}
