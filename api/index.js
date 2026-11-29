/**
 * Vercel Function entry point for FieldMesh API.
 *
 * This module creates an Express app configured for Vercel and exports it.
 * Vercel automatically routes /api/* requests to this function.
 *
 * Key Vercel-specific adaptations:
 * - Session cookies use secure:true, sameSite:"none" for cross-origin support
 * - MongoDB connection is reused across warm invocations via mongoose singleton
 * - Static file serving is not needed (handled by Vercel CDN)
 */

import "dotenv/config";
import mongoose from "mongoose";
import { createApp, ensureConnection } from "../server/app.js";

// Ensure database connection before handling requests
const mongoUri = process.env.MONGO_URI;
if (mongoUri) {
  // Start connection in the background (will be reused)
  ensureConnection(mongoUri).catch(err => {
    console.error("MongoDB connection error:", err.message);
  });
}

// Create app configured for Vercel
const app = createApp({ isVercel: true });

// Export the Express app as the default handler
export default app;

// Vercel function configuration
export const config = {
  maxDuration: 10,
};
