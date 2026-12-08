/**
 * The storefront section model (#238). Pure and client-safe: the editor
 * validates with the same code the service stores with.
 *
 * `parsePageDocument` is the only way in. Every section's settings are parsed
 * by its type's schema (unknown keys dropped), every text is plain text, and
 * every URL is checked here — nothing a merchant types reaches the storefront
 * as markup, a style or an iframe source of their choosing.
 */
import { z } from "zod";
import { createI18n, type Locale } from "@/lib/i18n";

/** Every block type there is — store pages and landing pages draw from it. */
export const BLOCK_TYPES = [
  "hero", "banners", "category_tiles", "product_grid", "featured_product",
  "faq", "text_image", "video", "store_info", "catalog",
  "gallery_hero", "benefits", "order_form", "buy_bar",
] as const;
export type SectionType = (typeof BLOCK_TYPES)[number];

/** The sections of the home page and store pages (#238). */
export const SECTION_TYPES = [
  "hero", "banners", "category_tiles", "product_grid", "featured_product",
  "faq", "text_image", "video", "store_info", "catalog",
] as const satisfies readonly SectionType[];

/** The blocks of a single-product landing page (#239). */
export const LANDING_BLOCK_TYPES = [
  "gallery_hero", "benefits", "video", "faq", "text_image", "order_form", "buy_bar",
] as const satisfies readonly SectionType[];

