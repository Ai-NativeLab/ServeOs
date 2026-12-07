import { describe, it, expect } from "vitest";
import { can } from "./authorize";

describe("ordering permissions", () => {
  it("staff can manage orders but not fulfillment config", () => {
    expect(can(["staff"], "orders:manage")).toBe(true);
    expect(can(["staff"], "fulfillment:manage")).toBe(false);
  });
  it("manager and owner can manage both", () => {
    for (const role of ["owner", "manager"] as const) {
      expect(can([role], "orders:manage")).toBe(true);
      expect(can([role], "fulfillment:manage")).toBe(true);
    }
  });
  // G7 (#227): staff annotate and are assigned under orders:manage; changing
  // what was ordered, and taking customer data out of the system, are not theirs.
  it("only owner and manager can edit an order's content or export orders", () => {
    for (const role of ["owner", "manager"] as const) {
      expect(can([role], "orders:edit")).toBe(true);
      expect(can([role], "orders:export")).toBe(true);
    }
    for (const role of ["staff", "pharmacist", "super_admin"] as const) {
      expect(can([role], "orders:edit")).toBe(false);
      expect(can([role], "orders:export")).toBe(false);
    }
  });
});
