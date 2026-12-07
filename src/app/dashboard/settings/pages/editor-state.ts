/**
 * The page editor's list operations and labels (#238). Pure: the editor
 * component calls these, and the server re-validates whatever it is sent.
 */
import {
  emptySection, SECTION_TYPES, type PageKind, type Section, type SectionChange, type SectionType,
} from "@/server/pages/sections";

export const SECTION_LABELS: Record<SectionType, string> = {
  hero: "Hero banner",
  banners: "Your banners",
  category_tiles: "Category tiles",
  product_grid: "Product grid",
  featured_product: "Featured product",
  faq: "Questions and answers",
  text_image: "Text with image",
  video: "Video",
  store_info: "Store info and hours",
  catalog: "Full catalog",
};

/** The section at `index` moved by `delta` places; the same list when it would leave the ends. */
export function moveSection(list: Section[], index: number, delta: -1 | 1): Section[] {
  const to = index + delta;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

export function toggleHidden(list: Section[], id: string): Section[] {
  return list.map((s) => (s.id === id ? ({ ...s, hidden: !s.hidden } as Section) : s));
}

export function removeSection(list: Section[], id: string): Section[] {
  return list.filter((s) => s.id !== id);
}

export function addSection(list: Section[], type: SectionType): Section[] {
  return [...list, emptySection(type)];
}

export function updateSettings(list: Section[], id: string, settings: Section["settings"]): Section[] {
  return list.map((s) => (s.id === id ? ({ ...s, settings } as Section) : s));
}

/**
 * What the "Add section" menu offers: the catalog only on the home page and
 * only when it is missing; the store's banners strip only on the home page.
 */
export function addableTypes(kind: PageKind, list: Section[]): SectionType[] {
  return SECTION_TYPES.filter((t) => {
    if (t === "catalog") return kind === "home" && !list.some((s) => s.type === "catalog");
    if (t === "banners") return kind === "home";
    return true;
  });
}

/** Alt+ArrowUp / Alt+ArrowDown on a focused row move it; null for any other key. */
export function moveKeyDelta(e: { key: string; altKey: boolean }): -1 | 1 | null {
  if (!e.altKey) return null;
  if (e.key === "ArrowUp") return -1;
  if (e.key === "ArrowDown") return 1;
  return null;
}

/** The live-region text after a move (positions are 0-based in, 1-based out). */
export function positionAnnouncement(section: Section, index: number, total: number): string {
  return `${SECTION_LABELS[section.type]} moved to position ${index + 1} of ${total}`;
}

/** A row's name: the type, and the merchant's heading when there is one. */
export function sectionLabel(section: Section): string {
  const st = section.settings as { headingEn?: string; headingAr?: string };
  const heading = st.headingEn?.trim() || st.headingAr?.trim();
  return heading ? `${SECTION_LABELS[section.type]}: ${heading}` : SECTION_LABELS[section.type];
}

export function describeChange(c: SectionChange): string {
  if (c.kind === "title") return "Page title changed";
  const label = SECTION_LABELS[c.type];
  switch (c.kind) {
    case "moved": return `${label} moved from position ${c.from} to ${c.to}`;
    case "added": return `${label} added`;
    case "removed": return `${label} removed`;
    case "hidden": return `${label} hidden`;
    case "shown": return `${label} shown`;
    case "edited": return `${label} edited`;
  }
}
