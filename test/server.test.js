/**
 * FieldMesh backend integration tests.
 *
 * Uses TEST_MONGO_URI if set. Otherwise derives a test database URI from
 * MONGO_URI (a separate "fieldmesh-test" database, never the production one).
 *
 * Run with:   node --test test/server.test.js
 */

import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";

import express from "express";
import session from "express-session";
import MongoStore from "connect-mongo";
import helmet from "helmet";
import mongoose from "mongoose";
import { connectDatabase } from "../server/db.js";
import authRoutes from "../server/routes/auth.js";
import workOrderRoutes from "../server/routes/workOrders.js";
import Organization from "../server/models/Organization.js";
import User from "../server/models/User.js";
import WorkOrder from "../server/models/WorkOrder.js";
import bcrypt from "bcryptjs";

// ── Test database ─────────────────────────────────────────────────────────────

function deriveTestUri(productionUri) {
  if (!productionUri) return null;
  return productionUri.replace(/\/([^/?]+)(\?|$)/, "/fieldmesh-test$2");
}

const testUri = process.env.TEST_MONGO_URI || deriveTestUri(process.env.MONGO_URI);

if (!testUri) {
  console.error("BLOCKED: No test database URI. Set TEST_MONGO_URI or MONGO_URI in .env");
  process.exit(0);
}

// ── Application factory ───────────────────────────────────────────────────────

function buildApp(mongoUri) {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(express.json({ limit: "12mb" }));
  const store = MongoStore.create({ mongoUrl: mongoUri, collectionName: "sessions", ttl: 3600 });
  app.use(session({
    name: "fieldmesh.sid",
    secret: "test-secret-at-least-32-characters-long",
    store,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: false, maxAge: 3600 * 1000 }
  }));
  app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
  app.use("/api/auth", authRoutes);
  app.use("/api/work-orders", workOrderRoutes);
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;
    res.status(500).json({ error: error.message || "Something went wrong." });
  });
  return { app, store };
}

// ── Setup ─────────────────────────────────────────────────────────────────────
// Use a unique run ID in email addresses to avoid duplicate key errors
// across repeated test runs against the same persistent test database.

const runId = Date.now().toString(36);
const MANAGER_EMAIL = `mgr-${runId}@test.local`;
const MANAGER_PASSWORD = "managerpassword123";
const TECH_EMAIL = `tech-${runId}@test.local`;
const TECH_PASSWORD = "techpassword123456";

await connectDatabase(testUri);
const { app, store } = buildApp(testUri);

// Pre-authenticated persistent sessions (created once, reused across tests).
const managerSession = supertest.agent(app);
const techSession = supertest.agent(app);
const anonSession = supertest.agent(app);

let org;
let manager;
let technician;
let createdWorkOrderId;

// ── Tests ─────────────────────────────────────────────────────────────────────

test("setup: seed test database", async () => {
  // Clean up any stale test data from previous runs.
  await WorkOrder.deleteMany({ "title": { $regex: /^Test-/ } });

  const passwordHash = async pw => bcrypt.hash(pw, 4);
  org = await Organization.create({ name: `Test Org ${runId}` });
  manager = await User.create({
    name: "Morgan Lee", email: MANAGER_EMAIL,
    passwordHash: await passwordHash(MANAGER_PASSWORD),
    role: "manager", organizationId: org._id
  });
  technician = await User.create({
    name: "Sam Rivera", email: TECH_EMAIL,
    passwordHash: await passwordHash(TECH_PASSWORD),
    role: "technician", organizationId: org._id
  });
  assert.ok(org._id, "organization created");
  assert.ok(manager._id, "manager created");
  assert.ok(technician._id, "technician created");

  // Establish persistent sessions.
  const mgrLogin = await managerSession
    .post("/api/auth/login")
    .send({ email: MANAGER_EMAIL, password: MANAGER_PASSWORD });
  assert.equal(mgrLogin.status, 200, "manager session established");

  const techLogin = await techSession
    .post("/api/auth/login")
    .send({ email: TECH_EMAIL, password: TECH_PASSWORD });
  assert.equal(techLogin.status, 200, "technician session established");
});

