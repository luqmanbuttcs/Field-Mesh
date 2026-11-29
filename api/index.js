/**
 * Vercel Function entry point for FieldMesh API.
 *
 * This module creates an Express app configured for Vercel and exports it as
 * the default handler. Vercel serves this function at /api, and the rewrite
 * in vercel.json routes every /api/* request to it.
 *
 * Key Vercel-specific adaptations:
 * - The MongoDB connection is awaited once at cold start and reused across
 *   warm invocations (module-level state stays alive between requests).
 * - The session store reuses the Mongoose connection pool (see server/app.js).
 * - Session cookies use secure:true + sameSite:"none" (see server/cookieConfig.js).
 * - Static file serving is not needed here; the React build is served by the
 *   Vercel CDN (see vercel.json).
 */

import "dotenv/config";
import { createApp, ensureConnection } from "../server/app.js";

const mongoUri = process.env.MONGO_URI;
if (!mongoUri) {
  throw new Error("MONGO_URI is required. Set it in the Vercel project environment variables.");
}

// Ensure the database connection before handling requests. Top-level await
// guarantees the session store can borrow the connected client below, and the
// connection is reused across warm invocations.
await ensureConnection(mongoUri).catch(error => {
  console.error("MongoDB connection failed on cold start:", error.message);
  throw error;
});

// Create app configured for Vercel (secure cross-platform session cookies)
const app = createApp({ isVercel: true });

// Export the Express app as the default handler
export default app;

// Vercel function configuration
export const config = {
  maxDuration: 10,
};
