import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { fetchFromBackend } from "../../backend-helper";
import { getPermissionsForRole } from "../../roles/roles-store";
import { getMemoryUsers, UserItem } from "../../users/users-store";
import {
  checkRateLimit,
  createSignedSessionToken,
  SESSION_COOKIE_NAME,
  stripSensitiveSessionFields,
  verifyPassword,
  verifySameOrigin,
} from "../../auth-session";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(request: NextRequest) {
  const originError = verifySameOrigin(request);
  if (originError) return originError;

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return NextResponse.json({ error: "Unsupported Content-Type." }, { status: 415 });
  }

  const rateLimited = checkRateLimit(request, "auth-login", 10, 15 * 60 * 1000);
  if (rateLimited) return rateLimited;

  try {
    const body = await request.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: "Username and Password are required." }, { status: 400 });
    }

    const { username, password, rememberMe } = body;

    const rawInput = (username || body.email || "").toString().trim();
    const cleanUsername = rawInput.toLowerCase().replace(/^@/, "");
    const inputPassword = String(password || "").trim();

    if (!cleanUsername || !inputPassword) {
      return NextResponse.json({ error: "Username and Password are required." }, { status: 400 });
    }

    let dbUser: any = null;
    let backendToken: string | undefined = undefined;
    let backendRejected = false;

    // 1. Authenticate user against Backend DB API if reachable and healthy
    try {
      const backendRes = await fetchFromBackend("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: cleanUsername,
          email: rawInput,
          password: inputPassword,
        }),
      }, 2500).catch(() => null);

      if (backendRes && backendRes.ok) {
        const backendData = await backendRes.json().catch(() => null);
        if (backendData?.user) {
          dbUser = backendData.user;
          backendToken = backendData.token;
        }
      } else if (backendRes && (backendRes.status === 401 || backendRes.status === 403 || backendRes.status === 422)) {
        backendRejected = true;
      }
    } catch {
      // Backend error, ignore and fallback to local user store
    }

    if (backendRejected) {
      return NextResponse.json(
        { error: "Invalid login credentials." },
        { status: 401 }
      );
    }

    // 2. If backend service is down/unreachable, query local user records
    if (!dbUser) {
      const users = getMemoryUsers();
      const inputLower = cleanUsername.toLowerCase();
      const rawLower = rawInput.toLowerCase();

      const localUser = users.find((u: UserItem) => {
        const uName = (u?.username || "").toLowerCase().trim().replace(/^@/, "");
        const uEmail = (u?.email || "").toLowerCase().trim();
        const uDisplayName = (u?.name || "").toLowerCase().trim();
        return (
          (uName && (uName === inputLower || uName === rawLower)) ||
          (uEmail && (uEmail === inputLower || uEmail === rawLower)) ||
          (uDisplayName && (uDisplayName === inputLower || uDisplayName === rawLower))
        );
      });

      if (!localUser || !verifyPassword(inputPassword, localUser.password)) {
        return NextResponse.json(
          { error: "Invalid login credentials." },
          { status: 401 }
        );
      }

      dbUser = localUser;
    }

    if (dbUser.status === "Inactive") {
      return NextResponse.json(
        { error: "Your account is currently inactive. Please contact an Administrator." },
        { status: 403 }
      );
    }

    const roleId = dbUser.role_id || dbUser.roleId || "viewer";
    const roleName = dbUser.role_name || dbUser.roleName || "Viewer";
    const permissions = getPermissionsForRole(roleId, roleName);

    const sessionUser = {
      id: dbUser.id,
      name: dbUser.name,
      username: (dbUser.username || cleanUsername).toLowerCase().replace(/^@/, ""),
      email: dbUser.email || "",
      roleId,
      roleName,
      permissions,
      backendToken,
    };

    const maxAge = rememberMe ? 60 * 60 * 24 * 30 : 60 * 60 * 24;
    const token = createSignedSessionToken(sessionUser, maxAge);

    const response = NextResponse.json({
      success: true,
      user: stripSensitiveSessionFields(sessionUser),
    });

    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: token,
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge,
    });

    return response;
  } catch (err: any) {
    console.error("Login Route Error:", err);
    return NextResponse.json(
      { error: "Invalid login credentials." },
      { status: 401 }
    );
  }
}