export const PAGE_KINDS = ["home", "policy", "custom"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
/** A store page, or a landing page (#239). */
export type DocumentKind = PageKind | "landing";

/** Which block types a kind of document may hold. */
export function allowedTypes(kind: DocumentKind): readonly SectionType[] {
  return kind === "landing" ? LANDING_BLOCK_TYPES : SECTION_TYPES;
}

export const POLICY_SLUGS = ["about", "returns", "delivery", "privacy", "terms"] as const;
export type PolicySlug = (typeof POLICY_SLUGS)[number];
export const HOME_SLUG = "home";

/**
 * Where a policy or custom page is served. Not `/p/…`: the SEO work serves
 * products at `/p/<slug>` and categories at `/c/<slug>`.
 */
export function storePagePath(slug: string): string {
  return `/pages/${encodeURIComponent(slug)}`;
}

export const MAX_SECTIONS = 30;
export const LIMITS = { heading: 120, subheading: 240, label: 40, body: 2000, question: 200, answer: 1000, title: 80 } as const;

/**
 * What validation needs beyond the input: which page, and where this store's
 * uploads live (null = storage is not configured, so no image is accepted).
 */
export type ValidationContext = { kind: DocumentKind; mediaBase: string | null };
/** Re-reading a stored document checks image URLs' shape only; rendering re-checks them (`withAllowedImages`). */
type ParseContext = ValidationContext & { storedImages?: true };

const MARKUP = /<[a-zA-Z/!?]/;
// Control characters except tab and newline.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECTION_ID = /^[a-z0-9]{6,24}$/;

function cleanText(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(CONTROL, "").trim();
}

const text = (max: number) =>
  z.string().max(max, `At most ${max} characters`).default("")
    .transform(cleanText)
    .refine((v) => !MARKUP.test(v), "Plain text only (no HTML)");

const uuid = z.string().regex(UUID, "Not a valid id");

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isPlainHttps(u: URL | null): u is URL {
  return !!u && u.protocol === "https:" && !u.username && !u.password;
}

/** A link a merchant may put on a button: a path on this site, or an https URL. */
export function isSafeLink(href: string): boolean {
  if (href.length > 2048 || href !== href.trim()) return false;
  if (href.startsWith("/")) {
    // "//host" and "/\host" are protocol-relative in browsers.
    if (href.startsWith("//") || href.startsWith("/\\")) return false;
    return !/[\s\\]/.test(href);
  }
  return isPlainHttps(parseUrl(href));
}

/**
 * An image a merchant may show: https, from this store's own folder of the
 * public media bucket — i.e. an image that came through /api/media-upload.
 * Without storage configured there is no such folder, so nothing is allowed.
 */
export function isAllowedImageUrl(url: string, mediaBase: string | null): boolean {
  if (url.length > 2048) return false;
  const u = parseUrl(url);
  if (!isPlainHttps(u)) return false;
  if (!mediaBase) return false;
  const base = parseUrl(mediaBase);
  if (!base) return false;
  // Compare the normalised URL, so "../" cannot climb out of the folder.
  return u.origin === base.origin && u.pathname.startsWith(base.pathname) && !u.search && !u.hash;
}

const MAP_HOSTS: Record<string, (path: string) => boolean> = {
  "www.google.com": (p) => p.startsWith("/maps"),
  "google.com": (p) => p.startsWith("/maps"),
  "maps.google.com": () => true,
  "maps.app.goo.gl": () => true,
  "goo.gl": (p) => p.startsWith("/maps"),
  "maps.apple.com": () => true,
};

export function isAllowedMapUrl(url: string): boolean {
  if (url.length > 2048) return false;
  const u = parseUrl(url);
  if (!isPlainHttps(u)) return false;
  const rule = MAP_HOSTS[u.hostname];
  return !!rule && rule(u.pathname);
}

export type VideoRef = { provider: "youtube" | "vimeo"; id: string };
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_ID = /^\d{1,12}$/;
const YT_HOSTS = new Set(["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"]);

/** The provider and id of an allow-listed video URL, or null. */
export function parseVideoUrl(url: string): VideoRef | null {
  if (typeof url !== "string" || url.length > 2048) return null;
  const u = parseUrl(url.trim());
  if (!isPlainHttps(u)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  let id: string | null = null;
  if (YT_HOSTS.has(u.hostname)) {
    if (parts[0] === "watch") id = u.searchParams.get("v");
    else if ((parts[0] === "shorts" || parts[0] === "embed") && parts.length === 2) id = parts[1];
    return id && YT_ID.test(id) ? { provider: "youtube", id } : null;
  }
  if (u.hostname === "youtu.be") {
    id = parts.length === 1 ? parts[0] : null;
    return id && YT_ID.test(id) ? { provider: "youtube", id } : null;
  }
  if (u.hostname === "vimeo.com" || u.hostname === "www.vimeo.com") {
    id = parts.length === 1 ? parts[0] : null;
    return id && VIMEO_ID.test(id) ? { provider: "vimeo", id } : null;
  }
  if (u.hostname === "player.vimeo.com") {
    id = parts[0] === "video" && parts.length === 2 ? parts[1] : null;
    return id && VIMEO_ID.test(id) ? { provider: "vimeo", id } : null;
  }
  return null;
}

/** The canonical, stored form of a video URL. */
export function canonicalVideoUrl(v: VideoRef): string {
  return v.provider === "youtube" ? `https://www.youtube.com/watch?v=${v.id}` : `https://vimeo.com/${v.id}`;
}

/** The only iframe sources the storefront ever renders — built here, never taken from input. */
export function videoEmbedSrc(v: VideoRef): string {
  return v.provider === "youtube"
    ? `https://www.youtube-nocookie.com/embed/${v.id}`
    : `https://player.vimeo.com/video/${v.id}?dnt=1`;
}

function settingsSchemas(ctx: ParseContext) {
  const image = z.string().max(2048).default("").refine(
    (v) => v === "" || (ctx.storedImages ? isPlainHttps(parseUrl(v)) : isAllowedImageUrl(v, ctx.mediaBase)),
    "Upload the image from your dashboard (https only)",
  );
  const heading = { headingEn: text(LIMITS.heading), headingAr: text(LIMITS.heading) };
  return {
    hero: z.object({
      ...heading,
      subheadingEn: text(LIMITS.subheading), subheadingAr: text(LIMITS.subheading),
      imageUrl: image,
      ctaLabelEn: text(LIMITS.label), ctaLabelAr: text(LIMITS.label),
      ctaHref: z.string().default("").refine((v) => v === "" || isSafeLink(v), "Use a link on your store (/…) or an https:// address"),
    }),
    banners: z.object({}),
    category_tiles: z.object({ ...heading, categoryIds: z.array(uuid).max(12).default([]) }),
    product_grid: z.object({
      ...heading,
      source: z.enum(["category", "picked"]).default("category"),
      categoryId: z.union([uuid, z.literal("")]).default(""),
      productIds: z.array(uuid).max(24).default([]),
      limit: z.number().int().min(1).max(24).default(8),
    }),
    featured_product: z.object({
      ...heading,
      blurbEn: text(LIMITS.subheading), blurbAr: text(LIMITS.subheading),
      productId: z.union([uuid, z.literal("")]).default(""),
    }),
    faq: z.object({
      ...heading,
      items: z.array(z.object({
        questionEn: text(LIMITS.question), questionAr: text(LIMITS.question),
        answerEn: text(LIMITS.answer), answerAr: text(LIMITS.answer),
      })).max(20).default([]),
    }),
    text_image: z.object({
      ...heading,
      bodyEn: text(LIMITS.body), bodyAr: text(LIMITS.body),
      imageUrl: image,
      imagePosition: z.enum(["start", "end"]).default("end"),
    }),
    video: z.object({
      ...heading,
      url: z.string().max(2048).transform((v, c) => {
        const ref = parseVideoUrl(v);
        if (!ref) {
          c.issues.push({ code: "custom", message: "Use a YouTube or Vimeo link", input: v });
          return z.NEVER;
        }
        return canonicalVideoUrl(ref);
      }),
    }),
    store_info: z.object({
      ...heading,
      showHours: z.boolean().default(true),
      showMap: z.boolean().default(true),
      mapUrl: z.string().default("").refine((v) => v === "" || isAllowedMapUrl(v), "Use a Google Maps or Apple Maps link"),
    }),
    catalog: z.object({}),
    gallery_hero: z.object({
      headlineEn: text(LIMITS.heading), headlineAr: text(LIMITS.heading),
      subheadlineEn: text(LIMITS.subheading), subheadlineAr: text(LIMITS.subheading),
      imageUrls: z.array(z.string().max(2048).refine(
        (v) => (ctx.storedImages ? isPlainHttps(parseUrl(v)) : isAllowedImageUrl(v, ctx.mediaBase)),
        "Upload the image from your dashboard (https only)",
      ))
        .max(6, "At most 6 extra images").default([]),
    }),
    benefits: z.object({
      ...heading,
      items: z.array(z.object({ textEn: text(LIMITS.subheading), textAr: text(LIMITS.subheading) })).max(10).default([]),
    }),
    order_form: z.object({ ...heading, buttonLabelEn: text(LIMITS.label), buttonLabelAr: text(LIMITS.label) }),
    buy_bar: z.object({ labelEn: text(LIMITS.label), labelAr: text(LIMITS.label) }),
  } satisfies Record<SectionType, z.ZodType>;
}

type Schemas = ReturnType<typeof settingsSchemas>;
export type SectionSettings<T extends SectionType = SectionType> = z.output<Schemas[T]>;
export type Section<T extends SectionType = SectionType> = T extends SectionType
  ? { id: string; type: T; hidden: boolean; settings: SectionSettings<T> }
  : never;
export type PageDocument = { v: 1; titleEn: string; titleAr: string; sections: Section[] };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: Record<string, string> };

function isAllowedType(v: unknown, kind: DocumentKind): v is SectionType {
  return typeof v === "string" && (allowedTypes(kind) as readonly string[]).includes(v);
}

/** Validates an untrusted page document. Errors are keyed by path ("sections.2.settings.bodyEn"). */
export function parsePageDocument(input: unknown, ctx: ValidationContext): ParseResult<PageDocument> {
  return parse(input, ctx);
}

function parse(input: unknown, ctx: ParseContext): ParseResult<PageDocument> {
  const errors: Record<string, string> = {};
  const obj = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const titleSchema = text(LIMITS.title);
  const titles = { titleEn: "", titleAr: "" };
  for (const key of ["titleEn", "titleAr"] as const) {
    const r = titleSchema.safeParse(obj[key] ?? undefined);
    if (r.success) titles[key] = r.data;
    else errors[key] = r.error.issues[0]?.message ?? "Invalid";
  }
  if (ctx.kind !== "home" && !titles.titleEn && !titles.titleAr && !errors.titleEn && !errors.titleAr) {
    errors.titleEn = "Give the page a title";
  }

  const raw = Array.isArray(obj.sections) ? obj.sections : null;
  if (!raw) errors.sections = "Sections must be a list";
  else if (raw.length > MAX_SECTIONS) errors.sections = `At most ${MAX_SECTIONS} sections`;

  const schemas = settingsSchemas(ctx);
  const sections: Section[] = [];
  const seen = new Set<string>();
  let catalogs = 0;
  let forms = 0;
  let bars = 0;
  (raw ?? []).slice(0, MAX_SECTIONS).forEach((entry, i) => {
    const s = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const at = `sections.${i}`;
    if (typeof s.id !== "string" || !SECTION_ID.test(s.id)) errors[`${at}.id`] = "Invalid section id";
    else if (seen.has(s.id)) errors[`${at}.id`] = "Duplicate section id";
    else seen.add(s.id);
    if (!isAllowedType(s.type, ctx.kind)) {
      errors[`${at}.type`] = "Unknown section type";
      return;
    }
    if (s.type === "order_form") {
      forms += 1;
      if (forms > 1) errors[`${at}.type`] = "A landing page has one order form";
      else if (s.hidden === true) errors[`${at}.hidden`] = "The order form cannot be hidden";
    }
    if (s.type === "buy_bar" && ++bars > 1) errors[`${at}.type`] = "A landing page has one buy button";
    if (s.type === "catalog") {
      catalogs += 1;
      if (ctx.kind !== "home") errors[`${at}.type`] = "The full catalog can only be shown on the home page";
      else if (catalogs > 1) errors[`${at}.type`] = "The catalog can be shown once";
      else if (s.hidden === true) errors[`${at}.hidden`] = "The catalog carries the cart and ordering, so it cannot be hidden";
    }
    const parsed = schemas[s.type].safeParse(s.settings ?? {});
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors[[at, "settings", ...issue.path.map(String)].join(".")] = issue.message;
      }
      return;
    }
    sections.push({ id: String(s.id), type: s.type, hidden: s.hidden === true, settings: parsed.data } as Section);
  });

  if (ctx.kind === "home" && raw && catalogs === 0 && !errors.sections) {
    errors.sections = "The home page must keep the catalog section (it carries the cart and ordering)";
  }
  if (ctx.kind === "landing" && raw && forms === 0 && !errors.sections) {
    errors.sections = "A landing page needs its order form";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { v: 1, ...titles, sections } };
}

