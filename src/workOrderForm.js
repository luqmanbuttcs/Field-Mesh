export function createTechnicianForm(order) {
  return {
    status: order.status,
    notes: order.notes || "",
    checklist: order.checklist.map(item => ({ ...item }))
  };
}
