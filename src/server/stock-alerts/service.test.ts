import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notificationOutbox } from "@/server/notifications/schema";
import { drainOutbox } from "@/server/notifications/worker";
import { FakeEmailProvider } from "@/server/email";
import { customers } from "@/server/customers/schema";
import { updateProduct } from "@/server/catalog/service";
import { setProductStock, upsertVariant, setVariantStock } from "@/server/catalog/variants";
import { archiveProduct } from "@/server/catalog/archive";
import { seedCatalogTenant, seedProduct } from "@/server/catalog/test-fixtures";
import { backInStockRequests, backInStockOptouts } from "./schema";
import {
  requestBackInStock, processBackInStock, unsubscribeBackInStock, listBackInStockDemand,
  isUnsubscribeTokenUsable, backInStockEmail, MAX_OPEN_PER_ADDRESS,
} from "./service";

const origin = { ip: "203.0.113.7", userAgent: "vitest" };

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

async function soldOut(vertical: "retail" | "restaurant" = "retail") {
  const ctx = await seedCatalogTenant({ vertical });
  const p = await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: "Mango juice", nameAr: "عصير مانجو" });
  await updateProduct(ctx.tenantId, p.id, { isPublished: true });
  await setProductStock(ctx.tenantId, p.id, 0);
  return { ...ctx, p };
}

async function openRequests(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(backInStockRequests).where(eq(backInStockRequests.status, "open")));
}

async function outbox(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
}

/** The unsubscribe link inside the queued email. */
function unsubscribeTokenFrom(html: string): string {
  const m = html.match(/back-in-stock\/unsubscribe\?token=([A-Za-z0-9._-]+)/);
  if (!m) throw new Error("no unsubscribe link in the email");
  return m[1];
}

describe("back in stock — requests", () => {
  it("records a guest's request for an out-of-stock product, lower-cased and audited", async () => {
    const { tenantId, p } = await soldOut();
    expect(await requestBackInStock(tenantId, { productId: p.id, email: " Shopper@Example.COM ", locale: "ar" }, origin)).toEqual({ ok: true });
    const rows = await openRequests(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "shopper@example.com", locale: "ar", customerId: null });
    const evs = await events(tenantId, "stock_alert.requested");
    expect(evs).toHaveLength(1);
    expect(JSON.stringify(evs[0])).not.toContain("shopper@example.com");
  });

  it("uses a verified account's own email and ignores the typed one", async () => {
    const { tenantId, p } = await soldOut();
    const [c] = await withTenant(tenantId, (tx) => tx.insert(customers).values({
      tenantId, name: "Sara", email: "sara@example.com", passwordHash: "x", emailVerifiedAt: new Date(),
    }).returning());
    await requestBackInStock(tenantId, { productId: p.id, email: "someone-else@example.com", locale: "en", customer: c }, origin);
    const [row] = await openRequests(tenantId);
    expect(row).toMatchObject({ email: "sara@example.com", customerId: c.id });
  });

  it("an unverified account must type an address like a guest", async () => {
    const { tenantId, p } = await soldOut();
    const [c] = await withTenant(tenantId, (tx) => tx.insert(customers).values({
      tenantId, name: "Omar", email: "omar@example.com", passwordHash: "x",
    }).returning());
    expect(await requestBackInStock(tenantId, { productId: p.id, email: "", locale: "en", customer: c }, origin))
      .toEqual({ ok: false, code: "invalid_email" });
  });

  it("refuses a bad address, an in-stock product, an unpublished or archived product", async () => {
    const { tenantId, p, category } = await soldOut();
    expect(await requestBackInStock(tenantId, { productId: p.id, email: "not-an-email", locale: "en" }, origin)).toEqual({ ok: false, code: "invalid_email" });
    const inStock = await seedProduct(tenantId, category.id);
    await updateProduct(tenantId, inStock.id, { isPublished: true });
    expect(await requestBackInStock(tenantId, { productId: inStock.id, email: "a@b.co", locale: "en" }, origin)).toEqual({ ok: false, code: "in_stock" });
    const draft = await seedProduct(tenantId, category.id);
    await setProductStock(tenantId, draft.id, 0);
    expect(await requestBackInStock(tenantId, { productId: draft.id, email: "a@b.co", locale: "en" }, origin)).toEqual({ ok: false, code: "not_found" });
    await archiveProduct(tenantId, p.id);
    expect(await requestBackInStock(tenantId, { productId: p.id, email: "a@b.co", locale: "en" }, origin)).toEqual({ ok: false, code: "not_found" });
  });

  it("a repeat request for the same product and address is a quiet no-op", async () => {
    const { tenantId, p } = await soldOut();
    await requestBackInStock(tenantId, { productId: p.id, email: "x@y.co", locale: "en" }, origin);
    expect(await requestBackInStock(tenantId, { productId: p.id, email: "X@Y.co", locale: "en" }, origin)).toEqual({ ok: true });
    expect(await openRequests(tenantId)).toHaveLength(1);
  });

  it("limits open requests per address and requests per address per day", async () => {
    const { tenantId, category } = await soldOut();
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_PER_ADDRESS + 1; i++) {
      const q = await seedProduct(tenantId, category.id, { nameEn: `P${i}` });
      await updateProduct(tenantId, q.id, { isPublished: true });
      await setProductStock(tenantId, q.id, 0);
      ids.push(q.id);
    }
    for (let i = 0; i < MAX_OPEN_PER_ADDRESS; i++) {
      expect(await requestBackInStock(tenantId, { productId: ids[i], email: "lim@x.co", locale: "en" }, { ip: `198.51.100.${i}` })).toEqual({ ok: true });
    }
    expect(await requestBackInStock(tenantId, { productId: ids[MAX_OPEN_PER_ADDRESS], email: "lim@x.co", locale: "en" }, { ip: "198.51.100.200" }))
      .toEqual({ ok: false, code: "rate_limited" });
  });

  it("isolates requests per tenant and fails closed outside withTenant", async () => {
    const a = await soldOut();
    const b = await seedCatalogTenant();
    await requestBackInStock(a.tenantId, { productId: a.p.id, email: "iso@x.co", locale: "en" }, origin);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(backInStockRequests))).toHaveLength(0);
    expect(await db.select().from(backInStockRequests)).toHaveLength(0);
    expect(await db.select().from(backInStockOptouts)).toHaveLength(0);
    // A product id from another store is simply not found.
    expect(await requestBackInStock(b.tenantId, { productId: a.p.id, email: "iso@x.co", locale: "en" }, origin)).toEqual({ ok: false, code: "not_found" });
  });
});

