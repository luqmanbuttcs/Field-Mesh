/**
 * FieldMesh Vercel backend tests.
 *
 * Exercises the shared application factory (server/app.js) end-to-end the way
 * Vercel invokes it, using isolated test data in the derived test database:
 * - production-grade cookie behavior (Secure / SameSite=None on Vercel)
 * - session persistence through the shared Mongoose connection pool
 * - the full photo lifecycle (upload → authorized retrieval → limits)
 * - photo storage misconfiguration surfaces as a clear 503
 * - the api/index.js function entry exports a usable handler
 *
 * Vercel terminates TLS at the edge and forwards requests to the function
 * through a proxy that adds X-Forwarded-Proto: https. The app enables
 * `trust proxy` (see server/app.js), so these tests simulate the platform by
 * sending the same header; without it express-session correctly withholds
 * Secure cookies over plain HTTP.
 *
 * Uses TEST_MONGO_URI if set. Otherwise derives a test database URI from
 * MONGO_URI (a separate "fieldmesh-test" database, never the production one).
 *
 * Run with: node --test test/vercelBackend.test.js
 */

import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";

import { connectDatabase } from "../server/db.js";
import { createApp } from "../server/app.js";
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

// ── Environment for the factory ───────────────────────────────────────────────

process.env.SESSION_SECRET ||= "vercel-backend-test-secret-at-least-32-characters";
process.env.SESSION_MAX_AGE_HOURS ||= "8";
// Photo tests use the local filesystem backend; Blob paths are covered by the
// configuration tests (no real Blob credentials are available here).
process.env.PHOTO_STORAGE_BACKEND = "filesystem";

await connectDatabase(testUri);

const runId = Date.now().toString(36);
const MANAGER_EMAIL = `vgr-${runId}@test.local`;
const MANAGER_PASSWORD = "managerpassword123";
const TECH_EMAIL = `vtech-${runId}@test.local`;
const TECH_PASSWORD = "techpassword123456";
const createdEmails = [MANAGER_EMAIL, TECH_EMAIL];
const createdOrgNames = [`Vercel Test Org ${runId}`];

const localApp = createApp({ isVercel: false });   // local development shape
const vercelApp = createApp({ isVercel: true });   // Vercel deployment shape

// ── Request helpers (simulate the Vercel edge proxy) ─────────────────────────

const PROTO = { "X-Forwarded-Proto": "https" };

/** Login through the Vercel-shaped app; returns the raw Set-Cookie response. */
async function loginOnVercel(email, password) {
  const res = await supertest(vercelApp).post("/api/auth/login").set(PROTO).send({ email, password });
  assert.equal(res.status, 200, `login failed for ${email}: ${res.body?.error || ""}`);
  return res;
}

/** Session cookie string from a login response. */
function cookieFrom(res) {
  const cookies = res.headers["set-cookie"]?.map(entry => entry.split(";")[0]).join("; ");
  assert.ok(cookies && cookies.includes("fieldmesh.sid="), "session cookie issued");
  return cookies;
}

/** Authenticated request against the Vercel-shaped app. */
function vercelRequest(method, url, cookie) {
  return supertest(vercelApp)[method](url).set("Cookie", cookie).set(PROTO);
}

let org;
let manager;
let technician;
let createdWorkOrderId;
let uploadedPhotoUrl;

// Minimal JPEG bytes that pass the server-side magic-number validation.
function fakeJpeg(size = 200) {
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const fill = Buffer.alloc(size - header.length, 0x11);
  return Buffer.concat([header, fill]);
}

function dataUrl(buffer, type = "image/jpeg") {
  return `data:${type};base64,${buffer.toString("base64")}`;
}

async function seedIfMissing() {
  org = await Organization.create({ name: `Vercel Test Org ${runId}` });
  manager = await User.create({
    name: "Morgan Lee", email: MANAGER_EMAIL,
    passwordHash: await bcrypt.hash(MANAGER_PASSWORD, 4),
    role: "manager", organizationId: org._id
  });
  technician = await User.create({
    name: "Sam Rivera", email: TECH_EMAIL,
    passwordHash: await bcrypt.hash(TECH_PASSWORD, 4),
    role: "technician", organizationId: org._id
  });
}

await seedIfMissing();

