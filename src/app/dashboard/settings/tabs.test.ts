import { describe, it, expect } from "vitest";
import { getCapabilities } from "@/server/verticals";
import { visibleSettingsTabs } from "./tabs";

const hrefs = (...args: Parameters<typeof visibleSettingsTabs>) => visibleSettingsTabs(...args).map((t) => t.href);

describe("settings tabs — Shipping (S1)", () => {
  it("shows Shipping to owners and managers of a vertical that ships", () => {
    for (const v of ["online_store", "retail", "pharmacy"] as const) {
      expect(hrefs(["owner"], getCapabilities(v)), v).toContain("/dashboard/settings/shipping");
      expect(hrefs(["manager"], getCapabilities(v)), v).toContain("/dashboard/settings/shipping");
    }
  });

  it("hides it from staff, and from verticals that do not ship", () => {
    expect(hrefs(["staff"], getCapabilities("online_store"))).not.toContain("/dashboard/settings/shipping");
    expect(hrefs(["owner"], getCapabilities("restaurant"))).not.toContain("/dashboard/settings/shipping");
    expect(hrefs(["owner"], getCapabilities("timber"))).not.toContain("/dashboard/settings/shipping");
  });

  it("hides capability-gated tabs when the caller has no capabilities in hand, and keeps the rest unchanged", () => {
    expect(hrefs(["owner"])).not.toContain("/dashboard/settings/shipping");
    expect(hrefs(["owner"])).toEqual(hrefs(["owner"], getCapabilities("restaurant")));
  });
});

describe("settings tabs — Couriers (S6)", () => {
  it("shows Couriers to the owner of a vertical that ships, and to nobody else", () => {
    expect(hrefs(["owner"], getCapabilities("online_store"))).toContain("/dashboard/settings/couriers");
    expect(hrefs(["manager"], getCapabilities("online_store"))).not.toContain("/dashboard/settings/couriers");
    expect(hrefs(["staff"], getCapabilities("online_store"))).not.toContain("/dashboard/settings/couriers");
    expect(hrefs(["owner"], getCapabilities("restaurant"))).not.toContain("/dashboard/settings/couriers");
  });
});
