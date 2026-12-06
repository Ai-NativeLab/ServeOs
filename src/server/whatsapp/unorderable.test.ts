import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import { orders } from "@/server/ordering/schema";
import { cartHandoffTokens, whatsappConversations } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { reduce, type CatalogSlice, type ReducerInput } from "./reducer";
import { seedWhatsappContext, inboundText, inboundTap } from "./test-helpers";

const WA = "201111111111";

/**
 * #150. The chat can never complete a prescription-only or a dimensional
 * (cut-to-size) product: placeOrder needs a signed-in customer for the first
 * and a length for the second. Design decision D6 sends both to the storefront
 * with the basket, exactly like required modifiers and delivery.
 */
describe("reducer: products the chat cannot complete hand off to the storefront", () => {
  const catalog: CatalogSlice = {
    categories: [{ id: "c1", name: "Shelf" }],
    products: [
      { id: "p1", categoryId: "c1", name: "Paracetamol", price: 20, hasVariants: false, hasRequiredModifiers: false },
      { id: "rx", categoryId: "c1", name: "Amoxicillin", price: 90, hasVariants: false, hasRequiredModifiers: false, requiresPrescription: true },
      { id: "dim", categoryId: "c1", name: "Pine board", price: 300, hasVariants: false, hasRequiredModifiers: false, dimensional: true },
    ],
    variants: [],
  };
  const base = (over: Partial<ReducerInput>): ReducerInput => ({
    state: "products", stateVersion: 3, cart: [{ productId: "p1", quantity: 1 }],
    inbound: { kind: "text", text: "x" }, catalog, branches: [{ id: "b1", name: "Main" }],
    branchId: "b1", profileName: "Ahmed", customerName: null, ...over,
  });

  it("hands a prescription-only product off instead of adding it to the basket", () => {
    const out = reduce(base({ inbound: { kind: "interactive", replyId: "add:3:rx" } }));
    expect(out.effects).toEqual([{ kind: "mintHandoff" }]);
    expect(out.nextCart).toEqual([{ productId: "p1", quantity: 1 }]);
    expect(JSON.stringify(out.outbound)).toMatch(/prescription/i);
  });

  it("hands a dimensional product off instead of adding it to the basket", () => {
    const out = reduce(base({ inbound: { kind: "interactive", replyId: "add:3:dim" } }));
    expect(out.effects).toEqual([{ kind: "mintHandoff" }]);
    expect(out.nextCart).toEqual([{ productId: "p1", quantity: 1 }]);
    expect(JSON.stringify(out.outbound)).toMatch(/size|measure/i);
  });
});

async function walkToProducts(
  ctx: Awaited<ReturnType<typeof seedWhatsappContext>>, p: FakeWhatsAppProvider,
) {
  await handleInbound(ctx.account, inboundText("menu"), p);
  await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "start", "go"), p);
  await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "cat", ctx.categoryId), p);
}

describe("runner: a pharmacy customer tapping a prescription-only product", () => {
  it("gets a storefront link and never holds a basket placeOrder would refuse", async () => {
    const ctx = await seedWhatsappContext({ vertical: "pharmacy" });
    await withTenant(ctx.tenantId, (tx) =>
      tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, ctx.productId)));
    const p = new FakeWhatsAppProvider();

    await walkToProducts(ctx, p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);

    const bodies = p.sent.map((s) => JSON.stringify(s.msg)).join("\n");
    expect(bodies).toMatch(/prescription/i);
    expect(bodies).toContain("/?handoff=");

    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv.cart).toEqual([]);
    const tokens = await withTenant(ctx.tenantId, (tx) => tx.select().from(cartHandoffTokens));
    expect(tokens).toHaveLength(1);
  });

  it("still sells a prescription-flagged product in a vertical with no pharmacist review", async () => {
    // placeOrder only gates on the flag where the vertical reviews scripts, so
    // the chat must not turn away a sale the server would accept.
    const ctx = await seedWhatsappContext({ vertical: "restaurant" });
    await withTenant(ctx.tenantId, (tx) =>
      tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, ctx.productId)));
    const p = new FakeWhatsAppProvider();

    await walkToProducts(ctx, p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);

    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv.cart).toEqual([{ productId: ctx.productId, quantity: 1 }]);
  });
});

describe("runner: a timber customer tapping a cut-to-size product", () => {
  it("gets a storefront link instead of a basket line with no length", async () => {
    const ctx = await seedWhatsappContext({ vertical: "timber" });
    await withTenant(ctx.tenantId, (tx) =>
      tx.update(products).set({ unitOfMeasure: "m" }).where(eq(products.id, ctx.productId)));
    const p = new FakeWhatsAppProvider();

    await walkToProducts(ctx, p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);

    const bodies = p.sent.map((s) => JSON.stringify(s.msg)).join("\n");
    expect(bodies).toContain("/?handoff=");
    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv.cart).toEqual([]);
  });
});

describe("runner: an order placeOrder refuses at confirm", () => {
  it("tells the customer and returns them to the basket instead of going silent", async () => {
    const ctx = await seedWhatsappContext({ vertical: "pharmacy" });
    const p = new FakeWhatsAppProvider();

    await walkToProducts(ctx, p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "checkout", "x"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "ful", "pickup"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "name", "profile"), p);

    // The product turns prescription-only AFTER it reached the basket — the one
    // way an un-orderable line can still arrive at confirm.
    await withTenant(ctx.tenantId, (tx) =>
      tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, ctx.productId)));

    const before = p.sent.length;
    await expect(
      handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "confirm", "yes"), p),
    ).resolves.toBeUndefined();

    expect(p.sent.length).toBeGreaterThan(before);
    const reply = p.sent.slice(before).map((s) => JSON.stringify(s.msg)).join("\n");
    expect(reply).toMatch(/couldn't place|could not place/i);

    const placed = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders));
    expect(placed).toHaveLength(0);
    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv.state).not.toBe("confirm");
    expect(conv.state).not.toBe("placed");
  });
});

describe("runner: a successfully placed order", () => {
  it("is acknowledged in the chat with its order number rather than met with silence", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();

    await walkToProducts(ctx, p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "checkout", "x"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "ful", "pickup"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "name", "profile"), p);
    const before = p.sent.length;
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "confirm", "yes"), p);

    const [order] = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders));
    const reply = p.sent.slice(before).map((s) => JSON.stringify(s.msg)).join("\n");
    expect(reply).toContain(`#${order.orderNumber}`);
  });
});
