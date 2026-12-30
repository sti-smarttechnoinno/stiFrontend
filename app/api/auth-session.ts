import crypto from "crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getPermissionsForRole } from "./roles/roles-store";

export const SESSION_COOKIE_NAME = "sti_admin_token";

export interface SessionUser {
  id: string | number;
  name: string;
  username: string;
  email: string;
  roleId: string;
  roleName: string;
  permissions: string[];
  backendToken?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET || process.env.SESSION_SECRET;
  if (secret && secret.trim().length > 0) {
    return secret;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("AUTH_SECRET or SESSION_SECRET must be set in production.");
  }
  return "sti-dev-fallback-secret-change-in-production";
}

function signPayload(payloadBase64Url: string): string {
  return crypto
    .createHmac("sha256", getAuthSecret())
    .update(payloadBase64Url)
    .digest("hex");
}

// Server-side revocation stores (per-process)
const revokedTokens = new Map<string, number>(); // jti -> expMs
const userInvalidBefore = new Map<string, number>(); // String(userId) -> timestampMs

function pruneRevokedTokens(now: number): void {
  if (revokedTokens.size <= 500) return;
  for (const [jti, exp] of revokedTokens.entries()) {
    if (now > exp) revokedTokens.delete(jti);
  }
}

export function revokeSessionToken(token: string | undefined): void {
  const session = parseAndVerifySessionToken(token);
  if (!session) return;
  const key = session.jti || crypto.createHash("sha256").update(token || "").digest("hex");
  const exp = session.exp || Date.now() + 30 * 24 * 60 * 60 * 1000;
  pruneRevokedTokens(Date.now());
  revokedTokens.set(key, exp);
}

export function invalidateUserSessions(userId: string | number): void {
  userInvalidBefore.set(String(userId), Date.now());
}

export function createSignedSessionToken(
  user: Omit<SessionUser, "exp" | "iat" | "jti">,
  ttlSeconds: number
): string {
  const now = Date.now();
  const payload: SessionUser = {
    ...user,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + ttlSeconds * 1000,
  };
  const payloadBase64Url = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const signature = signPayload(payloadBase64Url);
  return `sti_sess_v2.${payloadBase64Url}.${signature}`;
}

export function parseAndVerifySessionToken(token: string | undefined): SessionUser | null {
  if (!token) return null;

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "sti_sess_v2") {
    return null;
  }

  const [, payloadBase64Url, providedSig] = parts;
  if (!payloadBase64Url || !providedSig) return null;

  try {
    const expectedSig = signPayload(payloadBase64Url);
    const providedBuf = Buffer.from(providedSig, "hex");
    const expectedBuf = Buffer.from(expectedSig, "hex");

    if (
      providedBuf.length === 0 ||
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return null;
    }

    const rawJson = Buffer.from(payloadBase64Url, "base64url").toString("utf-8");
    const session = JSON.parse(rawJson) as SessionUser;
    const now = Date.now();

    if (!session || !session.id || (session.exp && now > session.exp)) {
      return null;
    }

    // Check explicit logout revocation
    const revKey = session.jti || crypto.createHash("sha256").update(token).digest("hex");
    const revExp = revokedTokens.get(revKey);
    if (revExp !== undefined && now <= revExp) {
      return null;
    }

    // Check user-level invalidation (deactivation, deletion, role change)
    const invalidBefore = userInvalidBefore.get(String(session.id));
    if (invalidBefore !== undefined && (session.iat ?? 0) <= invalidBefore) {
      return null;
    }

    return session;
  } catch {
    return null;
  }
}

export async function getAuthenticatedUser(request?: NextRequest): Promise<SessionUser | null> {
  let token: string | undefined;

  if (request) {
    token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  } else {
    try {
      const cookieStore = await cookies();
      token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    } catch {
      return null;
    }
  }

  const session = parseAndVerifySessionToken(token);
  if (!session) return null;

  const livePermissions = getPermissionsForRole(session.roleId, session.roleName);
  return {
    ...session,
    permissions: livePermissions,
  };
}

export function stripSensitiveSessionFields(user: SessionUser) {
  const { backendToken: _bt, exp: _exp, iat: _iat, jti: _jti, ...publicUser } = user;
  return publicUser;
}

export function verifySameOrigin(request: NextRequest): NextResponse | null {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return NextResponse.json({ error: "Cross-site request blocked" }, { status: 403 });
  }

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const expectedHost = (
        request.headers.get("x-forwarded-host") ||
        request.headers.get("host") ||
        request.nextUrl.host
      )
        .split(",")[0]
        .trim()
        .toLowerCase();
      if (expectedHost && originHost !== expectedHost) {
        return NextResponse.json({ error: "Cross-origin request blocked" }, { status: 403 });
      }
    } catch {
      return NextResponse.json({ error: "Invalid Origin header" }, { status: 403 });
    }
  }

  return null;
}

export async function requireAuth(
  request: NextRequest,
  requiredPermission?: string
): Promise<{ user: SessionUser; errorResponse: null } | { user: null; errorResponse: NextResponse }> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const originError = verifySameOrigin(request);
    if (originError) {
      return { user: null, errorResponse: originError };
    }
  }

  const user = await getAuthenticatedUser(request);
  if (!user) {
    return {
      user: null,
      errorResponse: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  if (
    requiredPermission &&
    user.roleId !== "super_admin" &&
    !user.permissions.includes(requiredPermission)
  ) {
    return {
      user: null,
      errorResponse: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  return { user, errorResponse: null };
}

// Password hashing helpers (scrypt + per-user salt)
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string | undefined): boolean {
  if (!stored || !password) return false;
  if (stored.startsWith("scrypt$")) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    const [, salt, hashHex] = parts;
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hashHex, "hex");
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  }
  const a = Buffer.from(password, "utf8");
  const b = Buffer.from(stored, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// In-memory sliding-window rate limiter per IP + key with bounded size & eviction
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
const MAX_RATE_LIMIT_ENTRIES = 5000;

export function checkRateLimit(
  request: NextRequest,
  bucket: string,
  maxRequests: number,
  windowMs: number
): NextResponse | null {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip = (forwarded ? forwarded.split(",")[0].trim() : request.headers.get("x-real-ip")) || "unknown";
  const key = `${bucket}:${ip}`;
  const now = Date.now();

  if (rateLimitStore.size > MAX_RATE_LIMIT_ENTRIES) {
    for (const [k, v] of rateLimitStore.entries()) {
      if (now > v.resetAt) rateLimitStore.delete(k);
    }
    if (rateLimitStore.size > MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = rateLimitStore.keys().next().value;
      if (oldestKey) rateLimitStore.delete(oldestKey);
    }
  }

  const entry = rateLimitStore.get(key);
  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }

  entry.count += 1;
  if (entry.count > maxRequests) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(Math.max(retryAfter, 1)) },
      }
    );
  }

  return null;
}
