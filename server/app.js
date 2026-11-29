/**
 * Express application factory for FieldMesh.
 *
 * This module exports a createApp function that builds the Express application.
 * It's used by:
 * - server/index.js for local development and traditional hosting
 * - api/index.js for Vercel Functions
 */

import express from "express";
import session from "express-session";
import MongoStore from "connect-mongo";
import helmet from "helmet";
import mongoose from "mongoose";
import { connectDatabase } from "./db.js";
import authRoutes from "./routes/auth.js";
import workOrderRoutes from "./routes/workOrders.js";

// ── Database connection (reused across invocations) ───────────────────────────

let connectionPromise = null;

export async function ensureConnection(mongoUri) {
  if (mongoose.connection.readyState === 1) return; // Already connected
  if (!connectionPromise) {
    connectionPromise = connectDatabase(mongoUri);
  }
  await connectionPromise;
}

// ── App factory ───────────────────────────────────────────────────────────────

export function createApp(options = {}) {
  const { isVercel = false } = options;

  const mongoUri = process.env.MONGO_URI;
  const sessionSecret = process.env.SESSION_SECRET;

  if (!sessionSecret || sessionSecret.length < 32 || sessionSecret.includes("replace-with")) {
    throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
  }
  if (!mongoUri) {
    throw new Error("MONGO_URI is required.");
  }

  const maxAgeHours = Math.max(1, Math.min(24, Number(process.env.SESSION_MAX_AGE_HOURS || 8)));

  const app = express();

  app.disable("x-powered-by");
  app.use(helmet());
  app.use(express.json({ limit: "12mb" }));

  // Session configuration
  // On Vercel, cookies need secure:true and sameSite:"none" because the frontend
  // is served from a different origin (Vercel CDN) than the API function.
  app.use(session({
    name: "fieldmesh.sid",
    secret: sessionSecret,
    store: MongoStore.create({
      mongoUrl: mongoUri,
      collectionName: "sessions",
      ttl: maxAgeHours * 60 * 60
    }),
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: isVercel ? "none" : "lax",
      secure: isVercel,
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

  // Attach the MongoDB URI for connection initialization
  app.locals.mongoUri = mongoUri;

  return app;
}
