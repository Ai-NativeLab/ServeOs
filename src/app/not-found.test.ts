import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const state = vi.hoisted(() => ({ headers: new Map<string, string>() }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: (k: string) => state.headers.get(k) ?? null }) }));

import NotFound from "./not-found";

const render = async () => renderToStaticMarkup(await NotFound());

beforeEach(() => { state.headers = new Map(); });

describe("the not-found page", () => {
  it("is Arabic, with a way back to the store, on an Arabic storefront", async () => {
    state.headers = new Map([["x-surface", "storefront"], ["x-locale", "ar"]]);
    const html = await render();
    expect(html).toContain("الصفحة غير موجودة");
    expect(html).toContain("العودة إلى المتجر");
    expect(html).toMatch(/<a[^>]*href="\/"/);
    expect(html.replace(/<[^>]+>/g, " ")).not.toMatch(/[A-Za-z]{3,}/);
  });

  it("is English on an English storefront", async () => {
    state.headers = new Map([["x-surface", "storefront"], ["x-locale", "en"]]);
    const html = await render();
    expect(html).toContain("Page not found");
    expect(html).toContain("Back to store");
  });

  it("stays the plain platform 404 everywhere else", async () => {
    state.headers = new Map([["x-surface", "dashboard"]]);
    const html = await render();
    expect(html).toContain("404");
    expect(html).toContain("This page could not be found.");
    expect(html).not.toContain("Back to store");
  });
});