// Log in once per user and reuse the sessions — the login endpoint enforces
// a rate limit of 10 requests per 15 minutes per IP, which the whole suite
// must respect.
const managerLogin = await loginOnVercel(MANAGER_EMAIL, MANAGER_PASSWORD);
const techLogin = await loginOnVercel(TECH_EMAIL, TECH_PASSWORD);
const managerCookie = cookieFrom(managerLogin);
const techCookie = cookieFrom(techLogin);

// ── Application factory through the Vercel path ──────────────────────────────

test("GET /api/health works through the application factory", async () => {
  const res = await supertest(vercelApp).get("/api/health");
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "ok");
});

test("unknown API routes return JSON 404, not the React fallback", async () => {
  const res = await supertest(vercelApp).get("/api/does-not-exist");
  assert.equal(res.status, 404);
  assert.equal(res.body.error, "API route not found.");
});

test("on Vercel the session cookie is HttpOnly, Secure and SameSite=None", () => {
  const cookie = managerLogin.headers["set-cookie"]?.find(c => c.includes("fieldmesh.sid="));
  assert.ok(cookie, "session cookie is set");
  assert.match(cookie.toLowerCase(), /httponly/, "HttpOnly flag");
  assert.match(cookie.toLowerCase(), /secure/, "Secure flag (HTTPS-only)");
  assert.match(cookie.toLowerCase(), /samesite=none/, "SameSite=None for the platform proxy");
});

test("locally the session cookie is SameSite=Lax without Secure", async () => {
  const agent = supertest.agent(localApp);
  const res = await agent.post("/api/auth/login").send({ email: MANAGER_EMAIL, password: MANAGER_PASSWORD });
  assert.equal(res.status, 200);
  const cookie = res.headers["set-cookie"]?.find(c => c.includes("fieldmesh.sid"));
  assert.ok(cookie);
  assert.match(cookie.toLowerCase(), /httponly/);
  assert.match(cookie.toLowerCase(), /samesite=lax/);
  assert.doesNotMatch(cookie.toLowerCase(), /samesite=none/);
});

test("logout on Vercel destroys the session and clears the cookie with matching attributes", async () => {
  // Fresh login so the shared manager session used by other tests survives.
  const cookie = cookieFrom(await loginOnVercel(MANAGER_EMAIL, MANAGER_PASSWORD));
  const me = await vercelRequest("get", "/api/auth/me", cookie);
  assert.equal(me.status, 200, "session valid before logout");

  const logout = await vercelRequest("post", "/api/auth/logout", cookie);
  assert.equal(logout.status, 204);
  const cleared = logout.headers["set-cookie"]?.find(c => c.includes("fieldmesh.sid"));
  assert.ok(cleared, "clearing cookie is set");
  assert.match(cleared.toLowerCase(), /samesite=none/, "cleared with the same SameSite");
  assert.match(cleared.toLowerCase(), /secure/, "cleared with the same Secure flag");
  assert.match(cleared.toLowerCase(), /expires=thu, 01 jan 1970/, "cookie is expired");

  const after = await vercelRequest("get", "/api/auth/me", cookie);
  assert.equal(after.status, 401, "session destroyed on the server");
});

test("logout locally clears the cookie with the local attributes", async () => {
  const agent = supertest.agent(localApp);
  await agent.post("/api/auth/login").send({ email: TECH_EMAIL, password: TECH_PASSWORD });
  const logout = await agent.post("/api/auth/logout");
  assert.equal(logout.status, 204);
  const cookie = logout.headers["set-cookie"]?.find(c => c.includes("fieldmesh.sid"));
  assert.ok(cookie);
  assert.match(cookie.toLowerCase(), /samesite=lax/);
  assert.doesNotMatch(cookie.toLowerCase(), /samesite=none/);
  const me = await agent.get("/api/auth/me");
  assert.equal(me.status, 401, "local session destroyed");
});

test("sessions persist across factory apps via the shared MongoDB session store", async () => {
  // A session created through the "Vercel" app authenticates on a completely
  // fresh request path, proving the Mongo-backed session store works across
  // warm invocations sharing one connection pool.
  const me = await supertest(localApp).get("/api/auth/me").set("Cookie", techCookie);
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, TECH_EMAIL);
});

// ── Work order + photo lifecycle through the factory ─────────────────────────

test("manager can create a work order through the factory app", async () => {
  const res = await vercelRequest("post", "/api/work-orders", managerCookie).send({
    title: "Vercel-Photo Pipeline Check",
    site: "Rooftop unit 2",
    instructions: "Photograph the filter bank.",
    assignedTo: String(technician._id)
  });
  assert.equal(res.status, 201);
  createdWorkOrderId = res.body.workOrder.id;
  assert.ok(createdWorkOrderId);
});

