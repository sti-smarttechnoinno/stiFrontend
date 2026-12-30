import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { fetchFromBackend } from "../../backend-helper";
import { requireAuth } from "../../auth-session";

let memoryFeaturedId: string | number | null = null;

export async function GET() {
  if (memoryFeaturedId !== null) {
    return NextResponse.json(
      { featuredId: memoryFeaturedId },
      {
        headers: {
          "Cache-Control": "no-store, max-age=0",
        },
      }
    );
  }

  // Fetch news from backend to find featured or first published
  try {
    const res = await fetchFromBackend("/news", { cache: "no-store" }, 8000);
    if (res && res.ok) {
      const list = await res.json().catch(() => null);
      if (Array.isArray(list) && list.length > 0) {
        const publishedList = list.filter((item: any) => !item.status || item.status === "Published");
        const featuredItem = publishedList.find((item: any) => item.featured === true);
        if (featuredItem) {
          memoryFeaturedId = featuredItem.id;
          return NextResponse.json(
            { featuredId: featuredItem.id },
            { headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
        if (publishedList.length > 0) {
          memoryFeaturedId = publishedList[0].id;
          return NextResponse.json(
            { featuredId: publishedList[0].id },
            { headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
      }
    }
  } catch {}

  return NextResponse.json(
    { featuredId: 1 },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}

export async function POST(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "news:manage");
  if (errorResponse) return errorResponse;

  try {
    const body = await req.json();
    const targetId = body.id !== undefined ? body.id : body.featuredId;

    const isValidTarget =
      (typeof targetId === "string" && targetId.trim().length > 0 && targetId.length <= 128) ||
      (typeof targetId === "number" && Number.isFinite(targetId) && targetId > 0);

    if (isValidTarget) {
      memoryFeaturedId = targetId;

      // Update backend if supported
      fetchFromBackend(`/news/featured`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ featuredId: targetId }),
      }).catch(() => null);

      return NextResponse.json(
        { featuredId: memoryFeaturedId, success: true },
        {
          headers: {
            "Cache-Control": "no-store, max-age=0",
          },
        }
      );
    }

    return NextResponse.json({ error: "No article id provided" }, { status: 400 });
  } catch {
    return NextResponse.json({ error: "Failed to update featured article" }, { status: 400 });
  }
}
