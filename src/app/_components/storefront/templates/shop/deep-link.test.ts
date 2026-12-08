import { describe, it, expect } from "vitest";
import { deepLinkedProduct } from "./deep-link";
import { GOLDEN_MENU } from "../golden-fixtures";

describe("deepLinkedProduct (?product= from a section card)", () => {
  it("finds the linked product and drops the parameter from the address", () => {
    const r = deepLinkedProduct("?product=p3&branch=b1", GOLDEN_MENU.categories);
    expect(r?.product?.id).toBe("p3");
    expect(r?.search).toBe("?branch=b1");
  });
  it("an unknown product still clears the parameter; no parameter is a no-op", () => {
    expect(deepLinkedProduct("?product=gone", GOLDEN_MENU.categories)).toEqual({ product: null, search: "" });
    expect(deepLinkedProduct("?branch=b1", GOLDEN_MENU.categories)).toBeNull();
  });
});
