import { sanitizeHttpUrl } from "@/lib/safe-url";

export type ManifestInput = { name: string; primaryColor: string; slug: string; logoUrl?: string | null };

type ManifestIcon = { src: string; sizes: string; type?: string };

export type WebManifest = {
  name: string;
  short_name: string;
  start_url: string;
  display: "standalone";
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
};

const GENERIC_ICONS: ManifestIcon[] = [
  { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
  { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
];

const ICON_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml",
};

/**
 * The tenant's logo as a manifest icon. The upload's pixel size is not stored,
 * so it is declared `any`; the generic icons stay behind it so a browser that
 * insists on an exact 192/512 raster (or cannot load the logo) still has one.
 */
function logoIcon(logoUrl: string | null | undefined): ManifestIcon | null {
  const src = sanitizeHttpUrl(logoUrl);
  if (!src) return null;
  const ext = src.split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? "";
  const type = ICON_TYPES[ext];
  return type ? { src, sizes: "any", type } : { src, sizes: "any" };
}

export function buildManifest(input: ManifestInput): WebManifest {
  const logo = logoIcon(input.logoUrl);
  return {
    name: input.name,
    short_name: input.name.slice(0, 12),
    start_url: "/",
    display: "standalone",
    background_color: "#FFFFFF",
    theme_color: input.primaryColor,
    icons: logo ? [logo, ...GENERIC_ICONS] : [...GENERIC_ICONS],
  };
}
