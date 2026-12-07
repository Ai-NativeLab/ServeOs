import { describe, it, expect } from "vitest";
import { couponCodeHash } from "./coupon-hash";

describe("couponCodeHash", () => {
  it("matches the server's hash for the same tenant and code", () => {
    // The same vector src/server/promotions/service.test.ts pins.
    expect(couponCodeHash("tenant-1", " twouses ")).toBe("723d90a8fa1e1456fffbd4a98c5c78aa6e02c432479df0143a1202122dc4d1df");
  });
});
