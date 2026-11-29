/**
 * Photo storage abstraction for FieldMesh.
 *
 * Supports two backends:
 * - Local filesystem (development / traditional hosting)
 * - Vercel Blob (production on Vercel)
 *
 * Photos are stored with private access and retrieved via authenticated API endpoints.
 */

import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { put, del, head } from "@vercel/blob";

// Detect environment
const isVercel = process.env.VERCEL === "1";
const blobStoreId = process.env.VERCEL_BLOB_STORE_ID;

// Local filesystem configuration
const localUploadDirectory = fileURLToPath(
  new URL("../uploads/", import.meta.url)
);

// Blob storage pathname prefix for photos
const BLOB_PATH_PREFIX = "photos/";

/**
 * Store a photo buffer.
 *
 * @param {Buffer} buffer - The photo data
 * @param {string} mimeType - MIME type (image/jpeg, image/png, image/webp)
 * @param {string} originalName - Original filename
 * @returns {Promise<{id: string, fileName: string, mimeType: string, originalName: string}>}
 */
export async function storePhoto(buffer, mimeType, originalName) {
  const id = randomUUID();
  const extension = mimeType === "image/jpeg" ? "jpg" :
                   mimeType === "image/png" ? "png" : "webp";

  if (isVercel && blobStoreId) {
    // Store in Vercel Blob with private access
    const pathname = `${BLOB_PATH_PREFIX}${id}.${extension}`;
    const blob = await put(pathname, buffer, {
      access: "private",
      contentType: mimeType,
      addRandomSuffix: false, // We use UUID for uniqueness
    });

    return {
      id,
      fileName: pathname, // Store pathname as fileName for blob
      mimeType,
      originalName: path.basename(originalName).slice(0, 120)
    };
  } else {
    // Store in local filesystem
    const fileName = `${id}.${extension}`;
    await mkdir(localUploadDirectory, { recursive: true });
    await writeFile(
      path.join(localUploadDirectory, fileName),
      buffer,
      { flag: "wx" }
    );

    return {
      id,
      fileName,
      mimeType,
      originalName: path.basename(originalName).slice(0, 120)
    };
  }
}

/**
 * Retrieve a photo buffer.
 *
 * @param {string} fileName - The fileName stored in the database
 * @param {string} mimeType - MIME type for fallback if needed
 * @returns {Promise<{buffer: Buffer, mimeType: string} | null>}
 */
export async function retrievePhoto(fileName, mimeType) {
  if (isVercel && blobStoreId) {
    // Retrieve from Vercel Blob
    try {
      const blobInfo = await head(fileName);
      if (!blobInfo) return null;

      // Fetch the blob content
      const response = await fetch(blobInfo.url, {
        headers: {
          Authorization: `Bearer ${process.env.VERCEL_BLOB_READ_WRITE_TOKEN}`
        }
      });

      if (!response.ok) return null;

      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        mimeType: blobInfo.contentType || mimeType
      };
    } catch (error) {
      console.error("Failed to retrieve blob:", error.message);
      return null;
    }
  } else {
    // Retrieve from local filesystem
    try {
      const filePath = path.join(localUploadDirectory, fileName);
      const buffer = await readFile(filePath);
      return { buffer, mimeType };
    } catch {
      return null;
    }
  }
}

/**
 * Delete a photo.
 *
 * @param {string} fileName - The fileName stored in the database
 * @returns {Promise<void>}
 */
export async function deletePhoto(fileName) {
  if (isVercel && blobStoreId) {
    try {
      await del(fileName);
    } catch (error) {
      console.error("Failed to delete blob:", error.message);
    }
  } else {
    try {
      await unlink(path.join(localUploadDirectory, fileName));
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
