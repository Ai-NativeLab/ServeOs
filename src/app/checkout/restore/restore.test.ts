import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { RestoreCart } from "./RestoreCart";

describe("the cart-restore page (G5, #228)", () => {
  it("speaks the shopper's language while it refills the cart", () => {
    const el = (locale: "en" | "ar") => renderToStaticMarkup(React.createElement(LocaleProvider, { locale },
      React.createElement(RestoreCart, { token: "t", branchId: "b", lines: [], customer: { name: "", phone: "", address: "" } })));
    expect(el("en")).toContain("Restoring your cart");
    expect(el("ar")).toContain("جارٍ استعادة سلتك");
  });
});
