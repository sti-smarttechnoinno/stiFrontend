import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { requireAuth } from "../../auth-session";

export interface CategoryTranslation {
  en: string;
  ar: string;
  fr: string;
}

export interface ApiCategoryItem {
  id: string;
  translations: CategoryTranslation;
}

const defaultCategories: ApiCategoryItem[] = [
  {
    id: "company-news",
    translations: {
      en: "Company News",
      ar: "أخبار الشركة",
      fr: "Actualités de l'entreprise",
    },
  },
  {
    id: "product-update",
    translations: {
      en: "Product Update",
      ar: "تحديثات المنتجات",
      fr: "Mises à jour des produits",
    },
  },
  {
    id: "partnership",
    translations: {
      en: "Partnership",
      ar: "الشراكات",
      fr: "Partenariats",
    },
  },
  {
    id: "wholesale-promotions",
    translations: {
      en: "Wholesale Promotions",
      ar: "العروض الترويجية بالجملة",
      fr: "Promotions de gros",
    },
  },
  {
    id: "events-announcements",
    translations: {
      en: "Events & Announcements",
      ar: "الفعاليات والإعلانات",
      fr: "Événements & Annonces",
    },
  },
];

let memoryCategories: ApiCategoryItem[] | null = null;

function getCategories(): ApiCategoryItem[] {
  if (!memoryCategories) {
    memoryCategories = [...defaultCategories];
  }
  return memoryCategories;
}

export async function GET() {
  return NextResponse.json(getCategories(), {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

export async function POST(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "news:manage");
  if (errorResponse) return errorResponse;

  try {
    const body = await req.json();
    const { en, ar, fr } = body;
    
    if (!en?.trim() || !ar?.trim() || !fr?.trim()) {
      return NextResponse.json({ error: "Translations for EN, AR, FR are required" }, { status: 400 });
    }

    const id = en.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    if (!id) {
      return NextResponse.json({ error: "English category name must contain alphanumeric characters" }, { status: 400 });
    }

    const cats = getCategories();
    if (cats.length >= 50) {
      return NextResponse.json({ error: "Maximum category limit reached" }, { status: 400 });
    }
    // Check if category already exists
    if (!cats.some((c) => c.id === id)) {
      cats.push({
        id,
        translations: {
          en: en.trim(),
          ar: ar.trim(),
          fr: fr.trim(),
        },
      });
    }
    return NextResponse.json(cats, {
      status: 201,
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch {
    return NextResponse.json({ error: "Failed to add category" }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "news:manage");
  if (errorResponse) return errorResponse;

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (id) {
      memoryCategories = getCategories().filter((c) => c.id !== id);
    }
    return NextResponse.json(memoryCategories || defaultCategories, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch {
    return NextResponse.json({ error: "Failed to delete category" }, { status: 400 });
  }
}
