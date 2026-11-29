import "dotenv/config";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { connectDatabase } from "./db.js";
import Organization from "./models/Organization.js";
import User from "./models/User.js";

const settings = [
  ["SEED_MANAGER_EMAIL", "SEED_MANAGER_PASSWORD"],
  ["SEED_TECH_EMAIL", "SEED_TECH_PASSWORD"]
];

for (const [emailKey, passwordKey] of settings) {
  if (!process.env[emailKey] || !process.env[passwordKey] || process.env[passwordKey].length < 12 || process.env[passwordKey].includes("replace-this-before-seeding")) {
    throw new Error(`${emailKey} and a ${passwordKey} of at least 12 characters must be set in .env.`);
  }
}

try {
  await connectDatabase();
  const organizationName = process.env.ORGANIZATION_NAME || "FieldMesh Demo Team";
  let organization = await Organization.findOne({ name: organizationName });
  if (!organization) organization = await Organization.create({ name: organizationName });

  const accounts = [
    { email: process.env.SEED_MANAGER_EMAIL, password: process.env.SEED_MANAGER_PASSWORD, name: "Morgan Lee", role: "manager" },
    { email: process.env.SEED_TECH_EMAIL, password: process.env.SEED_TECH_PASSWORD, name: "Sam Rivera", role: "technician" }
  ];
  for (const account of accounts) {
    const email = account.email.trim().toLowerCase();
    const existing = await User.findOne({ email });
    if (existing) continue;
    const passwordHash = await bcrypt.hash(account.password, 12);
    await User.create({ name: account.name, email, passwordHash, role: account.role, organizationId: organization._id });
  }
  console.log(`Seeded manager ${accounts[0].email} and technician ${accounts[1].email} for ${organization.name}.`);
} finally {
  await mongoose.disconnect();
}
