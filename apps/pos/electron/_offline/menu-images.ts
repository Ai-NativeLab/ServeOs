/**
 * Image URLs in the catalog snapshot, made absolute against the server the
 * till synced from. The renderer loads from file:// (or the Vite dev server),
 * so a root-relative path such as the demo seed's `/marketing/demo/…` would
 * resolve against the till itself and show a broken tile. Anything that does
 * not resolve to http(s) is dropped rather than handed to an <img>.
 */
function absolute(url: unknown, base: string): string | null {
  if (typeof url !== "string" || url.trim() === "") return null;
  try {
    const resolved = new URL(url.trim(), base.endsWith("/") ? base : `${base}/`);
    return resolved.protocol === "https:" || resolved.protocol === "http:" ? resolved.toString() : null;
  } catch {
    return null;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function fixImages<T extends Obj>(row: T, base: string): T {
  const out: Obj = { ...row };
  if ("imageUrl" in row) out.imageUrl = absolute(row.imageUrl, base);
  if (Array.isArray(row.images)) out.images = row.images.map((u) => absolute(u, base)).filter((u): u is string => u !== null);
  return out as T;
}

export function absolutizeMenuImages(menu: unknown, base: string): unknown {
  if (!isObj(menu) || !Array.isArray(menu.categories)) return menu;
  return {
    ...menu,
    categories: menu.categories.map((c) => {
      if (!isObj(c)) return c;
      const cat = fixImages(c, base);
      return Array.isArray(c.products)
        ? { ...cat, products: c.products.map((p) => (isObj(p) ? fixImages(p, base) : p)) }
        : cat;
    }),
  };
}
