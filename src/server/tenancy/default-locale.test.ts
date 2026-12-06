import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "./schema";
import { getTenantDefaultLocale, clearDefaultLocaleCache } from "./default-locale";

beforeEach(() => clearDefaultLocaleCache());

describe("getTenantDefaultLocale", () => {
  it("returns the store's saved default locale", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Roma", country: "EG", defaultLocale: "en" });
    expect(await getTenantDefaultLocale("roma")).toBe("en");
  });

  it("is Arabic for a store that never changed it", async () => {
    await db.insert(tenants).values({ slug: "cairo", name: "Cairo", country: "EG" });
    expect(await getTenantDefaultLocale("cairo")).toBe("ar");
  });

  it("returns null for an unknown store", async () => {
    expect(await getTenantDefaultLocale("ghost")).toBeNull();
  });

  it("serves repeat requests from memory for a short while, then re-reads", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Roma", country: "EG", defaultLocale: "en" });
    const t0 = 1_000_000;
    expect(await getTenantDefaultLocale("roma", t0)).toBe("en");
    await db.update(tenants).set({ defaultLocale: "ar" }).where(eq(tenants.slug, "roma"));
    expect(await getTenantDefaultLocale("roma", t0 + 5_000)).toBe("en");
    expect(await getTenantDefaultLocale("roma", t0 + 61_000)).toBe("ar");
  });
});
