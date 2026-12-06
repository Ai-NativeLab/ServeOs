import type { Localized } from "./types";

/** The surface keys are also the screenshot filenames — see _lib/shots.ts. */
export const SURFACE_KEYS = ["storefront", "dashboard", "pos"] as const;
export type SurfaceKey = (typeof SURFACE_KEYS)[number];

export type SurfacesContent = {
  eyebrow: string;
  heading: string;
  /** `bullets` are concrete capabilities, not slogans. They exist to give the
   *  copy column real vertical content against a tall screenshot — a heading and
   *  one sentence leaves a void beside it. Three per surface. */
  bands: Record<SurfaceKey, { title: string; body: string; bullets: string[]; callout: string }>;
  whatsapp: {
    title: string;
    body: string;
    bullets: string[];
    callout: string;
    /** The contact name in the mocked conversation's header. Deliberately
     *  generic — it stands for the reader's own shop, not a named business. */
    contact: string;
    /** Decorative placeholder in the composer at the foot of the mock. */
    composer: string;
    chat: { from: "shop" | "customer"; text: string }[];
  };
};

export const SURFACES: Localized<SurfacesContent> = {
  ar: {
    eyebrow: "المنتج",
    heading: "هكذا يبدو العمل من الداخل.",
    bands: {
      storefront: {
        title: "المتجر",
        body: "صفحة طلب بالعربي على عنوان يحمل اسم متجرك، مصمَّمة للهاتف قبل أي شيء آخر.",
        bullets: ["نطاق فرعي مجاني باسم متجرك — والنطاق الخاص قريبًا", "أسماء المنتجات بالعربية والإنجليزية", "طلب برمز QR الخاص بمتجرك أو من رابط مباشر"],
        callout: "دون تطبيق يثبّته العميل",
      },
      dashboard: {
        title: "لوحة التحكم",
        body: "الطلبات والمنتجات والفروع والتقارير في مكان واحد، لحظة بلحظة.",
        bullets: ["الطلبات تصل فور إنشائها", "صلاحيات مختلفة لكل موظف", "تقرير واحد يفصّل المبيعات حسب الفرع"],
        callout: "تصل الطلبات فور إنشائها",
      },
      pos: {
        title: "نقطة البيع",
        body: "نقطة بيع كاملة على حاسوبك بنظام ويندوز أو ماك، ومبيعاتها تُجمَع مع الأونلاين في التقرير نفسه.",
        bullets: ["يعمل دون انقطاع عند ضعف الشبكة", "طباعة الإيصالات على طابعتك", "وردية وتسوية نقدية لكل نقطة بيع"],
        callout: "دون تسوية يدوية",
      },
    },
    whatsapp: {
      title: "واتساب",
      body: "يطلب العميل من محادثة مفتوحة لديه بالفعل، ويصل الطلب إلى لوحة التحكم كأي طلب آخر.",
      bullets: ["دون تطبيق يثبّته العميل", "سلة الطلب تنتقل إلى المتجر بضغطة", "سجل المحادثة مرتبط بالطلب"],
      callout: "نفس القناة التي يستخدمها كل يوم",
      contact: "متجرك",
      composer: "اكتب رسالة",
      chat: [
        { from: "customer", text: "أريد أن أطلب" },
        { from: "shop", text: "أهلًا 👋 تفضّل القائمة" },
        { from: "customer", text: "٢× شاورما، ١× ليمون بالنعناع" },
        { from: "shop", text: "طلب استلام باسم أحمد — نؤكّد؟" },
      ],
    },
  },
  en: {
    eyebrow: "The product",
    heading: "This is what the work actually looks like.",
    bands: {
      storefront: {
        title: "Storefront",
        body: "An Arabic ordering page at an address in your store's name, built mobile-first.",
        bullets: ["A free subdomain in your store's name — custom domains soon", "Product names in Arabic and English", "Order from your store's QR code or a direct link"],
        callout: "No app for the customer to install",
      },
      dashboard: {
        title: "Dashboard",
        body: "Orders, products, branches and reporting — one place, updating live.",
        bullets: ["Orders arrive the moment they are placed", "Per-role permissions for every member of staff", "One report that breaks sales down by branch"],
        callout: "Orders arrive as they happen",
      },
      pos: {
        title: "Point of sale",
        body: "A full counter on your Windows PC or Mac, with till sales landing in the same report as online.",
        bullets: ["Keeps selling through a weak connection", "Prints receipts on your own printer", "Shift and cash-up for every till"],
        callout: "Nothing to reconcile by hand",
      },
    },
    whatsapp: {
      title: "WhatsApp",
      body: "Customers order from a chat they already have open, and it lands in the dashboard like any other order.",
      bullets: ["No app for the customer to install", "The basket carries over to the storefront", "The conversation stays attached to the order"],
      callout: "The channel they already use daily",
      contact: "Your shop",
      composer: "Type a message",
      chat: [
        { from: "customer", text: "I'd like to order" },
        { from: "shop", text: "Hi 👋 here's the menu" },
        { from: "customer", text: "2× Shawarma, 1× Mint lemonade" },
        { from: "shop", text: "Pickup order for Ahmed — confirm?" },
      ],
    },
  },
};
