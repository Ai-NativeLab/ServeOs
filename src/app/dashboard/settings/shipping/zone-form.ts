import type { ShippingZoneInput } from "@/server/shipping";

/** One area per line or comma (Latin or Arabic), as a merchant naturally types a list. */
export function splitAreas(raw: string): string[] {
  return raw.split(/[\n,،]/).map((a) => a.trim()).filter(Boolean);
}

/**
 * The add/edit zone form, read into the service's input. Shape only — every
 * rule (names, at least one area, amounts, day range, overlap) is the
 * service's, so the dashboard and any future caller are held to the same ones.
 */
export function parseZoneForm(fd: FormData): ShippingZoneInput {
  const text = (k: string) => String(fd.get(k) ?? "").trim();
  const threshold = text("freeShippingThreshold");
  const days = (k: string) => (text(k) === "" ? Number.NaN : Number(text(k)));
  return {
    nameEn: text("nameEn"),
    nameAr: text("nameAr"),
    areas: splitAreas(String(fd.get("areas") ?? "")),
    fee: text("fee") || "0",
    freeShippingThreshold: threshold === "" ? null : threshold,
    etaMinDays: days("etaMinDays"),
    etaMaxDays: days("etaMaxDays"),
  };
}
