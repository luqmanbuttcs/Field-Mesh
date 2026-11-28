export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  let response;
  try {
    response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  } catch {
    throw new ApiError("No connection to the FieldMesh server.", 0, null);
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || "The request could not be completed.", response.status, data);
  return data;
}

export const api = {
  me: () => request("/api/auth/me"),
  login: credentials => request("/api/auth/login", { method: "POST", body: JSON.stringify(credentials) }),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  workOrders: () => request("/api/work-orders"),
  team: () => request("/api/work-orders/team"),
  createWorkOrder: input => request("/api/work-orders", { method: "POST", body: JSON.stringify(input) }),
  syncWorkOrder: (id, update) => request(`/api/work-orders/${encodeURIComponent(id)}/sync`, { method: "POST", body: JSON.stringify(update) })
};
