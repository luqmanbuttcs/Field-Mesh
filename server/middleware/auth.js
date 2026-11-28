import User from "../models/User.js";

export async function requireAuth(req, res, next) {
  try {
    const id = req.session?.userId;
    if (!id) return res.status(401).json({ error: "Sign in to continue." });
    const user = await User.findOne({ _id: id, active: true });
    if (!user) return res.status(401).json({ error: "Sign in to continue." });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireManager(req, res, next) {
  if (req.user?.role !== "manager") return res.status(403).json({ error: "Manager access is required." });
  next();
}
