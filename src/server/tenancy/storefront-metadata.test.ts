import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "./schema";
import { buildStorefrontMetadata, getStorefrontMetadata } from "./storefront-metadata";

describe("buildStorefrontMetadata", () => {
  const roma = { name: "Pizza Roma", tagline: "Wood-fired since 1998", logoUrl: "https://cdn.example/roma.png" };

  it("titles the page with the store's name and describes it with its tagline", () => {
    const m = buildStorefrontMetadata(roma);
    expect(m.title).toBe("Pizza Roma");
    expect(m.description).toBe("Wood-fired since 1998");
  });

  it("previews a shared link with the store's name and logo", () => {
    const m = buildStorefrontMetadata(roma);
    expect(m.openGraph).toMatchObject({
      title: "Pizza Roma", description: "Wood-fired since 1998", siteName: "Pizza Roma",
      images: [{ url: "https://cdn.example/roma.png" }],
    });
    expect(m.twitter).toMatchObject({ card: "summary", title: "Pizza Roma", images: ["https://cdn.example/roma.png"] });
  });

  it("uses the logo as the favicon", () => {
    expect(buildStorefrontMetadata(roma).icons).toEqual({
      icon: [{ url: "https://cdn.example/roma.png" }],
      apple: [{ url: "https://cdn.example/roma.png" }],
    });
  });

  it("omits images and icons when the store has no logo, leaving the default icons in place", () => {
    const m = buildStorefrontMetadata({ ...roma, logoUrl: null });
    expect(m.icons).toBeUndefined();
    expect(m.openGraph).not.toHaveProperty("images");
    expect(m.twitter).not.toHaveProperty("images");
  });

  it("ignores a logo that is not an http(s) URL", () => {
    const m = buildStorefrontMetadata({ ...roma, logoUrl: "javascript:alert(1)" });
    expect(m.icons).toBeUndefined();
    expect(m.openGraph).not.toHaveProperty("images");
  });

  it("omits the description when there is no tagline", () => {
    const m = buildStorefrontMetadata({ ...roma, tagline: null });
    expect(m.description).toBeUndefined();
  });
});

describe("getStorefrontMetadata", () => {
  it("returns the tenant's metadata on the storefront surface", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Pizza Roma", country: "EG", status: "active", tagline: "Wood-fired" });
    const m = await getStorefrontMetadata("storefront", "roma");
    expect(m?.title).toBe("Pizza Roma");
  });

  it("returns null off the storefront surface so other surfaces keep their metadata", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Pizza Roma", country: "EG", status: "active" });
    expect(await getStorefrontMetadata("dashboard", "roma")).toBeNull();
    expect(await getStorefrontMetadata("marketing", null)).toBeNull();
  });

  it("returns null for an unknown store", async () => {
    expect(await getStorefrontMetadata("storefront", "nope")).toBeNull();
  });
});
