import { Router } from "express";
import bcrypt from "bcryptjs";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import Organization from "../models/Organization.js";
import User from "../models/User.js";
import { requireAuth } from "../middleware/auth.js";
import { sessionCookieAttributes } from "../cookieConfig.js";

const router = Router();
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false });
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
});

async function publicProfile(user) {
  const organization = await Organization.findById(user.organizationId).select("name");
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    organizationId: String(user.organizationId),
    organizationName: organization?.name ?? "Field team"
  };
}

router.post("/login", loginLimit, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Enter a valid email and password." });
    const user = await User.findOne({ email: parsed.data.email.toLowerCase(), active: true }).select("+passwordHash");
    const valid = user && await bcrypt.compare(parsed.data.password, user.passwordHash);
    if (!valid) return res.status(401).json({ error: "Email or password is incorrect." });

    await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
    req.session.userId = String(user._id);
    const profile = await publicProfile(user);
    res.json({ user: profile });
  } catch (error) {
    next(error);
  }
});

router.get("/me", requireAuth, async (req, res, next) => {
  try {
    res.json({ user: await publicProfile(req.user) });
  } catch (error) {
    next(error);
  }
});

router.post("/logout", async (req, res, next) => {
  if (!req.session) return res.sendStatus(204);
  req.session.destroy(error => {
    if (error) return next(error);
    // Clear the cookie with exactly the attributes it was issued with
    // (local: Lax/HTTP, Vercel: None/HTTPS) so browsers reliably delete it.
    res.clearCookie("fieldmesh.sid", req.app?.locals?.cookieAttributes ?? sessionCookieAttributes());
    res.sendStatus(204);
  });
});

export default router;
