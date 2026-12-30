import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHttpUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {}
  return "";
}

export async function readBoundedJson(
  req: NextRequest,
  maxBytes: number
): Promise<{ data: any; errorResponse: null } | { data: null; errorResponse: NextResponse }> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        data: null,
        errorResponse: NextResponse.json({ error: "Payload too large" }, { status: 413 }),
      };
    }
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return {
      data: null,
      errorResponse: NextResponse.json({ error: "Invalid request body" }, { status: 400 }),
    };
  }

  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    return {
      data: null,
      errorResponse: NextResponse.json({ error: "Payload too large" }, { status: 413 }),
    };
  }

  try {
    const data = JSON.parse(rawText);
    return { data, errorResponse: null };
  } catch {
    return {
      data: null,
      errorResponse: NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }),
    };
  }
}

const ALLOWED_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export function sanitizeAttachmentFilename(name: unknown, fallback: string): string {
  const raw = typeof name === "string" && name.trim() ? name.trim() : fallback;
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return cleaned || fallback;
}

export function extractSafeResendAttachment(
  fileObj: any,
  defaultName: string,
  maxBase64Bytes = 5 * 1024 * 1024
): { filename: string; content: string } | null {
  if (!fileObj || typeof fileObj !== "object" || typeof fileObj.url !== "string") {
    return null;
  }

  const match = fileObj.url.match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;

  const mime = match[1].toLowerCase().trim();
  const base64Content = match[2];
  if (!ALLOWED_ATTACHMENT_MIMES.has(mime)) return null;
  if (!base64Content || base64Content.length > maxBase64Bytes) return null;

  return {
    filename: sanitizeAttachmentFilename(fileObj.name, defaultName),
    content: base64Content,
  };
}
