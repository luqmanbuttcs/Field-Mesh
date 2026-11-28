import "dotenv/config";
import express from "express";
import session from "express-session";
import MongoStore from "connect-mongo";
import helmet from "helmet";
import mongoose from "mongoose";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectDatabase } from "./db.js";
import authRoutes from "./routes/auth.js";
import workOrderRoutes from "./routes/workOrders.js";

const port = Number(process.env.PORT || 5000);
const mongoUri = process.env.MONGO_URI;
const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || sessionSecret.length < 32 || sessionSecret.includes("replace-with")) throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
if (!mongoUri) throw new Error("MONGO_URI is required.");

await connectDatabase(mongoUri);
const app = express();
const isProduction = process.env.NODE_ENV === "production";
const maxAgeHours = Math.max(1, Math.min(24, Number(process.env.SESSION_MAX_AGE_HOURS || 8)));

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "12mb" }));
app.use(session({
  name: "fieldmesh.sid",
  secret: sessionSecret,
  store: MongoStore.create({ mongoUrl: mongoUri, collectionName: "sessions", ttl: maxAgeHours * 60 * 60 }),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    maxAge: maxAgeHours * 60 * 60 * 1000
  }
}));

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api/auth", authRoutes);
app.use("/api/work-orders", workOrderRoutes);
app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found." }));

app.use((error, _req, res, _next) => {
  console.error("Request failed:", error.name || "Error");
  if (res.headersSent) return;
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

if (isProduction) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
  app.use(express.static(root, { index: false, maxAge: "1h" }));
  app.use((_req, res) => res.sendFile(path.join(root, "index.html")));
}

const server = app.listen(port, () => console.log(`FieldMesh API listening on port ${port}.`));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(async () => {
    await mongoose.disconnect();
    process.exit(0);
  }));
}

