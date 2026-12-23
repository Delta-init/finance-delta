import {
  S3Client,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { env } from "../config/env";
import { isDemoChild } from "../demo/child";

/** Returns a configured S3Client pointed at R2, or null when R2 is not configured. */
function makeClient(): S3Client | null {
  if (!env.R2_ACCOUNT_ID || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    return null;
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
}

const client = makeClient();

export const storageConfigured = (): boolean => client !== null || isDemoChild();

export interface UploadedFile {
  key: string;
  url: string;
  size: number;
  mimeType: string;
  originalName: string;
}

/**
 * Make a client-supplied filename safe to put in a header.
 *
 * It reaches us as whatever the browser sent, and goes into
 * `Content-Disposition`. A quote closes the field early and a line break ends
 * the header outright, so anything the uploader chose to call the file could
 * otherwise decide what other headers the response carries.
 */
export function headerSafeName(name: string): string {
  const cleaned = (name || "file")
    // Quotes, backslashes and anything below space — CR and LF among them.
    .replace(/["\\]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .trim();
  return (cleaned || "file").slice(0, 120);
}

/** Upload a buffer to R2. Returns the public URL and key. */
export async function uploadFile(opts: {
  key: string;
  buffer: Buffer;
  mimeType: string;
  originalName: string;
}): Promise<UploadedFile> {
  // The demo keeps no files: what is attached there opens the sample receipt (publicUrlFor).
  if (isDemoChild()) return { key: opts.key, url: publicUrlFor(opts.key), size: opts.buffer.byteLength, mimeType: opts.mimeType, originalName: opts.originalName };
  if (!client) throw new Error("Storage not configured — add R2 env vars");

  await client.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: opts.key,
      Body: opts.buffer,
      ContentType: opts.mimeType,
      ContentDisposition: `inline; filename="${headerSafeName(opts.originalName)}"`,
      Metadata: { originalName: headerSafeName(opts.originalName) },
    }),
  );

  return { key: opts.key, url: publicUrlFor(opts.key), size: opts.buffer.byteLength, mimeType: opts.mimeType, originalName: opts.originalName };
}

/** The address a stored key is served from — built here, never taken from a client. */
export function publicUrlFor(key: string): string {
  if (isDemoChild()) return `${env.WEB_ORIGIN.split(",")[0]!.trim().replace(/\/$/, "")}/demo-receipt.svg?file=${key}`;
  return env.R2_PUBLIC_URL
    ? `${env.R2_PUBLIC_URL.replace(/\/$/, "")}/${key}`
    : `https://${env.R2_BUCKET_NAME}.${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${key}`;
}

/*
 * Nothing here deletes a stored object (the user, 2026-11-10: "no auto removal needed in the storage"). A file taken
 * off an invoice, a bill, an expense or a bank line stays in storage; only that record's link to it goes. The same
 * file is often linked from elsewhere — a sales CRM's lead, the CS Portal's course fees and MT5 Approvals — and
 * deleting it there left their receipts dead (six close receipts, 20–29 Oct 2026). Storage is cheap; a dead receipt
 * in front of an approver is not.
 */
