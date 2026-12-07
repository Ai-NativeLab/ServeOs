import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { THEME_VARIABLES } from "./compile";
import { presetTokens } from "./presets";
import { LOOK_AREAS, lookChanges, originalLook, themeLook } from "./look";
import { VERTICAL_ACCENTS } from "@/server/verticals";

describe("originalLook — what a store without a theme renders today", () => {
  it("is globals.css :root with the vertical accent scoped onto --primary, value by value", () => {
    expect(originalLook(null, "#F0522B")).toEqual({
      "--background": "#fbf7f2",
      "--foreground": "#3a332c",
      "--card": "#fffdfb",
      "--card-foreground": "#3a332c",
      "--popover": "#fffdfb",
      "--popover-foreground": "#3a332c",
      "--primary": "#f0522b",
      "--primary-foreground": "#ffffff",
      "--primary-ink": "#f0522b",
      "--ring": "#f0522b",
      "--secondary": "#f4ede4",
      "--secondary-foreground": "#1a0f0a",
      "--muted": "#f4ede4",
      "--muted-foreground": "#948676",
      "--accent": "#fbe3da",
      "--accent-foreground": "#1a0f0a",
      "--border": "rgba(26, 15, 10, 0.09)",
      "--input": "rgba(26, 15, 10, 0.14)",
      "--ink": "#1a0f0a",
      "--radius": "0.75rem",
      "--spacing": "0.25rem",
      "--sf-button-radius": "9999px",
      "--sf-badge-soft-fg": "#a2331c",
      "--sf-font-sans": "var(--font-space-grotesk), var(--font-plex-arabic), ui-sans-serif, system-ui, sans-serif",
      "--sf-font-display": "var(--font-bricolage), var(--font-space-grotesk), ui-sans-serif, sans-serif",
      "--sf-font-display-rtl": "var(--font-bricolage), var(--font-plex-arabic), ui-sans-serif, sans-serif",
      "--sf-font-arabic": "var(--font-plex-arabic)",
    });
  });

  it("a retail store keeps the root's coral focus ring under its teal accent, as it does today", () => {
    const look = originalLook("#0F172A", "#2DD4C4");
    expect(look["--primary"]).toBe("#2dd4c4");
    expect(look["--primary-ink"]).toBe("#2dd4c4");
    expect(look["--ring"]).toBe("#f0522b");
  });

  it("a merchant colour overrides fill, label, text shade and ring exactly as the shell does", () => {
    const look = originalLook("#FDE047", "#F0522B");
    expect([look["--primary"], look["--primary-foreground"], look["--primary-ink"], look["--ring"]])
      .toEqual(["#fde047", "#1a0f0a", "#817224", "#817224"]);
  });

  it("its fixed values are the ones globals.css :root actually declares", () => {
    const css = readFileSync("src/app/globals.css", "utf8");
    const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const declared = (name: string) => new RegExp(`\\s${name}:\\s*([^;]+);`).exec(root)?.[1]?.trim().toLowerCase();
    const look = originalLook(null, "#F0522B");
    for (const name of [
      "--background", "--foreground", "--card", "--card-foreground", "--popover", "--popover-foreground",
      "--primary-foreground", "--ring", "--secondary", "--secondary-foreground", "--muted", "--muted-foreground",
      "--accent", "--accent-foreground", "--border", "--input", "--ink", "--radius",
    ] as const) {
      expect(look[name], name).toBe(declared(name));
    }
  });
});

describe("lookChanges — every rendered difference from today, labels included", () => {
  it("every theme variable belongs to exactly one area", () => {
    const listed = LOOK_AREAS.flatMap((a) => a.variables);
    expect([...listed].sort()).toEqual([...THEME_VARIABLES].sort());
  });

  it("is empty for an identical look", () => {
    const t = presetTokens("dark_luxe", "restaurant");
    expect(lookChanges(themeLook(t), themeLook({ ...t }))).toEqual([]);
  });

  it("Classic in the vertical accent flips button labels from white to dark ink — and says so, with both ratios", () => {
    for (const [vertical, accent] of Object.entries(VERTICAL_ACCENTS) as [keyof typeof VERTICAL_ACCENTS, string][]) {
      const changes = lookChanges(originalLook(null, accent), themeLook(presetTokens("classic", vertical)));
      const label = changes.find((c) => c.area === "buttonLabels");
      expect(label, vertical).toMatchObject({ from: "#ffffff", to: "#1a0f0a" });
      expect(label?.contrast?.from, vertical).toBeLessThan(4.5);
      expect(label?.contrast?.to, vertical).toBeGreaterThanOrEqual(4.5);
      // The button colour itself does not change, so it is not listed.
      expect(changes.some((c) => c.area === "buttons"), vertical).toBe(false);
    }
  });

  it("also lists headings, secondary text and borders shifting, and nothing that stays the same", () => {
    const changes = lookChanges(originalLook(null, "#F0522B"), themeLook(presetTokens("classic", "restaurant")));
    const areas = changes.map((c) => c.area);
    expect(areas).toEqual(expect.arrayContaining(["headings", "mutedText", "borders"]));
    expect(areas).not.toContain("page");
    expect(areas).not.toContain("text");
    expect(areas).not.toContain("fonts");
    expect(changes.find((c) => c.area === "mutedText")).toEqual({ area: "mutedText", from: "#948676", to: "#7c7063" });
  });
});
