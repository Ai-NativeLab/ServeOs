import { describe, it, expect } from "vitest";
import { buildManifest } from "./manifest";

describe("buildManifest", () => {
  it("uses the tenant's name and brand color", () => {
    const m = buildManifest({ name: "Pizza Roma", primaryColor: "#E11D48", slug: "roma" });
    expect(m.name).toBe("Pizza Roma");
    expect(m.theme_color).toBe("#E11D48");
    expect(m.start_url).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.icons.length).toBeGreaterThan(0);
  });

  it("keeps the generic icons when the tenant has no logo", () => {
    const m = buildManifest({ name: "Pizza Roma", primaryColor: "#E11D48", slug: "roma", logoUrl: null });
    expect(m.icons.map((i) => i.src)).toEqual(["/icons/icon-192.png", "/icons/icon-512.png"]);
  });

  it("puts the tenant's logo first and keeps the generic icons as a fallback", () => {
    const m = buildManifest({ name: "Pizza Roma", primaryColor: "#E11D48", slug: "roma", logoUrl: "https://cdn.example/roma.png" });
    expect(m.icons[0]).toEqual({ src: "https://cdn.example/roma.png", sizes: "any", type: "image/png" });
    expect(m.icons.slice(1).map((i) => i.src)).toEqual(["/icons/icon-192.png", "/icons/icon-512.png"]);
  });

  it("derives the icon type from the logo's extension and omits it when unknown", () => {
    const icon = (logoUrl: string) => buildManifest({ name: "R", primaryColor: "#E11D48", slug: "r", logoUrl }).icons[0];
    expect(icon("https://cdn.example/a/logo.WEBP?v=2").type).toBe("image/webp");
    expect(icon("https://cdn.example/logo.jpg").type).toBe("image/jpeg");
    expect(icon("https://cdn.example/logo.svg").type).toBe("image/svg+xml");
    expect(icon("https://cdn.example/logo")).toEqual({ src: "https://cdn.example/logo", sizes: "any" });
  });

  it("ignores a logo that is not an http(s) URL", () => {
    const m = buildManifest({ name: "R", primaryColor: "#E11D48", slug: "r", logoUrl: "data:image/png;base64,AAAA" });
    expect(m.icons).toHaveLength(2);
  });
});
