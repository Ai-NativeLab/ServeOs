import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presetTokens, presetsFor } from "@/server/themes/presets";
import { originalLook, themeLook } from "@/server/themes/look";

vi.mock("./actions", () => ({
  saveThemeDraftAction: vi.fn(), publishThemeAction: vi.fn(), discardThemeDraftAction: vi.fn(),
  revertThemeAction: vi.fn(), restoreOriginalLookAction: vi.fn(), renewThemePreviewLinkAction: vi.fn(),
  issueThemePreviewLinkAction: vi.fn(async () => ({ url: "", origin: "" })),
}));
import { ThemeCustomizer } from "./ThemeCustomizer";

const presets = presetsFor("restaurant").map((p) => ({ id: p.id, name: p.name, description: p.description, tokens: presetTokens(p.id, "restaurant") }));

function render(props: Partial<React.ComponentProps<typeof ThemeCustomizer>> = {}) {
  return renderToStaticMarkup(React.createElement(ThemeCustomizer, {
    presets, vertical: "restaurant", canCustomize: true, draftSaved: false, published: null, revert: null,
    initial: { preset: "dark_luxe", tokens: presetTokens("dark_luxe", "restaurant") },
    live: themeLook(presetTokens("dark_luxe", "restaurant")),
    original: originalLook(null, "#F0522B"),
    ...props,
  }));
}

const disabledInput = (html: string, id: string) => new RegExp(`<input[^>]*id="${id}"[^>]*disabled`).test(html) || new RegExp(`<input[^>]*disabled[^>]*id="${id}"`).test(html);

describe("ThemeCustomizer plan gating", () => {
  it("with custom_theme every token is editable and no plan note shows", () => {
    const html = render();
    expect(disabledInput(html, "theme-background")).toBe(false);
    expect(html).not.toContain('data-testid="plan-note"');
  });

  it("without custom_theme only presets and the brand colour are editable, and it says why", () => {
    const html = render({ canCustomize: false });
    for (const id of ["theme-background", "theme-surface", "theme-text", "theme-mutedText", "theme-accent", "theme-border"]) {
      expect(disabledInput(html, id), id).toBe(true);
    }
    expect(disabledInput(html, "theme-primary")).toBe(false);
    expect(html).toMatch(/<select[^>]*disabled[^>]*id="theme-font"|<select[^>]*id="theme-font"[^>]*disabled/);
    expect(html).toContain('data-testid="plan-note"');
    expect(html).toContain("Presets and your brand colour are included in every plan");
  });

  it("a store that lost the feature is told its custom theme stays live but cannot be edited", () => {
    const html = render({
      canCustomize: false,
      initial: { preset: "dark_luxe", tokens: { ...presetTokens("dark_luxe", "restaurant"), radius: "xl" } },
    });
    expect(html).toContain("stays live");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Publish<\/button>/);
  });
});

describe("ThemeCustomizer compared with what shoppers see today", () => {
  const classic = { preset: "classic" as const, tokens: presetTokens("classic", "restaurant") };

  it("calls the draft 'your current look' only when it renders identically", () => {
    const html = render();
    expect(html).toContain("Editing your current look.");
    expect(html).not.toContain('data-testid="look-changes"');
  });

  it("a never-themed store's Classic starting point lists every change, button labels included, and is not 'your current look'", () => {
    const html = render({ initial: classic, live: originalLook(null, "#F0522B") });
    expect(html).not.toContain("Editing your current look");
    expect(html).toContain("Publishing it would change");
    expect(html).toContain('data-testid="look-changes"');
    expect(html).toContain("Button labels: #ffffff → #1a0f0a");
    expect(html).toContain("Secondary text: #948676 → #7c7063");
  });

  it("a saved draft that is what shoppers already see (just published) is the current look; one that differs says it is unpublished", () => {
    expect(render({ draftSaved: true })).toContain("Editing your current look.");
    const html = render({ draftSaved: true, initial: classic, live: originalLook(null, "#F0522B") });
    expect(html).toContain("Draft saved, not published");
    expect(html).not.toContain("Editing your current look");
  });

  it("offers the original look back once a theme is live", () => {
    expect(render({ published: { name: "Dark Luxe", at: null } })).toContain("Return to original look");
    expect(render({ published: null })).not.toContain("Return to original look");
  });
});
