import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { orderItemBundles } from "@/server/ordering/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { placeOrder } from "@/server/ordering/service";
import { OrderValidationError } from "@/server/ordering/errors";
import { eq } from "drizzle-orm";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createCategory, createProduct, updateProduct, upsertModifierGroup, getPublishedMenu, setBranchAvailability } from "./service";
import { setBundleComponents, removeBundle, listBundles } from "./bundles";
import { productBundleComponents, productVariants } from "./schema";
import { BundleValidationError } from "./errors";

// Conversion spec §3.

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  const cat = await createCategory(t.id, { nameEn: "Meals", nameAr: "وجبات" });
  const make = async (nameEn: string, basePrice: string) => {
    const p = await createProduct(t.id, { nameEn, nameAr: nameEn, basePrice, categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    return p;
  };
  const burger = await make("Burger", "100");
  const fries = await make("Fries", "30");
  const cola = await make("Cola", "20");
  const combo = await make("Combo", "130");
  return { t, branch, cat, burger, fries, cola, combo, make };
}

describe("setBundleComponents", () => {
  it("stores the components, audits, and the menu shows the bundle at its effective price", async () => {
    const { t, branch, burger, fries, cola, combo } = await setup("bun-set");
    await setBundleComponents(t.id, combo.id, [
      { productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }, { productId: cola.id, quantity: 2 },
    ], audit);
    const [b] = await listBundles(t.id);
    expect(b.bundleProductId).toBe(combo.id);
    expect(b.components.map((c) => c.quantity)).toEqual([1, 1, 2]);
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("bundle.components_set");

    const menu = await getPublishedMenu(t.id, branch.id);
    const shown = menu.categories.flatMap((c) => c.products).find((p) => p.id === combo.id)!;
    expect(shown.effectivePrice).toBe(130);
    expect(shown.bundle?.components.map((c) => [c.nameEn, c.quantity])).toEqual([["Burger", 1], ["Fries", 1], ["Cola", 2]]);
    // A plain product carries no bundle.
    expect(menu.categories.flatMap((c) => c.products).find((p) => p.id === burger.id)!.bundle).toBeNull();

    // Never more than the parts: 100 + 30 + 2 × 20 = 170 < 200.
    await updateProduct(t.id, combo.id, { basePrice: "200" });
    const again = (await getPublishedMenu(t.id, branch.id)).categories.flatMap((c) => c.products).find((p) => p.id === combo.id)!;
    expect(again.effectivePrice).toBe(170);
  });

  it("a component unavailable at the branch or out of stock makes the bundle unavailable", async () => {
    const { t, branch, burger, fries, combo } = await setup("bun-stock");
    await setBundleComponents(t.id, combo.id, [{ productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 2 }], audit);
    await updateProduct(t.id, fries.id, { trackStock: true, stockQuantity: 1 });
    const find = async () => (await getPublishedMenu(t.id, branch.id)).categories.flatMap((c) => c.products).find((p) => p.id === combo.id)!;
    expect((await find()).inStock).toBe(false); // needs 2 fries
    await updateProduct(t.id, fries.id, { stockQuantity: 2 });
    expect((await find()).inStock).toBe(true);
    await setBranchAvailability(t.id, branch.id, burger.id, false);
    expect((await find()).inStock).toBe(false);
  });

  it("refuses what cannot be sold as one line", async () => {
    const { t, burger, fries, cola, combo, make } = await setup("bun-bad");
    const set = (bundleId: string, comps: { productId: string; variantId?: string; quantity: number }[]) =>
      setBundleComponents(t.id, bundleId, comps, audit);
    await expect(set(combo.id, [{ productId: burger.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    await expect(set(combo.id, [{ productId: combo.id, quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    await expect(set(combo.id, [{ productId: burger.id, quantity: 0 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    await expect(set(combo.id, [{ productId: crypto.randomUUID(), quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    // No nesting either way.
    await set(combo.id, [{ productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }]);
    const mega = await make("Mega", "150");
    await expect(set(mega.id, [{ productId: combo.id, quantity: 1 }, { productId: cola.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    await expect(set(burger.id, [{ productId: cola.id, quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    // A component with a required choice cannot ride a bundle line.
    await upsertModifierGroup(t.id, cola.id, { nameEn: "Size", nameAr: "الحجم", required: true, minSelections: 1, maxSelections: 1 });
    await expect(set(mega.id, [{ productId: cola.id, quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    // A component with variants names one of them.
    const shirt = await make("Shirt", "50");
    const [v] = await withTenant(t.id, (tx) => tx.insert(productVariants).values({ tenantId: t.id, productId: shirt.id, nameEn: "M", nameAr: "M", price: "55" }).returning());
    await expect(set(mega.id, [{ productId: shirt.id, quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
    await set(mega.id, [{ productId: shirt.id, variantId: v.id, quantity: 1 }, { productId: fries.id, quantity: 1 }]);
    // The bundle itself does not track its own stock.
    const box = await make("Box", "60");
    await updateProduct(t.id, box.id, { trackStock: true, stockQuantity: 5 });
    await expect(set(box.id, [{ productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }])).rejects.toBeInstanceOf(BundleValidationError);
  });

  it("a component that later needs a choice the bundle cannot carry makes the bundle unavailable — menu and checkout", async () => {
    const { t, branch, burger, fries, cola, combo } = await setup("bun-choice");
    await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
    await setBundleComponents(t.id, combo.id, [{ productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }, { productId: cola.id, quantity: 1 }], audit);
    const find = async () => (await getPublishedMenu(t.id, branch.id)).categories.flatMap((c) => c.products).find((p) => p.id === combo.id)!;
    const buy = () => placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId: combo.id, quantity: 1, selectedOptionIds: [] }],
    });
    expect((await find()).inStock).toBe(true);
    // Fries gain sizes (variants): a bundle line cannot say which.
    await withTenant(t.id, (tx) => tx.insert(productVariants).values({ tenantId: t.id, productId: fries.id, nameEn: "Large", nameAr: "كبير", price: "40" }));
    expect((await find()).inStock).toBe(false);
    await expect(buy()).rejects.toBeInstanceOf(OrderValidationError);
    await withTenant(t.id, (tx) => tx.delete(productVariants).where(eq(productVariants.productId, fries.id)));
    expect((await find()).inStock).toBe(true);
    // Cola gains a required choice.
    await upsertModifierGroup(t.id, cola.id, { nameEn: "Ice", nameAr: "ثلج", required: true, minSelections: 1, maxSelections: 1 });
    expect((await find()).inStock).toBe(false);
    await expect(buy()).rejects.toBeInstanceOf(OrderValidationError);
  });

  it("removeBundle turns it back into a plain product, audited", async () => {
    const { t, burger, fries, combo } = await setup("bun-rm");
    await setBundleComponents(t.id, combo.id, [{ productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }], audit);
    await removeBundle(t.id, combo.id, audit);
    expect(await listBundles(t.id)).toEqual([]);
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("bundle.removed");
  });
});

describe("bundle tables RLS", () => {
  it("isolates bundle rows per tenant and fails closed outside withTenant", async () => {
    const a = await setup("bun-rls-a");
    const b = await setup("bun-rls-b");
    await setBundleComponents(a.t.id, a.combo.id, [{ productId: a.burger.id, quantity: 1 }, { productId: a.fries.id, quantity: 1 }], audit);
    expect((await withTenant(a.t.id, (tx) => tx.select().from(productBundleComponents))).length).toBe(2);
    expect((await withTenant(b.t.id, (tx) => tx.select().from(productBundleComponents))).length).toBe(0);
    expect((await db.select().from(productBundleComponents)).length).toBe(0);
    expect((await db.select().from(orderItemBundles)).length).toBe(0);
    // Another tenant's bundle is not even visible to set.
    await expect(setBundleComponents(b.t.id, a.combo.id, [{ productId: b.burger.id, quantity: 1 }, { productId: b.fries.id, quantity: 1 }], audit))
      .rejects.toBeInstanceOf(BundleValidationError);
  });
});
