import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { fetchFromBackend } from "../../backend-helper";
import {
  revokeSessionToken,
  SESSION_COOKIE_NAME,
  verifySameOrigin,
} from "../../auth-session";

export async function POST(request: NextRequest) {
  const originError = verifySameOrigin(request);
  if (originError) return originError;

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (token) {
    // Notify backend to revoke upstream token while session cookie is still readable
    await fetchFromBackend("/logout", { method: "POST" }, 3000).catch(() => null);
    revokeSessionToken(token);
  }

  const response = NextResponse.json({ success: true, message: "Logged out successfully" });

  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    expires: new Date(0),
    path: "/",
  });

  return response;
}