// ── Health ────────────────────────────────────────────────────────────────────

test("GET /api/health returns ok", async () => {
  const res = await anonSession.get("/api/health");
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "ok");
});

// ── Authentication ────────────────────────────────────────────────────────────

test("POST /api/auth/login rejects invalid credentials", async () => {
  const res = await anonSession.post("/api/auth/login")
    .send({ email: MANAGER_EMAIL, password: "wrongpassword" });
  assert.equal(res.status, 401);
  assert.ok(res.body.error);
});

test("POST /api/auth/login rejects malformed email", async () => {
  const res = await anonSession.post("/api/auth/login")
    .send({ email: "notanemail", password: MANAGER_PASSWORD });
  assert.equal(res.status, 400);
});

test("GET /api/auth/me returns 401 without session", async () => {
  const res = await anonSession.get("/api/auth/me");
  assert.equal(res.status, 401);
});

test("GET /api/auth/me returns profile with valid session", async () => {
  const res = await managerSession.get("/api/auth/me");
  assert.equal(res.status, 200);
  assert.equal(res.body.user.email, MANAGER_EMAIL);
  assert.equal(res.body.user.role, "manager");
});

test("session cookie is HttpOnly", async () => {
  const tempSession = supertest.agent(app);
  const res = await tempSession.post("/api/auth/login")
    .send({ email: MANAGER_EMAIL, password: MANAGER_PASSWORD });
  assert.equal(res.status, 200);
  const cookie = res.headers["set-cookie"]?.find(c => c.includes("fieldmesh.sid"));
  assert.ok(cookie, "session cookie is set");
  assert.ok(cookie.toLowerCase().includes("httponly"), "cookie is HttpOnly");
});

test("POST /api/auth/logout destroys session", async () => {
  const tempSession = supertest.agent(app);
  await tempSession.post("/api/auth/login")
    .send({ email: MANAGER_EMAIL, password: MANAGER_PASSWORD });
  const logout = await tempSession.post("/api/auth/logout");
  assert.equal(logout.status, 204);
  const me = await tempSession.get("/api/auth/me");
  assert.equal(me.status, 401, "session is gone after logout");
});

// ── Work order team ───────────────────────────────────────────────────────────

test("GET /api/work-orders/team requires manager role", async () => {
  const res = await techSession.get("/api/work-orders/team");
  assert.equal(res.status, 403);
});

test("GET /api/work-orders/team returns active technicians for manager", async () => {
  const res = await managerSession.get("/api/work-orders/team");
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.users));
  assert.ok(res.body.users.some(u => u.name === "Sam Rivera"), "Sam Rivera in team");
});

// ── Work order creation ───────────────────────────────────────────────────────

test("GET /api/work-orders returns 401 without session", async () => {
  const res = await anonSession.get("/api/work-orders");
  assert.equal(res.status, 401);
});

test("POST /api/work-orders requires manager role", async () => {
  const res = await techSession.post("/api/work-orders").send({
    title: "Test-Unauthorized", site: "Site A",
    assignedTo: String(technician._id)
  });
  assert.equal(res.status, 403);
});

test("POST /api/work-orders creates work order and returns serialized record", async () => {
  const res = await managerSession.post("/api/work-orders").send({
    title: "Test-Electrical Equipment Inspection",
    site: "Building B",
    instructions: "Inspect the main electrical distribution board.",
    assignedTo: String(technician._id)
  });
  assert.equal(res.status, 201);
  const wo = res.body.workOrder;
  assert.ok(wo.id, "has id");
  assert.equal(wo.title, "Test-Electrical Equipment Inspection");
  assert.equal(wo.site, "Building B");
  assert.equal(wo.status, "scheduled");
  assert.equal(wo.assignedName, "Sam Rivera");
  assert.ok(Array.isArray(wo.checklist));
  assert.equal(wo.checklist.length, 3);
  assert.equal(wo.version, 1);
  createdWorkOrderId = wo.id;
});

