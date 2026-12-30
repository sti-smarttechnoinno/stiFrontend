import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Derive backend base URL from BACKEND_API_URL by stripping "/api"
function getBackendBaseUrl(): string {
  const apiUrl =
    process.env.BACKEND_API_URL ||
    process.env.NEXT_PUBLIC_BACKEND_API_URL ||
    "http://127.0.0.1:8000/api";
  return apiUrl.replace(/\/api\/?$/, "");
}

const SAFE_INLINE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/pdf",
  "video/mp4",
  "video/webm",
]);

function isSafeSegment(seg: string): boolean {
  if (!seg || seg === "." || seg === "..") return false;
  if (seg.includes("\\") || seg.includes("/") || /[\x00-\x1f\x7f]/.test(seg)) return false;
  try {
    const decoded = decodeURIComponent(seg);
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

interface Params {
  params: Promise<{ path: string[] }>;
}

export async function GET(request: NextRequest, { params }: Params) {
  const { path } = await params;
  if (!Array.isArray(path) || path.length === 0 || !path.every(isSafeSegment)) {
    return new NextResponse("Invalid path", { status: 400 });
  }

  const encodedPath = path.map((seg) => encodeURIComponent(seg)).join("/");
  const backendBase = getBackendBaseUrl();

  try {
    const backendRes = await fetch(`${backendBase}/storage/${encodedPath}`, {
      cache: "no-store",
    });

    if (backendRes.ok) {
      const rawContentType = (backendRes.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const isSafeInline = SAFE_INLINE_CONTENT_TYPES.has(rawContentType);
      const contentType = isSafeInline ? rawContentType : "application/octet-stream";
      const blob = await backendRes.arrayBuffer();

      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "Cache-Control": "public, max-age=31536000, immutable",
      };
      if (!isSafeInline) {
        headers["Content-Disposition"] = "attachment";
      }

      return new NextResponse(blob, { status: 200, headers });
    }
  } catch {}

  return new NextResponse("File not found", { status: 404 });
}
