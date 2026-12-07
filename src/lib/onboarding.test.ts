import { describe, it, expect } from "vitest";
import { onboardingSteps } from "./onboarding";

describe("onboardingSteps", () => {
  it("marks steps done based on input flags", () => {
    const steps = onboardingSteps({ branchCount: 1, publishedProductCount: 0, hasOpeningHours: true, acceptingOrders: false });
    const byKey = Object.fromEntries(steps.map((s) => [s.key, s.done]));
    expect(byKey.branch).toBe(true);
    expect(byKey.menu).toBe(false);
    expect(byKey.hours).toBe(true);
    expect(byKey.live).toBe(false);
  });

  it("returns the four setup steps in order with hrefs", () => {
    const steps = onboardingSteps({ branchCount: 0, publishedProductCount: 0, hasOpeningHours: false, acceptingOrders: false });
    expect(steps.map((s) => s.key)).toEqual(["branch", "menu", "hours", "live"]);
    expect(steps.every((s) => s.href.startsWith("/dashboard/"))).toBe(true);
  });
});

describe("onboardingSteps without premises (online store, S1)", () => {
  const base = { branchCount: 1, publishedProductCount: 0, hasOpeningHours: false, acceptingOrders: true, premises: false, shippingZoneCount: 0 };

  it("drops the branch and opening-hours steps and adds shipping zones", () => {
    const steps = onboardingSteps(base);
    expect(steps.map((s) => s.key)).toEqual(["menu", "shipping", "live"]);
    expect(steps.find((s) => s.key === "menu")?.label).toBe("Publish products");
    expect(steps.find((s) => s.key === "shipping")?.href).toBe("/dashboard/settings/shipping");
  });

  it("marks shipping done once a zone exists, and never asks for opening hours", () => {
    const byKey = (input: typeof base) => Object.fromEntries(onboardingSteps(input).map((s) => [s.key, s.done]));
    expect(byKey(base).shipping).toBe(false);
    expect(byKey({ ...base, shippingZoneCount: 2, publishedProductCount: 3 })).toEqual({ menu: true, shipping: true, live: true });
  });

  it("keeps the four premises steps when premises is on", () => {
    const steps = onboardingSteps({ ...base, premises: true });
    expect(steps.map((s) => s.key)).toEqual(["branch", "menu", "hours", "live"]);
  });
});
