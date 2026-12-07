import { describe, it, expect } from "vitest";

describe("pages that must never be indexed", () => {
  it.each([
    ["checkout", () => import("@/app/checkout/layout")],
    ["order", () => import("@/app/order/layout")],
    ["account", () => import("@/app/account/layout")],
    ["admin", () => import("@/app/admin/layout")],
    ["dashboard", () => import("@/app/dashboard/layout")],
  ])("%s says noindex, nofollow", async (_name, load) => {
    const mod = await load();
    expect(mod.metadata).toEqual({ robots: { index: false, follow: false } });
  });
});