/**
 * A stored document, re-validated on read. Anything that no longer parses is
 * ignored (null) rather than rendered. Image URLs are checked for shape only
 * here: whatever renders a stored document for shoppers passes it through
 * `withAllowedImages` with the store's media folder first.
 */
export function storedPageDocument(json: unknown, kind: DocumentKind): PageDocument | null {
  if (!json || typeof json !== "object" || (json as { v?: unknown }).v !== 1) return null;
  const r = parse(json, { kind, mediaBase: null, storedImages: true });
  return r.ok ? r.value : null;
}

/**
 * The render-time re-check of a stored document's images: any image not in
 * this store's media folder now (another store's, a typed-in address, or any
 * image at all when storage is not configured) is dropped, the rest of the
 * section still renders.
 */
export function withAllowedImages(doc: PageDocument, mediaBase: string | null): PageDocument {
  return {
    ...doc,
    sections: doc.sections.map((s) => {
      if (s.type === "gallery_hero") {
        const kept = s.settings.imageUrls.filter((url) => isAllowedImageUrl(url, mediaBase));
        return kept.length === s.settings.imageUrls.length ? s : ({ ...s, settings: { ...s.settings, imageUrls: kept } } as Section);
      }
      if (s.type !== "hero" && s.type !== "text_image") return s;
      const url = s.settings.imageUrl;
      return url && !isAllowedImageUrl(url, mediaBase) ? ({ ...s, settings: { ...s.settings, imageUrl: "" } } as Section) : s;
    }),
  };
}

