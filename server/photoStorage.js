/**
 * Photo storage abstraction for FieldMesh.
 *
 * Supports two backends:
 * - Local filesystem (development / traditional hosting, `npm run dev`, `npm start`)
 * - Vercel Blob (production on Vercel, private access)
 *
 * Photos are stored with private access and retrieved only through the
 * authenticated API endpoint (GET /api/work-orders/:id/photos/:photoId),
 * so blob URLs are never exposed to clients.
 *
 * Backend selection (see resolvePhotoBackend):
 * - PHOTO_STORAGE_BACKEND=vercel-blob|filesystem forces a backend.
 * - Otherwise: on Vercel (VERCEL=1) with a connected Blob store present,
 *   photos go to Vercel Blob; everywhere else they go to the local
 *   uploads/ directory (preserved for local development).
 *
 * Blob store credentials on Vercel come in two shapes (Project → Storage):
 * - OIDC-connected stores (Vercel's current default) inject BLOB_STORE_ID
 *   plus a Vercel-managed OIDC token. @vercel/blob 2.9.0 resolves this
 *   automatically (via @vercel/oidc) — no static token is required.
 * - Legacy static-token stores inject BLOB_READ_WRITE_TOKEN, which the
 *   SDK also reads automatically. Both shapes select the blob backend.
 *
 * For local Blob testing, set BLOB_READ_WRITE_TOKEN and
 * PHOTO_STORAGE_BACKEND=vercel-blob in .env.
 */

import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { put, del, get } from "@vercel/blob";

// Local filesystem configuration (development backend).
// Lives in server/uploads/ (gitignored via server/uploads/*) so that
// `npm run dev` and `npm start` keep working from any working directory.
const localUploadDirectory = fileURLToPath(
  new URL("./uploads/", import.meta.url)
);

// Blob storage pathname prefix for photos
const BLOB_PATH_PREFIX = "photos/";

const IMAGE_MIME_EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export class PhotoStorageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "PhotoStorageConfigError";
  }
}

/**
 * Decide which storage backend to use. Computed per call so tests and
 * serverless invocations always observe current configuration.
 *
 * @returns {"vercel-blob" | "filesystem"}
 */
export function resolvePhotoBackend(env = process.env) {
  const override = (env.PHOTO_STORAGE_BACKEND || "").trim().toLowerCase();
  if (override === "vercel-blob" || override === "filesystem") return override;
  const onVercel = env.VERCEL === "1";
  if (onVercel) {
    // OIDC-connected Blob stores (Vercel's current default) inject
    // BLOB_STORE_ID and a Vercel-managed OIDC token; the @vercel/blob SDK
    // resolves that authentication automatically. Legacy static-token
    // stores inject BLOB_READ_WRITE_TOKEN. Either shape is valid.
    const hasOidcStore = Boolean((env.BLOB_STORE_ID || "").trim());
    const hasStaticToken = Boolean((env.BLOB_READ_WRITE_TOKEN || "").trim());
    if (!hasOidcStore && !hasStaticToken) {
      throw new PhotoStorageConfigError(
        "Photo storage is not configured. Connect a Vercel Blob store to this project so BLOB_STORE_ID (OIDC) or BLOB_READ_WRITE_TOKEN (static token) is injected, or set PHOTO_STORAGE_BACKEND explicitly."
      );
    }
    return "vercel-blob";
  }
  return "filesystem";
}

function assertImageMimeType(mimeType) {
  if (!IMAGE_MIME_EXTENSIONS[mimeType]) {
    throw new Error("Unsupported image type.");
  }
}

/**
 * Store a photo buffer.
 *
 * @param {Buffer} buffer - The photo data
 * @param {string} mimeType - MIME type (image/jpeg, image/png, image/webp)
 * @param {string} originalName - Original filename
 * @returns {Promise<{id: string, fileName: string, mimeType: string, originalName: string}>}
 */
export async function storePhoto(buffer, mimeType, originalName) {
  assertImageMimeType(mimeType);
  const id = randomUUID();
  const extension = IMAGE_MIME_EXTENSIONS[mimeType];
  const original = path.basename(originalName || "").slice(0, 120) || "photo";

  if (resolvePhotoBackend() === "vercel-blob") {
    // Store in Vercel Blob with private access. The SDK automatically
    // authenticates with the OIDC token (BLOB_STORE_ID stores) or the
    // static BLOB_READ_WRITE_TOKEN (legacy stores).
    const pathname = `${BLOB_PATH_PREFIX}${id}.${extension}`;
    await put(pathname, buffer, {
      access: "private",
      contentType: mimeType,
      addRandomSuffix: false // UUID already guarantees uniqueness
    });
    return {
      id,
      fileName: pathname, // blob pathname is persisted in MongoDB
      mimeType,
      originalName: original
    };
  }

  // Store in local filesystem (preserved for local development)
  const fileName = `${id}.${extension}`;
  await mkdir(localUploadDirectory, { recursive: true });
  await writeFile(
    path.join(localUploadDirectory, fileName),
    buffer,
    { flag: "wx" }
  );
  return { id, fileName, mimeType, originalName: original };
}

async function bufferFromStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Retrieve a photo buffer (private, never exposed as a public URL).
 *
 * @param {string} fileName - The fileName stored in the database
 * @param {string} mimeType - MIME type fallback if the store cannot provide one
 * @returns {Promise<{buffer: Buffer, mimeType: string} | null>}
 */
export async function retrievePhoto(fileName, mimeType) {
  if (resolvePhotoBackend() === "vercel-blob") {
    try {
      // get() authenticates via OIDC or the static read-write token and
      // returns a stream; a missing blob resolves to null.
      const result = await get(fileName, { access: "private" });
      if (!result?.stream) return null;
      return {
        buffer: await bufferFromStream(result.stream),
        mimeType: result.blob?.contentType || mimeType
      };
    } catch (error) {
      console.error("Failed to retrieve blob:", error.message);
      return null;
    }
  }

  // Retrieve from local filesystem
  try {
    // Guard against path traversal: file names are generated server-side.
    const safeName = path.basename(fileName);
    const buffer = await readFile(path.join(localUploadDirectory, safeName));
    return { buffer, mimeType };
  } catch {
    return null;
  }
}

/**
 * Delete a photo.
 *
 * @param {string} fileName - The fileName stored in the database
 * @returns {Promise<void>}
 */
export async function deletePhoto(fileName) {
  if (resolvePhotoBackend() === "vercel-blob") {
    try {
      await del(fileName);
    } catch (error) {
      console.error("Failed to delete blob:", error.message);
    }
  } else {
    try {
      await unlink(path.join(localUploadDirectory, path.basename(fileName)));
    } catch {
      // Ignore errors if file doesn't exist
    }
  }
}

/**
 * Clean up multiple photos (used when sync fails after partial upload).
 *
 * @param {string[]} fileNames - Array of fileNames to delete
 * @returns {Promise<void>}
 */
export async function cleanupPhotos(fileNames) {
  await Promise.all(fileNames.map(deletePhoto));
}
