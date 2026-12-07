/**
 * Governorate, then area (G4, #226): how the checkout groups the branch's
 * delivery areas. Pure, so the grouping is tested without a DOM.
 */
export type CheckoutGovernorate = { id: string; nameEn: string; nameAr: string; sortOrder: number };
export type CheckoutArea = {
  id: string; nameEn: string; nameAr: string; deliveryFee: string; minOrderAmount: string; etaMinutes: number | null;
  governorate: CheckoutGovernorate | null;
};

/** The pseudo-governorate holding areas that have none. */
export const OTHER_AREAS = "__other__";

export function groupAreas(areas: CheckoutArea[]) {
  const govs = new Map<string, CheckoutGovernorate>();
  for (const a of areas) if (a.governorate) govs.set(a.governorate.id, a.governorate);
  const structured = govs.size > 0;
  const ordered = [...govs.values()].sort((x, y) => x.sortOrder - y.sortOrder || x.nameEn.localeCompare(y.nameEn));
  const hasOther = areas.some((a) => !a.governorate);
  const groupOf = (a: CheckoutArea) => a.governorate?.id ?? OTHER_AREAS;
  return {
    /** False: render the single area list exactly as before. */
    structured,
    governorates: [...ordered.map((g) => ({ id: g.id, nameEn: g.nameEn, nameAr: g.nameAr })), ...(structured && hasOther ? [{ id: OTHER_AREAS, nameEn: "", nameAr: "" }] : [])],
    areasIn: (governorateId: string) => areas.filter((a) => groupOf(a) === governorateId),
    governorateOf: (areaId: string) => {
      const a = areas.find((x) => x.id === areaId);
      return a ? groupOf(a) : null;
    },
  };
}
