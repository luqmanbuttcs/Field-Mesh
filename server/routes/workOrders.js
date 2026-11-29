import { Router } from "express";
import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import User from "../models/User.js";
import WorkOrder from "../models/WorkOrder.js";
import { requireAuth, requireManager } from "../middleware/auth.js";
import { WORK_ORDER_STATUSES, canTransitionWorkOrderStatus, workOrderStatusLabels } from "../../shared/workOrderStatus.js";

const router = Router();
const uploadDirectory = fileURLToPath(new URL("../uploads/", import.meta.url));
const createSchema = z.object({
  title: z.string().trim().min(3).max(140),
  site: z.string().trim().min(2).max(140),
  instructions: z.string().trim().max(2000).default(""),
  dueAt: z.string().datetime().nullable().optional(),
  assignedTo: z.string().regex(/^[a-f\d]{24}$/i)
});
const photoSchema = z.object({
  name: z.string().trim().min(1).max(120),
  type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  data: z.string().max(4_200_000)
});
const syncSchema = z.object({
  mutationId: z.string().uuid(),
  baseVersion: z.number().int().min(1),
  status: z.enum(WORK_ORDER_STATUSES),
  notes: z.string().trim().max(3000),
  checklist: z.array(z.object({ id: z.string().min(1).max(80), done: z.boolean() })).max(30),
  photos: z.array(photoSchema).max(3).default([])
});

function serialize(order) {
  return {
    id: String(order._id),
    title: order.title,
    site: order.site,
    instructions: order.instructions,
    dueAt: order.dueAt?.toISOString() ?? null,
    status: order.status,
    notes: order.notes,
    checklist: order.checklist.map(item => ({ id: item.id, label: item.label, done: item.done })),
    photos: order.photos.map(photo => ({
      id: photo.id,
      name: photo.originalName,
      url: `/api/work-orders/${order._id}/photos/${photo.id}`
    })),
    assignedTo: String(order.assignedTo?._id ?? order.assignedTo),
    assignedName: order.assignedTo?.name ?? "Technician",
    version: order.version,
    updatedAt: order.updatedAt.toISOString()
  };
}

function decodeImage(photo) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(photo.data);
  if (!match || match[1] !== photo.type) throw new Error("Invalid image data.");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > 3 * 1024 * 1024) throw new Error("Each photo must be 3 MB or smaller.");
  const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = buffer.length > 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  const valid = (photo.type === "image/jpeg" && isJpeg) || (photo.type === "image/png" && isPng) || (photo.type === "image/webp" && isWebp);
  if (!valid) throw new Error("The photo content does not match its file type.");
  const extension = photo.type === "image/jpeg" ? "jpg" : photo.type === "image/png" ? "png" : "webp";
  return { buffer, extension };
}

router.use(requireAuth);

router.get("/team", requireManager, async (req, res, next) => {
  try {
    const users = await User.find({ organizationId: req.user.organizationId, role: "technician", active: true }).select("name").sort({ name: 1 });
    res.json({ users: users.map(user => ({ id: String(user._id), name: user.name })) });
  } catch (error) {
    next(error);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const scope = { organizationId: req.user.organizationId };
    if (req.user.role === "technician") scope.assignedTo = req.user._id;
    const orders = await WorkOrder.find(scope).populate("assignedTo", "name").sort({ dueAt: 1, createdAt: -1 }).limit(200);
    res.json({ workOrders: orders.map(serialize) });
  } catch (error) {
    next(error);
  }
});

router.post("/", requireManager, async (req, res, next) => {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Check the work order details and try again." });
    const technician = await User.findOne({
      _id: parsed.data.assignedTo,
      organizationId: req.user.organizationId,
      role: "technician",
      active: true
    });
    if (!technician) return res.status(400).json({ error: "Choose an active technician from your team." });
    const order = await WorkOrder.create({
      ...parsed.data,
      dueAt: parsed.data.dueAt ?? null,
      assignedTo: technician._id,
      organizationId: req.user.organizationId,
      checklist: [
        { id: "inspect", label: "Inspect the equipment", done: false },
        { id: "safety", label: "Check safety controls", done: false },
        { id: "record", label: "Record the condition", done: false }
      ]
    });
    await order.populate("assignedTo", "name");
    res.status(201).json({ workOrder: serialize(order) });
  } catch (error) {
    next(error);
  }
});