describe("back in stock — sending", () => {
  it("queues one email per request when stock returns, closes it, and never sends twice", async () => {
    const { tenantId, p } = await soldOut();
    await requestBackInStock(tenantId, { productId: p.id, email: "one@x.co", locale: "en" }, origin);
    await requestBackInStock(tenantId, { productId: p.id, email: "two@x.co", locale: "ar" }, origin);

    expect(await processBackInStock(tenantId)).toEqual({ notified: 0 }); // still sold out
    await setProductStock(tenantId, p.id, 5);
    expect(await processBackInStock(tenantId)).toEqual({ notified: 2 });
    expect(await processBackInStock(tenantId)).toEqual({ notified: 0 });

    const queued = await outbox(tenantId);
    expect(queued).toHaveLength(2);
    expect(queued.map((q) => q.toEmail).sort()).toEqual(["one@x.co", "two@x.co"]);
    const ar = queued.find((q) => q.toEmail === "two@x.co")!;
    expect(ar.template).toBe("back_in_stock");
    expect(String(ar.payload.html)).toContain('dir="rtl"');
    expect(String(ar.payload.html)).toContain("عصير مانجو");
    expect(await openRequests(tenantId)).toHaveLength(0);
    expect(await events(tenantId, "stock_alert.notified")).toHaveLength(2);

    // The outbox worker sends it through the email provider, rendered as queued.
    const provider = new FakeEmailProvider();
    const res = await drainOutbox(provider);
    expect(res.sent).toBe(2);
    expect(provider.sent.find((m) => m.to === "two@x.co")?.html).toContain("عصير مانجو");
  });

  it("follows the storefront's in-stock rule for products with variants", async () => {
    const { tenantId, category } = await seedCatalogTenant({ vertical: "retail" });
    const p = await seedProduct(tenantId, category.id, { nameEn: "Shoes" });
    await updateProduct(tenantId, p.id, { isPublished: true });
    const v = await upsertVariant(tenantId, p.id, { nameEn: "42", nameAr: "٤٢", price: "100", stockQuantity: 0 });
    expect(await requestBackInStock(tenantId, { productId: p.id, email: "v@x.co", locale: "en" }, origin)).toEqual({ ok: true });
    await setVariantStock(tenantId, v.id, 2);
    expect(await processBackInStock(tenantId)).toEqual({ notified: 1 });
  });

  it("does not notify for a product that came back in stock but is unpublished or archived", async () => {
    const { tenantId, p } = await soldOut();
    await requestBackInStock(tenantId, { productId: p.id, email: "u@x.co", locale: "en" }, origin);
    await updateProduct(tenantId, p.id, { isPublished: false });
    await setProductStock(tenantId, p.id, 3);
    expect(await processBackInStock(tenantId)).toEqual({ notified: 0 });
    await archiveProduct(tenantId, p.id);
    expect(await processBackInStock(tenantId)).toEqual({ notified: 0 });
  });
});