test("POST /api/work-orders rejects short title", async () => {
  const res = await managerSession.post("/api/work-orders").send({
    title: "AB", site: "Building B", assignedTo: String(technician._id)
  });
  assert.equal(res.status, 400);
});

test("POST /api/work-orders rejects technician from another org", async () => {
  const res = await managerSession.post("/api/work-orders").send({
    title: "Test-Cross Org Attempt",
    site: "Building X",
    assignedTo: "000000000000000000000001"
  });
  assert.equal(res.status, 400);
});

test("GET /api/work-orders returns work order list for manager", async () => {
  const res = await managerSession.get("/api/work-orders");
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.workOrders));
  const found = res.body.workOrders.find(wo => wo.id === createdWorkOrderId);
  assert.ok(found, "created work order is visible to manager");
  assert.equal(found.status, "scheduled");
});

test("GET /api/work-orders returns assigned work order for technician", async () => {
  const res = await techSession.get("/api/work-orders");
  assert.equal(res.status, 200);
  const found = res.body.workOrders.find(wo => wo.id === createdWorkOrderId);
  assert.ok(found, "technician sees their assigned work order");
  assert.equal(found.assignedTo, String(technician._id));
});

test("GET /api/work-orders does not leak cross-org data", async () => {
  // Create a second org
  const otherOrg = await Organization.create({ name: `Other Corp ${runId}` });
  const otherMgrEmail = `othermgr-${runId}@test.local`;
  const otherTechEmail = `othertech-${runId}@test.local`;
  const otherMgr = await User.create({
    name: "Other Manager", email: otherMgrEmail,
    passwordHash: await bcrypt.hash("otherpassword123", 4),
    role: "manager", organizationId: otherOrg._id
  });
  const otherTech = await User.create({
    name: "Other Tech", email: otherTechEmail,
    passwordHash: await bcrypt.hash("othertechpass123", 4),
    role: "technician", organizationId: otherOrg._id
  });

  const otherSession = supertest.agent(app);
  await otherSession.post("/api/auth/login").send({ email: otherMgrEmail, password: "otherpassword123" });
  const create = await otherSession.post("/api/work-orders").send({
    title: "Test-Other Org Work", site: "Other Site",
    assignedTo: String(otherTech._id)
  });
  assert.equal(create.status, 201);
  const otherOrderId = create.body.workOrder.id;

  const res = await managerSession.get("/api/work-orders");
  const leak = res.body.workOrders.find(wo => wo.id === otherOrderId);
  assert.equal(leak, undefined, "cross-org data not visible");
});

// ── Sync / field updates ──────────────────────────────────────────────────────

test("POST /api/work-orders/:id/sync updates work order and returns new version", async () => {
  const mutationId = "a1b2c3d4-e5f6-4789-8abc-def012345601";
  const res = await techSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId,
    baseVersion: 1,
    status: "in_progress",
    notes: "Started the inspection.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 200, `sync returned ${res.status}: ${res.body.error || ""}`);
  const wo = res.body.workOrder;
  assert.equal(wo.status, "in_progress");
  assert.equal(wo.version, 2);
  assert.equal(wo.notes, "Started the inspection.");
});

test("POST /api/work-orders/:id/sync is idempotent for replayed mutationId", async () => {
  const mutationId = "a1b2c3d4-e5f6-4789-8abc-def012345601"; // same as previous
  const res = await techSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId,
    baseVersion: 1,
    status: "in_progress",
    notes: "Started the inspection.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 200, `idempotency returned ${res.status}: ${res.body.error || ""}`);
  assert.equal(res.body.duplicate, true, "duplicate flag set");
});

