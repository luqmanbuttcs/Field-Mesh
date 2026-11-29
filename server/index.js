/**
 * FieldMesh server entry point for local development and traditional hosting.
 *
 * For Vercel deployments, api/index.js is used instead.
 */

import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, ensureConnection } from "./app.js";
import { resolvePhotoBackend } from "./photoStorage.js";

const port = Number(process.env.PORT || 5000);
const mongoUri = process.env.MONGO_URI;
const isProduction = process.env.NODE_ENV === "production";

// Connect to database
await ensureConnection(mongoUri);

// Create the Express app
const app = createApp({ isVercel: false });

try {
  console.log(`Photo storage backend: ${resolvePhotoBackend()}.`);
} catch (error) {
  console.warn(`Photo storage backend unavailable: ${error.message}`);
}

// In production, serve the built frontend
if (isProduction) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
  app.use(express.static(root, { index: false, maxAge: "1h" }));
  // SPA fallback - serve index.html for all non-API routes
  app.use((_req, res, next) => {
    if (_req.path.startsWith("/api")) return next();
    res.sendFile(path.join(root, "index.html"));
  });
}

// Start the server
const server = app.listen(port, () => {
  console.log(`FieldMesh API listening on port ${port}.`);
});

// Graceful shutdown
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(async () => {
      await mongoose.disconnect();
      process.exit(0);
    });
  });
}
