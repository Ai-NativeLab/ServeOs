import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Locale } from "@/shared/errors";
import { fulfillmentTypeEnum } from "@/server/ordering/schema";
import { products, productVariants } from "@/server/catalog/schema";
import { UNIT_OF_MEASURE_VALUES } from "@/server/catalog/uom-values";
import { VERTICAL_IDS } from "@/server/verticals";
import { CHROME } from "./chrome";
import { STORY } from "./story";
import { SURFACES } from "./surfaces";
import { DEMO } from "./demo";
import { FAQ } from "./faq";
import { OUTCOMES } from "./outcomes";
import { PRICING } from "./pricing";
import { TRADE_CONTENT, SOON } from "./trades";

/**
 * The marketing site may promise only what the product does. These tests pin
 * the claims that were once ahead of the code (#263), and where a fact can be
 * read off the product they read it — so the day dine-in or a barcode column
 * ships, the matching guard steps aside by itself instead of being deleted.
 *
 * A feature card flagged `roadmap` is exempt: it renders a "Soon" chip, which
 * is the one honest way to name something that is not built yet.
 */
type Claim = { where: string; text: string };

function strings(value: unknown, where: string): Claim[] {
  if (typeof value === "string") return [{ where, text: value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${where}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => strings(v, `${where}.${k}`));
  }
  return [];
}

/** Every sentence a reader can see in one language, minus the labelled roadmap cards. */
function claims(locale: Locale): Claim[] {
  const modules = { CHROME, STORY, SURFACES, DEMO, FAQ, OUTCOMES, PRICING };
  const shared = Object.entries(modules).flatMap(([name, mod]) => strings(mod[locale], name));
  const trades = VERTICAL_IDS.flatMap((id) => {
    const t = TRADE_CONTENT[id][locale];
    const shipped = { ...t, features: t.features.filter((f) => !f.roadmap) };
    return strings(shipped, `trades.${id}`);
  });
  return [...shared, ...trades];
}

/** Page metadata lives in the route files, not the content modules. */
const routeSource = (file: string) =>
  readFileSync(path.join(process.cwd(), "src/app/(marketing)/[lang]", file), "utf8");
const metadataClaims = (): Claim[] => ["page.tsx", "pricing/page.tsx"].flatMap((file) =>
  [...routeSource(file).matchAll(/(?:title|description):\s*\n?\s*"([^"]+)"/g)].map((m) => ({ where: file, text: m[1] })));

const offending = (all: Claim[], pattern: RegExp) =>
  all.filter((c) => pattern.test(c.text)).map((c) => `${c.where}: ${c.text}`);

const LOCALES: Locale[] = ["ar", "en"];
const everything = (locale: Locale) => [...claims(locale), ...metadataClaims()];

describe("marketing truthfulness", () => {
  it("promises ordering from a table only once an order can be dine-in", () => {
    // Orders are pickup or delivery; the one QR a store has opens its storefront.
    if ((fulfillmentTypeEnum.enumValues as readonly string[]).includes("dine_in")) return;
    for (const locale of LOCALES) {
      expect(offending(everything(locale), /\btables?\b|dine[- ]?in|طاول/i), locale).toEqual([]);
    }
  });

  it("sells barcode scanning only as a roadmap card until the catalog stores a barcode", () => {
    if ("barcode" in products || "barcode" in productVariants) return;
    for (const locale of LOCALES) {
      expect(offending(everything(locale), /barcode|\bscan\b|باركود/i), locale).toEqual([]);
    }
  });

  it("prices timber only in units a product can actually be priced in", () => {
    // Dimensional units are the linear metre, the square metre and the board foot.
    if ((UNIT_OF_MEASURE_VALUES as readonly string[]).includes("m3")) return;
    for (const locale of LOCALES) {
      expect(offending(everything(locale), /cubic|m³|م٣|المكعب/i), locale).toEqual([]);
    }
  });

  it("names cut lists and generic substitutes only on their roadmap cards", () => {
    for (const locale of LOCALES) {
      expect(offending(everything(locale), /cut[- ]lists?|قائمة القص|قوائم القص|قائمةُ قص|substitut|بدائل|البديل/i), locale).toEqual([]);
    }
  });

  it("offers a custom domain and data export only as coming soon", () => {
    // Storefronts are served on <slug>.<root> only, and there is no export
    // download anywhere in the dashboard. Both are on the roadmap, so each
    // mention has to say so in the same sentence.
    for (const locale of LOCALES) {
      const soon = locale === "ar" ? /قريبًا/ : /\bsoon\b/i;
      const mentions = everything(locale).filter((c) =>
        /custom domains?|own domain|نطاقك|نطاق خاص|النطاق الخاص|\bexport|تصدير/i.test(c.text));
      expect(mentions.length, locale).toBeGreaterThan(0);
      expect(mentions.filter((c) => !soon.test(c.text)).map((c) => `${c.where}: ${c.text}`), locale).toEqual([]);
    }
  });

  it("describes the point of sale as the Windows and Mac app it is, without hardware it cannot drive", () => {
    for (const locale of LOCALES) {
      // No browser till, and nothing kicks a cash drawer.
      expect(offending(everything(locale), /any device|cash drawer|أي جهاز|درج نقدية/i), locale).toEqual([]);
    }
    const hardware = { ar: FAQ.ar.items[0].a, en: FAQ.en.items[0].a };
    expect(hardware.en).toMatch(/Windows/);
    expect(hardware.en).toMatch(/Mac/);
    expect(hardware.ar).toMatch(/ويندوز/);
    expect(hardware.ar).toMatch(/ماك/);
  });

  it("shows a WhatsApp conversation the assistant can really have", () => {
    // The assistant confirms a pickup order by name and never quotes a total
    // in the chat (src/server/whatsapp/reducer.ts, confirmSummary).
    for (const locale of LOCALES) {
      const chat = SURFACES[locale].whatsapp.chat.map((m, i) => ({ where: `chat[${i}]`, text: m.text }));
      expect(offending(chat, /total|EGP|الإجمالي|ج\.م/i), locale).toEqual([]);
    }
  });

  it("keeps every unbuilt feature card labelled as coming soon, in both languages", () => {
    // By position, because the two languages must flag the same cards.
    const flagged = (locale: Locale) => Object.fromEntries(VERTICAL_IDS.map((id) =>
      [id, TRADE_CONTENT[id][locale].features.flatMap((f, i) => (f.roadmap ? [i] : []))]));
    expect(flagged("ar")).toEqual(flagged("en"));

    const titles = VERTICAL_IDS.flatMap((id) => TRADE_CONTENT[id].en.features.filter((f) => f.roadmap).map((f) => f.title));
    expect(titles.sort()).toEqual(["Barcode Checkout", "Cut-to-Order Lists", "Generic Substitutes", "Table Reservations"]);
    expect(SOON).toEqual({ ar: "قريبًا", en: "Soon" });
  });
});
