import { describe, it, expect } from "vitest";
import { groupAreas, OTHER_AREAS, type CheckoutArea } from "./area-choice";

const area = (id: string, gov: CheckoutArea["governorate"], fee = "10"): CheckoutArea => ({
  id, nameEn: id, nameAr: id, deliveryFee: fee, minOrderAmount: "0", etaMinutes: null, governorate: gov,
});
const cairo = { id: "g-c", nameEn: "Cairo", nameAr: "القاهرة", sortOrder: 0 };
const giza = { id: "g-g", nameEn: "Giza", nameAr: "الجيزة", sortOrder: 1 };

describe("groupAreas", () => {
  it("is flat when no area has a governorate — the checkout looks as it always did", () => {
    const g = groupAreas([area("a", null), area("b", null)]);
    expect(g.structured).toBe(false);
    expect(g.areasIn(OTHER_AREAS).map((a) => a.id)).toEqual(["a", "b"]);
  });

  it("lists governorates in their order, then the areas with none under Other", () => {
    const g = groupAreas([area("dokki", giza), area("maadi", cairo, "30"), area("zone", null), area("nasr", cairo)]);
    expect(g.structured).toBe(true);
    expect(g.governorates.map((x) => x.id)).toEqual(["g-c", "g-g", OTHER_AREAS]);
    expect(g.areasIn("g-c").map((a) => a.id)).toEqual(["maadi", "nasr"]);
    expect(g.areasIn(OTHER_AREAS).map((a) => a.id)).toEqual(["zone"]);
    expect(g.governorateOf("maadi")).toBe("g-c");
  });

  it("has no Other group when every area has a governorate", () => {
    expect(groupAreas([area("maadi", cairo)]).governorates.map((x) => x.id)).toEqual(["g-c"]);
  });
});
