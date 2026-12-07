import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { FreeDeliveryProgress } from "./FreeDeliveryProgress";

describe("FreeDeliveryProgress (#225)", () => {
  it("says how much more unlocks free delivery", () => {
    const html = renderToString(React.createElement(FreeDeliveryProgress, { subtotal: 120, threshold: 300, currency: "EGP" }));
    expect(html).toContain("Add EGP");
    expect(html).toContain("180.00");
    expect(html).toContain('aria-valuenow="40"');
  });
  it("says when it is unlocked, and caps the bar", () => {
    const html = renderToString(React.createElement(FreeDeliveryProgress, { subtotal: 450, threshold: 300, currency: "EGP" }));
    expect(html).toContain("unlocked free delivery");
    expect(html).toContain('aria-valuenow="100"');
  });
});
