/**
 * Vercel deployment configuration tests.
 *
 * These tests validate the deployment wiring that does NOT need a database:
 * - vercel.json: static frontend build, /api function routing, PWA headers
 * - photo storage backend selection logic
 * - session cookie attributes per environment
 * - .env.example completeness and absence of real credentials
 * - preserved local development commands
 *
 * Run with: node --test test/vercelConfig.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const root = new URL("../", import.meta.url);
const readJson = relative => JSON.parse(readFileSync(new URL(relative, root), "utf8"));
const readText = relative => readFileSync(new URL(relative, root), "utf8");

// ── vercel.json ───────────────────────────────────────────────────────────────

test("vercel.json exists and is valid JSON", () => {
  const config = readJson("vercel.json");
  assert.equal(typeof config, "object");
});

test("vercel.json builds the React/Vite static frontend", () => {
  const config = readJson("vercel.json");
  assert.equal(config.buildCommand, "npm run build", "uses the project build script");
  assert.equal(config.outputDirectory, "dist", "serves the Vite build output");
  assert.equal(config.installCommand, "npm ci", "deterministic install from the lockfile");
  assert.equal(config.framework, "vite");
});

test("vercel.json routes /api/* to the Express function before the SPA fallback", () => {
  const config = readJson("vercel.json");
  assert.ok(Array.isArray(config.rewrites) && config.rewrites.length >= 2, "rewrites configured");
  const [apiRewrite, fallbackRewrite] = config.rewrites;
  assert.equal(apiRewrite.source, "/api/(.*)", "API rewrite first");
  assert.equal(apiRewrite.destination, "/api", "targets the api/index.js function");
  assert.equal(fallbackRewrite.destination, "/index.html", "SPA fallback last");
  // The API rewrite must precede the catch-all so API requests are never
  // routed into the React fallback.
  const apiIndex = config.rewrites.findIndex(r => r.source === "/api/(.*)");
  const fallbackIndex = config.rewrites.findIndex(r => r.destination === "/index.html");
  assert.ok(apiIndex !== -1 && fallbackIndex !== -1 && apiIndex < fallbackIndex, "API rewrite ordered before the fallback");
});

test("vercel.json keeps the service worker and manifest fresh for PWA updates", () => {
  const config = readJson("vercel.json");
  const headers = config.headers || [];
  const swHeader = headers.find(h => h.source === "/sw.js");
  assert.ok(swHeader, "sw.js header rule present");
  const cache = swHeader.headers.find(h => h.key === "Cache-Control");
  assert.match(cache.value, /max-age=0/, "service worker must revalidate");
  const manifestHeader = headers.find(h => h.source === "/manifest.webmanifest");
  assert.ok(manifestHeader, "manifest header rule present");
});

test("function entry point exists and exports a handler plus runtime config", async () => {
  assert.ok(existsSync(new URL("api/index.js", root)), "api/index.js present");
  const source = readText("api/index.js");
  assert.match(source, /export default/, "exports the default handler");
  assert.match(source, /maxDuration/, "declares function configuration");
  assert.match(source, /ensureConnection/, "reuses the warm MongoDB connection");
});

// ── Photo storage backend selection ───────────────────────────────────────────

const { resolvePhotoBackend, PhotoStorageConfigError } = await import("../server/photoStorage.js");

function withEnv(overrides, run) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test("photo storage selects Vercel Blob on Vercel when a Blob token exists", () => {
  withEnv({ VERCEL: "1", BLOB_READ_WRITE_TOKEN: "test-token", BLOB_STORE_ID: undefined }, () => {
    assert.equal(resolvePhotoBackend(), "vercel-blob");
  });
});

test("photo storage selects Vercel Blob on Vercel for an OIDC-connected store (BLOB_STORE_ID, no static token)", () => {
  withEnv({ VERCEL: "1", BLOB_STORE_ID: "store_abcd1234", BLOB_READ_WRITE_TOKEN: undefined, PHOTO_STORAGE_BACKEND: undefined }, () => {
    // OIDC-connected stores are Vercel's current default: the runtime injects
    // BLOB_STORE_ID plus a managed OIDC token, so no static token is needed.
    assert.equal(resolvePhotoBackend(), "vercel-blob");
  });
});

test("photo storage selects Vercel Blob when both OIDC and legacy static credentials exist", () => {
  withEnv({ VERCEL: "1", BLOB_STORE_ID: "store_abcd1234", BLOB_READ_WRITE_TOKEN: "test-token", PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.equal(resolvePhotoBackend(), "vercel-blob");
  });
});

test("photo storage throws a config error on Vercel without a Blob token", () => {
  withEnv({ VERCEL: "1", BLOB_READ_WRITE_TOKEN: undefined, BLOB_STORE_ID: undefined, PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.throws(() => resolvePhotoBackend(), PhotoStorageConfigError);
  });
});

test("photo storage treats whitespace-only Blob credentials as missing", () => {
  withEnv({ VERCEL: "1", BLOB_STORE_ID: "   ", BLOB_READ_WRITE_TOKEN: "  ", PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.throws(() => resolvePhotoBackend(), PhotoStorageConfigError);
  });
});

test("the missing-config error names both OIDC and legacy credential variables", () => {
  withEnv({ VERCEL: "1", BLOB_STORE_ID: undefined, BLOB_READ_WRITE_TOKEN: undefined, PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.throws(
      () => resolvePhotoBackend(),
      (error) => error instanceof PhotoStorageConfigError &&
        /BLOB_STORE_ID/.test(error.message) &&
        /BLOB_READ_WRITE_TOKEN/.test(error.message)
    );
  });
});

test("photo storage falls back to the local filesystem outside Vercel", () => {
  withEnv({ VERCEL: undefined, BLOB_READ_WRITE_TOKEN: undefined, BLOB_STORE_ID: undefined, PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.equal(resolvePhotoBackend(), "filesystem");
  });
});

test("BLOB_STORE_ID alone outside Vercel does not switch away from the local filesystem", () => {
  // Outside the Vercel runtime no managed OIDC token exists, so a stray
  // BLOB_STORE_ID must NOT activate the blob backend for local development.
  withEnv({ VERCEL: undefined, BLOB_STORE_ID: "store_abcd1234", BLOB_READ_WRITE_TOKEN: undefined, PHOTO_STORAGE_BACKEND: undefined }, () => {
    assert.equal(resolvePhotoBackend(), "filesystem");
  });
});

test("PHOTO_STORAGE_BACKEND overrides automatic selection", () => {
  withEnv({ PHOTO_STORAGE_BACKEND: "vercel-blob", BLOB_READ_WRITE_TOKEN: "test-token", VERCEL: undefined }, () => {
    assert.equal(resolvePhotoBackend(), "vercel-blob");
  });
  withEnv({ PHOTO_STORAGE_BACKEND: "filesystem", VERCEL: "1", BLOB_READ_WRITE_TOKEN: "test-token" }, () => {
    assert.equal(resolvePhotoBackend(), "filesystem");
  });
});

test("photo storage never writes outside the uploads directory locally", async () => {
  const { retrievePhoto } = await import("../server/photoStorage.js");
  // Path traversal attempts resolve to null, never to arbitrary files.
  await withEnv({ PHOTO_STORAGE_BACKEND: "filesystem" }, async () => {
    const result = await retrievePhoto("../../.env");
    assert.equal(result, null, "path traversal is blocked");
  });
});

// ── Session cookie configuration ──────────────────────────────────────────────

const { sessionCookieAttributes } = await import("../server/cookieConfig.js");

test("session cookies use SameSite=None and Secure on Vercel", () => {
  const attributes = sessionCookieAttributes({ VERCEL: "1" });
  assert.equal(attributes.sameSite, "none");
  assert.equal(attributes.secure, true);
  assert.equal(attributes.httpOnly, true);
});

test("session cookies use SameSite=Lax over HTTP locally", () => {
  const attributes = sessionCookieAttributes({ VERCEL: undefined });
  assert.equal(attributes.sameSite, "lax");
  assert.equal(attributes.secure, false);
  assert.equal(attributes.httpOnly, true);
});

// ── Environment template ──────────────────────────────────────────────────────

test(".env.example documents every variable the deployment needs", () => {
  const template = readText(".env.example");
  for (const key of [
    "MONGO_URI",
    "SESSION_SECRET",
    "SESSION_MAX_AGE_HOURS",
    "BLOB_READ_WRITE_TOKEN",
    "PHOTO_STORAGE_BACKEND",
    "ORGANIZATION_NAME",
    "SEED_MANAGER_EMAIL",
    "SEED_MANAGER_PASSWORD",
    "SEED_TECH_EMAIL",
    "SEED_TECH_PASSWORD",
    "TEST_MONGO_URI"
  ]) {
    assert.ok(template.includes(key), `${key} documented`);
  }
});

test(".env.example contains placeholders only, never real credentials", () => {
  const template = readText(".env.example");
  assert.doesNotMatch(template, /github_pat_|ghp_[A-Za-z0-9]{20,}/, "no GitHub tokens");
  const tokenLine = template.split("\n").find(line => line.startsWith("BLOB_READ_WRITE_TOKEN="));
  assert.ok(!tokenLine || tokenLine.trim() === "BLOB_READ_WRITE_TOKEN=", "Blob token is a placeholder");
  const uriLine = template.split("\n").find(line => line.startsWith("MONGO_URI="));
  assert.ok(uriLine && !uriLine.includes("mongodb+srv"), "no Atlas connection string with credentials");
  assert.match(template, /SUPPLIED AUTOMATICALLY/i, "explains which variables Vercel provides");
});

test("local development commands are preserved", () => {
  const pkg = readJson("package.json");
  for (const script of ["dev", "start", "build", "test", "seed"]) {
    assert.ok(pkg.scripts[script], `npm run ${script} still exists`);
  }
  assert.equal(pkg.scripts.build, "vite build");
  assert.equal(pkg.scripts.start, "node server/index.js");
});