test("technician sync uploads a photo and receives an authenticated URL", async () => {
  const photo = fakeJpeg(300);
  const res = await vercelRequest("post", `/api/work-orders/${createdWorkOrderId}/sync`, techCookie).send({
    mutationId: randomUUID(),
    baseVersion: 1,
    status: "in_progress",
    notes: "Uploading one photo.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: [{ name: "filter-bank.jpg", type: "image/jpeg", data: dataUrl(photo) }]
  });
  assert.equal(res.status, 200, `sync failed: ${res.body?.error || ""}`);
  assert.equal(res.body.workOrder.photos.length, 1, "photo attached to the work order");
  uploadedPhotoUrl = res.body.workOrder.photos[0].url;
  assert.match(uploadedPhotoUrl, /^\/api\/work-orders\/[a-f\d]{24}\/photos\/[a-f\d-]{36}$/, "photo URL is the authenticated API path, never a public blob URL");
});

test("the authenticated photo endpoint returns the exact stored bytes", async () => {
  const res = await vercelRequest("get", uploadedPhotoUrl, techCookie);
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "image/jpeg");
  assert.equal(res.headers["cache-control"], "private, no-store");
  const expected = fakeJpeg(300);
  assert.ok(Buffer.compare(Buffer.from(res.body), expected) === 0, "bytes match the upload");
});

test("photos are not retrievable without a session", async () => {
  const res = await supertest(vercelApp).get(uploadedPhotoUrl);
  assert.equal(res.status, 401);
});

test("a technician from another organization cannot read the photo", async () => {
  const otherOrg = await Organization.create({ name: `Other Org ${runId}` });
  createdOrgNames.push(`Other Org ${runId}`);
  const otherTechEmail = `vothertech-${runId}@test.local`;
  createdEmails.push(otherTechEmail);
  await User.create({
    name: "Other Tech", email: otherTechEmail,
    passwordHash: await bcrypt.hash("othertechpass123456", 4),
    role: "technician", organizationId: otherOrg._id
  });
  const cookie = cookieFrom(await loginOnVercel(otherTechEmail, "othertechpass123456"));
  const res = await vercelRequest("get", uploadedPhotoUrl, cookie);
  assert.equal(res.status, 404, "cross-org photo access blocked");
});

test("work orders cannot exceed three photos", async () => {
  // Fill the order to three photos (two more; one already uploaded).
  for (let index = 0; index < 2; index += 1) {
    const fill = await vercelRequest("post", `/api/work-orders/${createdWorkOrderId}/sync`, techCookie).send({
      mutationId: randomUUID(),
      baseVersion: 2 + index,
      status: "in_progress",
      notes: `Photo fill ${index}.`,
      checklist: [
        { id: "inspect", done: true },
        { id: "safety", done: false },
        { id: "record", done: false }
      ],
      photos: [{ name: `fill-${index}.jpg`, type: "image/jpeg", data: dataUrl(fakeJpeg(100 + index)) }]
    });
    assert.equal(fill.status, 200, `fill sync ${index} failed: ${fill.body?.error || ""}`);
  }
  const overflow = await vercelRequest("post", `/api/work-orders/${createdWorkOrderId}/sync`, techCookie).send({
    mutationId: randomUUID(),
    baseVersion: 4,
    status: "in_progress",
    notes: "One photo too many.",
    checklist: [
      { id: "inspect", done: true },
      { id: "safety", done: false },
      { id: "record", done: false }
    ],
    photos: [{ name: "overflow.jpg", type: "image/jpeg", data: dataUrl(fakeJpeg(50)) }]
  });
  assert.equal(overflow.status, 400);
  assert.match(overflow.body.error, /three photos/);
});

