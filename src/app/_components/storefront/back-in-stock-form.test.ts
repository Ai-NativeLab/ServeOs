import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "@/lib/i18n/client";
import { BackInStockForm } from "./BackInStockForm";

const render = (locale: "en" | "ar") =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { locale }, React.createElement(BackInStockForm, { productId: "p-1" })));

describe("BackInStockForm", () => {
  it("asks for an email in English", () => {
    const html = render("en");
    expect(html).toContain("Tell me when it&#x27;s back");
    expect(html).toContain('type="email"');
    expect(html).toContain("Notify me");
  });

  it("speaks Arabic and keeps the address field left-to-right", () => {
    const html = render("ar");
    expect(html).toContain("أخبرني عند توفره");
    expect(html).toContain("أبلغني");
    expect(html).toContain('dir="ltr"');
  });
});
