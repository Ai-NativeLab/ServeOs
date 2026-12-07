import { describe, it, expect } from "vitest";
import { contrastRatio } from "@/lib/brand-color";
import { compileTheme, THEME_VARIABLES, isSafeThemeValue, themeStyleObject } from "./compile";
import { parseThemeTokens, type ThemeTokens } from "./tokens";

const light: ThemeTokens = {
  background: "#fbf7f2",
  surface: "#fffdfb",
  text: "#3a332c",
  mutedText: "#6f6358",
  primary: "#c2410c",
  accent: "#fdf0ea",
  border: "#ebe6e1",
  fontPairing: "grotesk",
  radius: "md",
  density: "comfortable",
  buttonStyle: "pill",
};

const dark: ThemeTokens = {
  ...light,
  background: "#121212",
  surface: "#1e1e1e",
  text: "#f2ede4",
  mutedText: "#a39e93",
  primary: "#d4af37",
  accent: "#2a2418",
  border: "#2e2e2e",
};

const AA = 4.5;

describe("compileTheme", () => {
  it("emits every theme variable and nothing else", () => {
    const { vars } = compileTheme(light);
    expect(Object.keys(vars).sort()).toEqual([...THEME_VARIABLES].sort());
  });

  it("passes a palette that already meets AA through untouched, with no corrections", () => {
    const { vars, corrections } = compileTheme(light);
    expect(corrections).toEqual([]);
    expect(vars["--background"]).toBe("#fbf7f2");
    expect(vars["--card"]).toBe("#fffdfb");
    expect(vars["--foreground"]).toBe("#3a332c");
    expect(vars["--muted-foreground"]).toBe("#6f6358");
    expect(vars["--primary"]).toBe("#c2410c");
    expect(vars["--primary-foreground"]).toBe("#ffffff");
    expect(vars["--primary-ink"]).toBe("#c2410c");
    expect(vars["--ring"]).toBe("#c2410c");
  });

  it("marks a dark background as a dark colour scheme", () => {
    expect(compileTheme(light).colorScheme).toBe("light");
    expect(compileTheme(dark).colorScheme).toBe("dark");
  });

  describe.each([
    ["light", light],
    ["dark", dark],
  ])("contrast on a %s palette", (_name, base) => {
    it("corrects body and muted text that would not read, on BOTH the page and the cards", () => {
      const washed: ThemeTokens = { ...base, text: base.background, mutedText: base.surface };
      const { vars, corrections } = compileTheme(washed);
      for (const fg of ["--foreground", "--muted-foreground"] as const) {
        expect(contrastRatio(vars[fg], vars["--background"])).toBeGreaterThanOrEqual(AA);
        expect(contrastRatio(vars[fg], vars["--card"])).toBeGreaterThanOrEqual(AA);
      }
      expect(corrections.map((c) => c.token).sort()).toEqual(["mutedText", "text"]);
      for (const c of corrections) expect(c.ratio).toBeGreaterThanOrEqual(AA);
    });

    it("keeps the brand colour readable as text and as a button label", () => {
      // A colour as close to the page as possible.
      const { vars } = compileTheme({ ...base, primary: base.background });
      expect(contrastRatio(vars["--primary-ink"], vars["--background"])).toBeGreaterThanOrEqual(AA);
      expect(contrastRatio(vars["--primary-ink"], vars["--card"])).toBeGreaterThanOrEqual(AA);
      expect(contrastRatio(vars["--primary-foreground"], vars["--primary"])).toBeGreaterThanOrEqual(AA);
      expect(vars["--ring"]).toBe(vars["--primary-ink"]);
    });

    it("keeps soft-badge and accent labels readable on the accent fill", () => {
      const { vars } = compileTheme({ ...base, accent: base.primary });
      expect(contrastRatio(vars["--sf-badge-soft-fg"], vars["--accent"])).toBeGreaterThanOrEqual(AA);
      expect(contrastRatio(vars["--accent-foreground"], vars["--accent"])).toBeGreaterThanOrEqual(AA);
    });

    it("draws headings at least as strongly as body text", () => {
      const { vars } = compileTheme(base);
      expect(contrastRatio(vars["--ink"], vars["--background"])).toBeGreaterThanOrEqual(
        contrastRatio(vars["--foreground"], vars["--background"]),
      );
    });
  });

  it("shades a mid-tone brand fill whose label cannot reach AA, and says so", () => {
    // Coral: white on it is ~3.3:1 but the dark ink reads (~5:1). A mid grey
    // like #787878 reaches AA with neither (4.42 white, 4.26 ink).
    const { vars, corrections } = compileTheme({ ...light, primary: "#787878" });
    expect(contrastRatio(vars["--primary-foreground"], vars["--primary"])).toBeGreaterThanOrEqual(AA);
    const c = corrections.find((x) => x.token === "primary");
    expect(c).toMatchObject({ from: "#787878", to: vars["--primary"] });
    expect(vars["--primary"]).not.toBe("#787878");
  });

  it("corrects by the smallest step: a nearly-readable colour stays close", () => {
    const { vars } = compileTheme({ ...light, mutedText: "#8a7f74" });
    const changed = vars["--muted-foreground"];
    expect(changed).not.toBe("#8a7f74");
    // Within ~25% of the channel range of the asked-for colour.
    const dist = [1, 3, 5].map((i) => Math.abs(parseInt(changed.slice(i, i + 2), 16) - parseInt("8a7f74".slice(i - 1, i + 1), 16)));
    expect(Math.max(...dist)).toBeLessThan(64);
  });

  it("maps radius, density, button style and fonts to fixed values", () => {
    const v = compileTheme({ ...light, radius: "xl", density: "compact", buttonStyle: "square", fontPairing: "editorial" }).vars;
    expect(v["--radius"]).toBe("1.25rem");
    expect(v["--spacing"]).toBe("0.225rem");
    expect(v["--sf-button-radius"]).toBe("0.25rem");
    expect(v["--sf-font-display"]).toContain("var(--font-playfair)");
    expect(v["--sf-font-arabic"]).toBe("var(--font-naskh)");
  });

  it("reproduces today's font stacks for the grotesk pairing", () => {
    const v = compileTheme(light).vars;
    expect(v["--sf-font-sans"]).toBe("var(--font-space-grotesk), var(--font-plex-arabic), ui-sans-serif, system-ui, sans-serif");
    expect(v["--sf-font-display"]).toBe("var(--font-bricolage), var(--font-space-grotesk), ui-sans-serif, sans-serif");
    expect(v["--sf-font-display-rtl"]).toBe("var(--font-bricolage), var(--font-plex-arabic), ui-sans-serif, sans-serif");
    expect(v["--sf-font-arabic"]).toBe("var(--font-plex-arabic)");
    expect(v["--radius"]).toBe("0.75rem");
    expect(v["--spacing"]).toBe("0.25rem");
  });
});

