import { cookies } from "next/headers";

let cachedWorkingBaseUrl: string | null = null;
let lastCheckTime = 0;
const CHECK_CACHE_TTL_MS = 60000; // 60 seconds

export async function getBackendTokenFromSession(): Promise<string | null> {
  try {
    const cookieStore = await cookies();
    const rawCookie = cookieStore.get("sti_admin_token")?.value;
    if (rawCookie) {
      const parts = rawCookie.split("_");
      const payloadBase64 = parts[parts.length - 1];
      const rawJson = Buffer.from(payloadBase64, "base64").toString("utf-8");
      const session = JSON.parse(rawJson);
      return session?.backendToken || null;
    }
  } catch {
    // cookies() may throw outside of request context (e.g. static rendering)
  }
  return null;
}

export async function fetchFromBackend(endpoint: string, options: RequestInit = {}, timeoutMs = 5000): Promise<Response | null> {
  const headers = new Headers(options.headers || {});

  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }

  if (!headers.has("Origin")) {
    headers.set("Origin", "https://stialgerie.com");
  }

  if (!headers.has("Referer")) {
    headers.set("Referer", "https://stialgerie.com/");
  }

  if (!headers.has("X-Requested-With")) {
    headers.set("X-Requested-With", "XMLHttpRequest");
  }

  if (!headers.has("Authorization")) {
    const token = await getBackendTokenFromSession();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
  }

  const effectiveOptions: RequestInit = {
    ...options,
    headers,
  };

  const urlsToTry: string[] = [];

  // 1. If we have a recently verified working URL, try it first for instant response
  if (cachedWorkingBaseUrl && Date.now() - lastCheckTime < CHECK_CACHE_TTL_MS) {
    urlsToTry.push(cachedWorkingBaseUrl);
  }

  const primaryUrl = process.env.BACKEND_API_URL || process.env.NEXT_PUBLIC_BACKEND_API_URL;
  const fallbackUrlsRaw = process.env.BACKEND_FALLBACK_URLS || process.env.NEXT_PUBLIC_BACKEND_FALLBACK_URLS;

  if (primaryUrl) {
    const cleanUrl = primaryUrl.replace(/\/+$/, "");
    urlsToTry.push(cleanUrl);

    if (cleanUrl.startsWith("http://")) {
      urlsToTry.push(cleanUrl.replace("http://", "https://"));
    } else if (cleanUrl.startsWith("https://")) {
      urlsToTry.push(cleanUrl.replace("https://", "http://"));
    }
  }

  if (fallbackUrlsRaw) {
    const list = fallbackUrlsRaw.split(",").map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean);
    urlsToTry.push(...list);
  } else if (!primaryUrl) {
    const port = process.env.BACKEND_PORT || "8000";
    urlsToTry.push(`http://127.0.0.1:${port}/api`);
    urlsToTry.push(`http://localhost:${port}/api`);
  }

  // Remove duplicates while maintaining order
  const uniqueUrls = Array.from(new Set(urlsToTry));

  for (const baseUrl of uniqueUrls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
      const fullUrl = `${baseUrl}${cleanEndpoint}`;

      const res = await fetch(fullUrl, {
        cache: "no-store",
        ...effectiveOptions,
        redirect: "follow",
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res && res.status < 500) {
        if (res.status !== 404) {
          cachedWorkingBaseUrl = baseUrl;
          lastCheckTime = Date.now();
        }
        return res;
      }
    } catch (err) {
      // Clear cached URL if network connection failed
      if (cachedWorkingBaseUrl === baseUrl) {
        cachedWorkingBaseUrl = null;
      }
    }
  }

  return null;
}