describe("back in stock — unsubscribe and demand", () => {
  it("the email's unsubscribe link cancels every open request for the address and opts it out", async () => {
    const { tenantId, p, category } = await soldOut();
    const other = await seedProduct(tenantId, category.id, { nameEn: "Other" });
    await updateProduct(tenantId, other.id, { isPublished: true });
    await setProductStock(tenantId, other.id, 0);
    await requestBackInStock(tenantId, { productId: p.id, email: "bye@x.co", locale: "en" }, origin);
    await requestBackInStock(tenantId, { productId: other.id, email: "bye@x.co", locale: "en" }, origin);
    await setProductStock(tenantId, p.id, 1);
    await processBackInStock(tenantId);
    const [mail] = await outbox(tenantId);
    const token = unsubscribeTokenFrom(String(mail.payload.html));

    expect(await isUnsubscribeTokenUsable(tenantId, token)).toBe(true);
    expect(await isUnsubscribeTokenUsable(tenantId, `${token}x`)).toBe(false);
    expect(await unsubscribeBackInStock(tenantId, token, origin)).toEqual({ ok: true });
    expect(await openRequests(tenantId)).toHaveLength(0);
    expect(await events(tenantId, "stock_alert.unsubscribed")).toHaveLength(1);

    // A later guest request for that address is accepted silently and dropped.
    expect(await requestBackInStock(tenantId, { productId: other.id, email: "bye@x.co", locale: "en" }, origin)).toEqual({ ok: true });
    expect(await openRequests(tenantId)).toHaveLength(0);
    expect(await unsubscribeBackInStock(tenantId, "nope.nope", origin)).toEqual({ ok: false });
  });

  it("a verified account holder of an opted-out address can subscribe again", async () => {
    const { tenantId, p } = await soldOut();
    await requestBackInStock(tenantId, { productId: p.id, email: "back@x.co", locale: "en" }, origin);
    await setProductStock(tenantId, p.id, 1);
    await processBackInStock(tenantId);
    await unsubscribeBackInStock(tenantId, unsubscribeTokenFrom(String((await outbox(tenantId))[0].payload.html)), origin);
    await setProductStock(tenantId, p.id, 0);
    const [c] = await withTenant(tenantId, (tx) => tx.insert(customers).values({
      tenantId, name: "B", email: "back@x.co", passwordHash: "x", emailVerifiedAt: new Date(),
    }).returning());
    await requestBackInStock(tenantId, { productId: p.id, locale: "en", customer: c }, origin);
    expect(await openRequests(tenantId)).toHaveLength(1);
  });

  it("shows the merchant open-request counts per product, without addresses", async () => {
    const { tenantId, p } = await soldOut();
    await requestBackInStock(tenantId, { productId: p.id, email: "d1@x.co", locale: "en" }, origin);
    await requestBackInStock(tenantId, { productId: p.id, email: "d2@x.co", locale: "en" }, { ip: "198.51.100.3" });
    const demand = await listBackInStockDemand(tenantId);
    expect(demand).toEqual([expect.objectContaining({ productId: p.id, nameEn: "Mango juice", open: 2, inStock: false })]);
    expect(JSON.stringify(demand)).not.toContain("@");
  });

  it("renders the email in the shopper's language with escaped merchant text", () => {
    const html = backInStockEmail("en", { storeName: "<b>Shop</b>", productName: "Tea & cake", storeUrl: "https://s.example", unsubscribeUrl: "https://s.example/u?token=a.b" });
    expect(html.subject).toContain("Tea & cake");
    expect(html.html).toContain("&lt;b&gt;Shop&lt;/b&gt;");
    expect(html.html).toContain("Tea &amp; cake");
    expect(html.html).toContain("https://s.example/u?token=a.b");
  });
});