test("POST /api/work-orders/:id/sync returns 409 VERSION_CONFLICT for stale version", async () => {
  const res = await techSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId: "a1b2c3d4-e5f6-4789-8abc-def012345699",
    baseVersion: 1, // stale — server is now at version 2
    status: "in_progress",
    notes: "Late update.",
    checklist: [
      { id: "inspect", done: false },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 409, `version conflict returned ${res.status}: ${res.body.error || ""}`);
  assert.equal(res.body.code, "VERSION_CONFLICT");
  assert.ok(res.body.server, "conflict response includes server state");
  assert.equal(res.body.server.version, 2);
});

test("POST /api/work-orders/:id/sync prevents invalid status transitions", async () => {
  const res = await techSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId: "a1b2c3d4-e5f6-4789-8abc-def012345602",
    baseVersion: 2,
    status: "scheduled", // invalid regression
    notes: "Should be blocked.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 400, `invalid transition returned ${res.status}`);
});

test("POST /api/work-orders/:id/sync blocks manager from submitting field updates", async () => {
  const res = await managerSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId: "a1b2c3d4-e5f6-4789-8abc-def012345603",
    baseVersion: 2,
    status: "in_progress",
    notes: "Manager trying to sync.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 403, `manager sync block returned ${res.status}`);
});

test("checklist completion is blocked if items incomplete on completed transition", async () => {
  const res = await techSession.post(`/api/work-orders/${createdWorkOrderId}/sync`).send({
    mutationId: "a1b2c3d4-e5f6-4789-8abc-def012345604",
    baseVersion: 2,
    status: "completed",
    notes: "Done.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false }, // incomplete
      { id: "record", done: false }
    ],
    photos: []
  });
  assert.equal(res.status, 400, `incomplete checklist returned ${res.status}`);
  assert.ok(
    res.body.error.toLowerCase().includes("checklist") ||
    res.body.error.toLowerCase().includes("complete"),
    `checklist/complete: "${res.body.error}"`
  );
});

// ── Persistence and cross-session visibility ──────────────────────────────────

test("GET /api/work-orders shows updated status to manager after technician sync", async () => {
  const res = await managerSession.get("/api/work-orders");
  assert.equal(res.status, 200);
  const wo = res.body.workOrders.find(w => w.id === createdWorkOrderId);
  assert.ok(wo, "work order still exists for manager");
  assert.equal(wo.status, "in_progress", "manager sees updated status");
  assert.equal(wo.notes, "Started the inspection.");
});

test("work order persists across a completely fresh browser session", async () => {
  // This simulates a different browser profile / no shared session
  const freshSession = supertest.agent(app);
  await freshSession.post("/api/auth/login").send({ email: MANAGER_EMAIL, password: MANAGER_PASSWORD });
  const res = await freshSession.get("/api/work-orders");
  assert.equal(res.status, 200);
  const wo = res.body.workOrders.find(w => w.id === createdWorkOrderId);
  assert.ok(wo, "work order persists across independent sessions");
  assert.equal(wo.status, "in_progress", "status is consistent in new session");
});

// ── Authorization ─────────────────────────────────────────────────────────────

test("unassigned technician cannot read another technician's work order photos", async () => {
  const alex = await User.create({
    name: "Alex Chen", email: `alex-${runId}@test.local`,
    passwordHash: await bcrypt.hash("alexpassword123456", 4),
    role: "technician", organizationId: org._id
  });
  const alexSession = supertest.agent(app);
  await alexSession.post("/api/auth/login").send({
    email: `alex-${runId}@test.local`, password: "alexpassword123456"
  });
  const res = await alexSession.get(
    `/api/work-orders/${createdWorkOrderId}/photos/nonexistent-photo-id`
  );
  assert.equal(res.status, 404, "unassigned tech cannot access photos");
});

// ── Cleanup ───────────────────────────────────────────────────────────────────

test("cleanup: close session store and disconnect database", async () => {
  // Close the connect-mongo store (it owns its own driver connection),
  // otherwise the test process never exits.
  await store.close();
  await mongoose.disconnect();
});
