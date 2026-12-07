import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { presetTokens } from "./presets";
import { storefrontThemePreviewTokens } from "./schema";
import { issueThemePreviewToken, publishTheme, saveThemeDraft } from "./service";
import { resolveStorefrontTheme } from "./storefront";

let n = 0;
async function store() {
  const [t] = await db.insert(tenants).values({ slug: `sf-theme-${n++}`, name: "T", country: "EG", vertical: "restaurant" }).returning();
  await publishTheme(t.id, undefined, { preset: "warm_bistro", tokens: presetTokens("warm_bistro", "restaurant") });
  await saveThemeDraft(t.id, { preset: "classic", tokens: presetTokens("classic", "restaurant") });
  return t.id;
}

describe("resolveStorefrontTheme — what a storefront request renders", () => {
  it("a shopper (no token) gets the published theme", async () => {
    const tenantId = await store();
    expect(await resolveStorefrontTheme(tenantId, null)).toMatchObject({ status: "live", theme: { preset: "warm_bistro" } });
  });

  it("a live preview token gets the draft", async () => {
    const tenantId = await store();
    const { token } = await issueThemePreviewToken(tenantId);
    expect(await resolveStorefrontTheme(tenantId, token)).toMatchObject({ status: "preview", theme: { preset: "classic" } });
  });

  it("an expired or unknown token is reported as such, so the preview can say so instead of passing off the live theme", async () => {
    const tenantId = await store();
    const { token } = await issueThemePreviewToken(tenantId);
    await withTenant(tenantId, (tx) => tx.update(storefrontThemePreviewTokens).set({ expiresAt: new Date(Date.now() - 1000) }));
    expect(await resolveStorefrontTheme(tenantId, token)).toMatchObject({ status: "expired" });
    expect(await resolveStorefrontTheme(tenantId, "never-issued")).toMatchObject({ status: "expired" });
  });
});