router.post("/:id/sync", async (req, res, next) => {
  const createdFiles = [];
  try {
    if (req.user.role !== "technician") return res.status(403).json({ error: "Only assigned technicians can submit field updates." });
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: "Work order not found." });
    const parsed = syncSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "The saved update is invalid. It remains on this device." });
    const { mutationId, baseVersion, status, notes, checklist, photos } = parsed.data;
    const order = await WorkOrder.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
    if (!order || (req.user.role === "technician" && String(order.assignedTo) !== String(req.user._id))) {
      return res.status(404).json({ error: "Work order not found." });
    }
    if (order.appliedMutationIds.includes(mutationId)) {
      await order.populate("assignedTo", "name");
      return res.json({ workOrder: serialize(order), duplicate: true });
    }
    if (order.version !== baseVersion) {
      await order.populate("assignedTo", "name");
      return res.status(409).json({ code: "VERSION_CONFLICT", error: "This work order changed elsewhere.", server: serialize(order) });
    }
    if (!canTransitionWorkOrderStatus(order.status, status)) {
      return res.status(400).json({ error: `Work order status cannot move from ${workOrderStatusLabels[order.status]} to ${workOrderStatusLabels[status]}.` });
    }
    const checklistIds = new Set(order.checklist.map(item => item.id));
    if (checklist.some(item => !checklistIds.has(item.id))) return res.status(400).json({ error: "The checklist no longer matches this work order." });
    if (status === "completed" && order.checklist.some(item => !(checklist.find(candidate => candidate.id === item.id)?.done ?? item.done))) {
      return res.status(400).json({ error: "Complete every checklist item before closing this work order." });
    }
    if (order.photos.length + photos.length > 3) return res.status(400).json({ error: "A work order can have up to three photos." });

    const storedPhotos = [];
    for (const photo of photos) {
      const { buffer, extension } = decodeImage(photo);
      const id = randomUUID();
      const fileName = `${id}.${extension}`;
      await mkdir(uploadDirectory, { recursive: true });
      await writeFile(path.join(uploadDirectory, fileName), buffer, { flag: "wx" });
      createdFiles.push(fileName);
      storedPhotos.push({ id, fileName, mimeType: photo.type, originalName: path.basename(photo.name).slice(0, 120) });
    }

    const nextChecklist = order.checklist.map(item => {
      const change = checklist.find(candidate => candidate.id === item.id);
      return { id: item.id, label: item.label, done: change?.done ?? item.done };
    });
    const changes = {
      $set: { status, notes, checklist: nextChecklist },
      $inc: { version: 1 },
      $push: { appliedMutationIds: { $each: [mutationId], $slice: -100 } }
    };
    if (storedPhotos.length) changes.$push.photos = { $each: storedPhotos };
    const updated = await WorkOrder.findOneAndUpdate({
      _id: order._id,
      organizationId: req.user.organizationId,
      version: baseVersion,
      appliedMutationIds: { $ne: mutationId }
    }, changes, { returnDocument: "after", runValidators: true }).populate("assignedTo", "name");

    if (!updated) {
      await Promise.all(createdFiles.map(file => unlink(path.join(uploadDirectory, file)).catch(() => {})));
      const latest = await WorkOrder.findOne({ _id: order._id, organizationId: req.user.organizationId }).populate("assignedTo", "name");
      if (latest?.appliedMutationIds.includes(mutationId)) return res.json({ workOrder: serialize(latest), duplicate: true });
      return res.status(409).json({ code: "VERSION_CONFLICT", error: "This work order changed elsewhere.", server: serialize(latest) });
    }
    res.json({ workOrder: serialize(updated) });
  } catch (error) {
    await Promise.all(createdFiles.map(file => unlink(path.join(uploadDirectory, file)).catch(() => {})));
    if (error instanceof Error && /Invalid image|Each photo|photo content/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.get("/:id/photos/:photoId", async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id) || !/^[a-f\d-]{36}$/i.test(req.params.photoId)) return res.status(404).json({ error: "Photo not found." });
    const order = await WorkOrder.findOne({ _id: req.params.id, organizationId: req.user.organizationId });
    if (!order || (req.user.role === "technician" && String(order.assignedTo) !== String(req.user._id))) {
      return res.status(404).json({ error: "Photo not found." });
    }
    const photo = order.photos.find(item => item.id === req.params.photoId);
    if (!photo) return res.status(404).json({ error: "Photo not found." });
    res.setHeader("Cache-Control", "private, no-store");
    res.type(photo.mimeType);
    res.sendFile(path.join(uploadDirectory, photo.fileName), error => {
      if (error && !res.headersSent) next(error);
    });
  } catch (error) {
    next(error);
  }
});

export default router;