describe("no CSS injection", () => {
  const hostile = [
    "#fff;}body{background:url(https://evil)}",
    "red; --x: url(javascript:alert(1))",
    "expression(alert(1))",
    "</style><script>alert(1)</script>",
  ];

  it("hostile values never parse, so they can never be compiled", () => {
    for (const h of hostile) {
      for (const key of ["background", "primary", "fontPairing", "radius", "density", "buttonStyle"]) {
        expect(parseThemeTokens({ ...light, [key]: h }).ok).toBe(false);
      }
    }
  });

  it("every compiled value matches the allowed grammar, for every enum combination", () => {
    const combos: ThemeTokens[] = [];
    for (const fontPairing of ["grotesk", "editorial", "clean", "friendly"] as const)
      for (const radius of ["sm", "md", "lg", "xl"] as const)
        for (const density of ["compact", "comfortable", "spacious"] as const)
          for (const buttonStyle of ["pill", "rounded", "square"] as const)
            combos.push({ ...dark, fontPairing, radius, density, buttonStyle });
    for (const t of combos) {
      for (const [k, v] of Object.entries(compileTheme(t).vars)) {
        expect(isSafeThemeValue(v), `${k}: ${v}`).toBe(true);
      }
    }
  });

  it("the value grammar refuses anything that could close a declaration or load a resource", () => {
    for (const h of [...hostile, "url(x)", "#fff}", "1rem;", "var(--x);color:red", "@import"]) {
      expect(isSafeThemeValue(h)).toBe(false);
    }
  });

  it("themeStyleObject refuses to emit a compiled map it did not produce", () => {
    const compiled = compileTheme(light);
    const tampered = { ...compiled, vars: { ...compiled.vars, "--primary": "red;}" } };
    expect(() => themeStyleObject(tampered)).toThrow();
    expect(themeStyleObject(compiled)).toMatchObject({ "--primary": "#c2410c", colorScheme: "light" });
  });
});
