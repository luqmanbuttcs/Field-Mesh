import mongoose from "mongoose";

const organizationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 }
}, { timestamps: true });

export default mongoose.model("Organization", organizationSchema);