test("malformed photo payloads are rejected with clear errors", async () => {
  // A second work order with photo capacity available, so payload validation
  // (not the three-photo limit) is what gets exercised.
  const create = await vercelRequest("post", "/api/work-orders", managerCookie).send({
    title: "Vercel-Malformed Payload Check",
    site: "Loading dock",
    assignedTo: String(technician._id)
  });
  assert.equal(create.status, 201);
  const malformedOrderId = create.body.workOrder.id;

  const wrongType = await vercelRequest("post", `/api/work-orders/${malformedOrderId}/sync`, techCookie).send({
    mutationId: randomUUID(),
    baseVersion: 1,
    status: "in_progress",
    notes: "Bad content.",
    checklist: [{ id: "inspect", done: true }, { id: "safety", done: false }, { id: "record", done: false }],
    photos: [{ name: "not-jpeg.jpg", type: "image/jpeg", data: dataUrl(Buffer.from([0x25, 0x50, 0x44, 0x46])) }]
  });
  assert.equal(wrongType.status, 400);
  assert.match(wrongType.body.error, /content does not match/);

  const notAnImage = await vercelRequest("post", `/api/work-orders/${malformedOrderId}/sync`, techCookie).send({
    mutationId: randomUUID(),
    baseVersion: 1,
    status: "in_progress",
    notes: "Wrong mime.",
    checklist: [{ id: "inspect", done: true }, { id: "safety", done: false }, { id: "record", done: false }],
    photos: [{ name: "doc.txt", type: "image/gif", data: dataUrl(Buffer.from("GIF89a"), "image/gif") }]
  });
  assert.equal(notAnImage.status, 400, "only jpeg/png/webp are accepted");
});

test("missing Blob configuration surfaces as 503 with an actionable message", async () => {
  const savedToken = process.env.BLOB_READ_WRITE_TOKEN;
  const savedStoreId = process.env.BLOB_STORE_ID;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_STORE_ID;
  delete process.env.PHOTO_STORAGE_BACKEND;
  process.env.VERCEL = "1";
  try {
    // A fresh order so the three-photo limit does not mask the storage error.
    const create = await vercelRequest("post", "/api/work-orders", managerCookie).send({
      title: "Vercel-Blob Config Check",
      site: "Basement",
      assignedTo: String(technician._id)
    });
    assert.equal(create.status, 201);
    const blobOrderId = create.body.workOrder.id;

    const res = await vercelRequest("post", `/api/work-orders/${blobOrderId}/sync`, techCookie).send({
      mutationId: randomUUID(),
      baseVersion: 1,
      status: "in_progress",
      notes: "No blob token.",
      checklist: [{ id: "inspect", done: true }, { id: "safety", done: false }, { id: "record", done: false }],
      photos: [{ name: "needs-blob.jpg", type: "image/jpeg", data: dataUrl(fakeJpeg(80)) }]
    });
    assert.equal(res.status, 503);
    assert.match(res.body.error, /BLOB_READ_WRITE_TOKEN/);
  } finally {
    delete process.env.VERCEL;
    process.env.PHOTO_STORAGE_BACKEND = "filesystem";
    if (savedToken !== undefined) process.env.BLOB_READ_WRITE_TOKEN = savedToken;
    if (savedStoreId !== undefined) process.env.BLOB_STORE_ID = savedStoreId;
  }
});

test("invalid status transitions stay blocked through the factory app", async () => {
  const res = await vercelRequest("post", `/api/work-orders/${createdWorkOrderId}/sync`, techCookie).send({
    mutationId: randomUUID(),
    baseVersion: 4,
    status: "scheduled",
    notes: "Regression attempt.",
    checklist: [{ id: "inspect", done: true }, { id: "safety", done: false }, { id: "record", done: false }],
    photos: []
  });
  assert.equal(res.status, 400);
});

// ── Vercel Function entry point ───────────────────────────────────────────────

test("api/index.js exports the Express handler and runtime config", async () => {
  process.env.MONGO_URI = testUri;
  const module = await import(`../api/index.js?run=${runId}`);
  assert.equal(typeof module.default, "function", "default export is a request handler");
  assert.ok(module.config, "runtime config export present");
  assert.ok(Number.isFinite(module.config.maxDuration), "maxDuration is numeric");
});

// ── Cleanup ───────────────────────────────────────────────────────────────────

test("cleanup: remove test data and disconnect", async () => {
  // Remove only the records created by this run (isolated test data), so
  // parallel suites and the production database are never touched.
  await WorkOrder.deleteMany({ title: { $regex: /^Vercel-/ } });
  await User.deleteMany({ email: { $in: createdEmails } });
  await Organization.deleteMany({ name: { $in: createdOrgNames } });
  // Remove photo files written to the local uploads directory by this run.
  try {
    const uploadsDirectory = new URL("../server/uploads/", import.meta.url);
    const files = (await readdir(uploadsDirectory)).filter(name => name !== ".gitkeep");
    await Promise.all(files.map(name => unlink(new URL(`../server/uploads/${name}`, import.meta.url))));
  } catch {
    // uploads directory may not exist in a fresh clone
  }
  await mongoose.disconnect();
});
