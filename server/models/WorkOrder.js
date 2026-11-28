import mongoose from "mongoose";

const checklistItemSchema = new mongoose.Schema({
  id: { type: String, required: true },
  label: { type: String, required: true, trim: true, maxlength: 160 },
  done: { type: Boolean, default: false }
}, { _id: false });

const photoSchema = new mongoose.Schema({
  id: { type: String, required: true },
  fileName: { type: String, required: true },
  mimeType: { type: String, enum: ["image/jpeg", "image/png", "image/webp"], required: true },
  originalName: { type: String, required: true, maxlength: 120 },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const workOrderSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 140 },
  site: { type: String, required: true, trim: true, maxlength: 140 },
  instructions: { type: String, trim: true, maxlength: 2000, default: "" },
  dueAt: { type: Date, default: null },
  status: { type: String, enum: ["scheduled", "in_progress", "completed"], default: "scheduled" },
  notes: { type: String, trim: true, maxlength: 3000, default: "" },
  checklist: { type: [checklistItemSchema], default: [] },
  photos: { type: [photoSchema], default: [] },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
  version: { type: Number, default: 1, min: 1 },
  appliedMutationIds: { type: [String], default: [] }
}, { timestamps: true });

workOrderSchema.index({ organizationId: 1, assignedTo: 1, dueAt: 1 });

export default mongoose.model("WorkOrder", workOrderSchema);
