/**
 * Express application factory for FieldMesh.
 *
 * This module exports a createApp function that builds the Express application.
 * It's used by:
 * - server/index.js for local development and traditional hosting
 * - api/index.js for Vercel Functions
 *
 * Serverless notes:
 * - The MongoDB connection is established once per process and reused across
 *   warm invocations (see ensureConnection below).
 * - The session store reuses the Mongoose connection pool instead of opening
 *   a second connection, keeping MongoDB Atlas connection counts low.
 * - createApp() must be called AFTER ensureConnection() has resolved, because
 *   the session store borrows the connected client.
 */

import express from "express";
import session from "express-session";
import MongoStore from "connect-mongo";
import helmet from "helmet";
import mongoose from "mongoose";
import { connectDatabase } from "./db.js";
import { sessionCookieAttributes, isVercelDeployment } from "./cookieConfig.js";
import authRoutes from "./routes/auth.js";
import workOrderRoutes from "./routes/workOrders.js";

// ── Database connection (reused across invocations) ───────────────────────────

let connectionPromise = null;

export async function ensureConnection(mongoUri) {
  if (mongoose.connection.readyState === 1) return; // Already connected
  if (!connectionPromise) {
    connectionPromise = connectDatabase(mongoUri).catch(error => {
      // Allow the next invocation to retry instead of reusing a failed
      // promise forever (the module stays warm on Vercel).
      connectionPromise = null;
      throw error;
    });
  }
  await connectionPromise;
}

// ── App factory ───────────────────────────────────────────────────────────────

export function createApp(options = {}) {
  const isVercel = options.isVercel ?? isVercelDeployment();

  const mongoUri = process.env.MONGO_URI;
  const sessionSecret = process.env.SESSION_SECRET;

  if (!sessionSecret || sessionSecret.length < 32 || sessionSecret.includes("replace-with")) {
    throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
  }
  if (!mongoUri) {
    throw new Error("MONGO_URI is required.");
  }
  if (mongoose.connection.readyState !== 1) {
    throw new Error("Call ensureConnection(MONGO_URI) before createApp(); the session store needs the connected MongoDB client.");
  }

  const maxAgeHours = Math.max(1, Math.min(24, Number(process.env.SESSION_MAX_AGE_HOURS || 8)));
  const envForCookies = options.isVercel === undefined
    ? process.env
    : { VERCEL: options.isVercel ? "1" : undefined };
  const cookieAttributes = sessionCookieAttributes(envForCookies);

  const app = express();

  app.disable("x-powered-by");
  // Requests reach the function through the platform proxy; this makes
  // req.ip reflect the real client so the login rate limit works per client.
  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(express.json({ limit: "12mb" }));

  // Session configuration
  // On Vercel, cookies use secure:true and sameSite:"none" (HTTPS-only, works
  // both same-origin via rewrites and across origins). Locally they use the
  // classic lax/HTTP combination on http://localhost.
  app.use(session({
    name: "fieldmesh.sid",
    secret: sessionSecret,
    store: MongoStore.create({
      // Reuse the Mongoose connection pool instead of opening a second
      // MongoDB connection per instance (important for Atlas limits).
      client: mongoose.connection.getClient(),
      collectionName: "sessions",
      ttl: maxAgeHours * 60 * 60
    }),
    resave: false,
    saveUninitialized: false,
    cookie: {
      ...cookieAttributes,
      maxAge: maxAgeHours * 60 * 60 * 1000
    }
  }));

  // Health check (unauthenticated)
  app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

  // API routes
  app.use("/api/auth", authRoutes);
  app.use("/api/work-orders", workOrderRoutes);

  // 404 handler for API routes
  app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found." }));

  // Global error handler
  app.use((error, _req, res, _next) => {
    console.error("Request failed:", error.name || "Error", error.message);
    if (res.headersSent) return;
    res.status(500).json({ error: "Something went wrong. Please try again." });
  });

  // Share deployment context with routes (e.g. logout cookie clearing)
  app.locals.cookieAttributes = cookieAttributes;

  return app;
}