/** A fresh section id (lower-case alphanumerics, as the parser requires). */
export function newSectionId(): string {
  const bytes = new Uint8Array(9);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/** A section of `type` with every setting at its default. */
export function emptySection(type: SectionType, id = newSectionId()): Section {
  // A video has no valid default URL: it starts empty and must be filled in
  // before the page saves.
  const settings = type === "video"
    ? { headingEn: "", headingAr: "", url: "" }
    : settingsSchemas({ kind: "home", mediaBase: null })[type].parse({});
  return { id, type, hidden: false, settings } as Section;
}

function titleFor(locale: Locale, slug: PolicySlug): string {
  return createI18n(locale).t(`pages.policy.${slug}` as const);
}

/**
 * The document a page starts from. Home: exactly today's storefront (the
 * banners strip, then the catalog), so publishing it unedited changes
 * nothing. A policy page: titled in both languages, one empty text section.
 */
export function defaultDocument(kind: PageKind, slug?: string): PageDocument {
  if (kind === "home") {
    return { v: 1, titleEn: "", titleAr: "", sections: [
      { id: "banners0", type: "banners", hidden: false, settings: {} },
      { id: "catalog0", type: "catalog", hidden: false, settings: {} },
    ] };
  }
  const policy = (POLICY_SLUGS as readonly string[]).includes(slug ?? "") ? (slug as PolicySlug) : null;
  const text0 = emptySection("text_image", "text0000");
  return {
    v: 1,
    titleEn: policy ? titleFor("en", policy) : "",
    titleAr: policy ? titleFor("ar", policy) : "",
    sections: [text0],
  };
}

export type SectionChange =
  | { kind: "added" | "removed" | "hidden" | "shown" | "edited"; id: string; type: SectionType }
  | { kind: "moved"; id: string; type: SectionType; from: number; to: number }
  | { kind: "title" };

/**
 * What a publish changes, section by section (null = nothing published yet).
 * Positions are 1-based. A section counts as moved only when its order
 * relative to the sections on both sides changed — adding or removing
 * another one does not move it.
 */
export function sectionChanges(before: PageDocument | null, after: PageDocument): SectionChange[] {
  const out: SectionChange[] = [];
  const prev = before?.sections ?? [];
  if (before && (before.titleEn !== after.titleEn || before.titleAr !== after.titleAr)) out.push({ kind: "title" });
  const prevById = new Map(prev.map((s, i) => [s.id, { s, i }]));
  const nextIds = new Set(after.sections.map((s) => s.id));
  const commonBefore = prev.filter((s) => nextIds.has(s.id)).map((s) => s.id);
  const commonAfter = after.sections.filter((s) => prevById.has(s.id)).map((s) => s.id);

  after.sections.forEach((s, i) => {
    const old = prevById.get(s.id);
    if (!old) {
      out.push({ kind: "added", id: s.id, type: s.type });
      return;
    }
    if (commonBefore.indexOf(s.id) !== commonAfter.indexOf(s.id)) {
      out.push({ kind: "moved", id: s.id, type: s.type, from: old.i + 1, to: i + 1 });
    }
    if (old.s.hidden !== s.hidden) out.push({ kind: s.hidden ? "hidden" : "shown", id: s.id, type: s.type });
    if (JSON.stringify(old.s.settings) !== JSON.stringify(s.settings) || old.s.type !== s.type) {
      out.push({ kind: "edited", id: s.id, type: s.type });
    }
  });
  for (const s of prev) if (!nextIds.has(s.id)) out.push({ kind: "removed", id: s.id, type: s.type });
  return out;
}
