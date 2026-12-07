import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { orders } from "./schema";
import { placeOrder, getOrder, type PlaceOrderInput } from "./service";
import { OrderValidationError, OrderFieldTooLongError, OrderListTooLongError } from "./errors";
import { assertOrderFieldLengths, assertOrderListSizes, truncateOrderTextForReplay } from "./field-limits";
import { ORDER_FIELD_LIMITS, ORDER_LINE_FIELD_LIMITS, ORDER_LIST_LIMITS } from "@/lib/order-limits";

/**
 * #177 — `/api/orders` is public, unauthenticated and writes a row per call,
 * and `placeOrder` only checked that name and phone were non-empty: a
 * 20,000-character customerName was stored in full. Every free-text field now
 * carries a maximum, enforced in `placeOrder` so the web, POS and WhatsApp
 * paths all honour it. Over the maximum is REFUSED, never truncated.
 */

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const pizza = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pizza.id, { isPublished: true });
  const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
  const order = (over: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
    branchId: branch.id, fulfillmentType: "pickup",
    customerName: "Ahmed", customerPhone: "01000000000",
    lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    ...over,
  });
  const orderCount = async () => (await withTenant(t.id, (tx) => tx.select({ id: orders.id }).from(orders))).length;
  return { t, area, order, orderCount, pizza };
}

describe("placeOrder field length bounds (#177)", () => {
  it("refuses a 20,000-character customerName instead of storing it", async () => {
    const { t, order, orderCount } = await setup("fl-name-big");
    const err = await placeOrder(t.id, order({ customerName: "A".repeat(20_000) })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderValidationError);
    expect(err).toMatchObject({ code: "field_too_long", field: "customerName", max: 120 });
    expect(await orderCount()).toBe(0);
  });

  it("stores a customerName of exactly the maximum in full, and refuses one character more", async () => {
    const { t, order } = await setup("fl-name-edge");
    const res = await placeOrder(t.id, order({ customerName: "ب".repeat(120) }));
    expect((await getOrder(t.id, res.orderId)).customerName).toHaveLength(120);
    await expect(placeOrder(t.id, order({ customerName: "ب".repeat(121) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerName" });
  });

  it("bounds notes at 500: the boundary is stored in full, one more is refused", async () => {
    const { t, order } = await setup("fl-notes");
    const res = await placeOrder(t.id, order({ notes: "n".repeat(500) }));
    expect((await getOrder(t.id, res.orderId)).notes).toHaveLength(500);
    await expect(placeOrder(t.id, order({ notes: "n".repeat(501) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "notes", max: 500 });
  });

  it("bounds the delivery address at 500: the boundary is stored in full, one more is refused", async () => {
    const { t, area, order } = await setup("fl-addr");
    const delivery = (addressText: string) => order({ fulfillmentType: "delivery", areaId: area.id, addressText });
    const res = await placeOrder(t.id, delivery("s".repeat(500)));
    expect((await getOrder(t.id, res.orderId)).deliveryAddressText).toHaveLength(500);
    await expect(placeOrder(t.id, delivery("s".repeat(501))))
      .rejects.toMatchObject({ code: "field_too_long", field: "addressText", max: 500 });
  });

  it("refuses an over-long customerPhone as too long, before judging its format", async () => {
    const { t, order, orderCount } = await setup("fl-phone");
    await expect(placeOrder(t.id, order({ customerPhone: "0".repeat(41) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerPhone", max: 40 });
    expect(await orderCount()).toBe(0);
  });

  it("measures what is stored: surrounding whitespace does not count against the maximum", async () => {
    const { t, order } = await setup("fl-trim");
    const res = await placeOrder(t.id, order({ customerName: `   ${"A".repeat(120)}   ` }));
    expect((await getOrder(t.id, res.orderId)).customerName).toHaveLength(120);
  });

  it.each(["pos", "whatsapp"] as const)("honours the same bounds on the %s channel", async (channel) => {
    const { t, order, orderCount } = await setup(`fl-${channel}`);
    await expect(placeOrder(t.id, order({ channel, notes: "n".repeat(501) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "notes" });
    await expect(placeOrder(t.id, order({ channel, customerName: "A".repeat(121) })))
      .rejects.toMatchObject({ code: "field_too_long", field: "customerName" });
    expect(await orderCount()).toBe(0);
  });
});

describe("assertOrderFieldLengths", () => {
  const ok = { customerName: "A", customerPhone: "01000000000" };

  it.each(Object.entries(ORDER_FIELD_LIMITS).filter(([field]) => field !== "customerEmail"))(
    "accepts %s at exactly %d characters and refuses one more",
    (field, max) => {
      expect(() => assertOrderFieldLengths({ ...ok, [field]: "x".repeat(max) })).not.toThrow();
      let thrown: unknown;
      try { assertOrderFieldLengths({ ...ok, [field]: "x".repeat(max + 1) }); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(OrderFieldTooLongError);
      expect(thrown).toMatchObject({ code: "field_too_long", field, max });
    },
  );

  it("leaves customerEmail to its own shape check — a non-EG tenant drops the field rather than refusing it", () => {
    expect(() => assertOrderFieldLengths({ ...ok, customerEmail: "x".repeat(10_000) } as never)).not.toThrow();
  });

  it("ignores absent optional fields", () => {
    expect(() => assertOrderFieldLengths({ ...ok, notes: undefined, addressText: undefined })).not.toThrow();
  });

  it("names the field and the maximum in both languages", () => {
    const err = new OrderFieldTooLongError("notes", 500);
    expect(err.messageFor("en")).toBe("Notes is too long — please keep it to 500 characters or fewer");
    expect(err.messageFor("ar")).toContain("الملاحظات");
    expect(err.messageFor("ar")).toContain("500");
  });
});

/**
 * #177 review — the first pass bounded the order's own free text. What a LINE
 * carries (its note, its discount reason), the order's discount reason, and
 * the two lists a request can grow without limit — the lines themselves and
 * the option ids on each — were still unbounded.
 */
describe("placeOrder bounds what lines carry, and how many (#177)", () => {
  it("bounds a line note: the boundary is accepted, one more is refused", async () => {
    const { t, order, orderCount, pizza } = await setup("fl-line-note");
    const line = (note: string) => order({ lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [], note }] });
    await placeOrder(t.id, line("n".repeat(ORDER_LINE_FIELD_LIMITS.lineNote)));
    await expect(placeOrder(t.id, line("n".repeat(ORDER_LINE_FIELD_LIMITS.lineNote + 1))))
      .rejects.toMatchObject({ code: "field_too_long", field: "lineNote", max: ORDER_LINE_FIELD_LIMITS.lineNote });
    expect(await orderCount()).toBe(1);
  });

  it("refuses an over-long discount reason, on a line or on the order", async () => {
    const { t, order, orderCount, pizza } = await setup("fl-reason");
    const long = "r".repeat(ORDER_FIELD_LIMITS.orderDiscountReason + 1);
    await expect(placeOrder(t.id, order({
      channel: "pos", lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [], discountAmount: 5, discountReason: long }],
    }))).rejects.toMatchObject({ code: "field_too_long", field: "lineDiscountReason" });
    await expect(placeOrder(t.id, order({ channel: "pos", orderDiscountAmount: 5, orderDiscountReason: long })))
      .rejects.toMatchObject({ code: "field_too_long", field: "orderDiscountReason" });
    expect(await orderCount()).toBe(0);
  });

  it("refuses more lines than an order may have, before anything is stored", async () => {
    const { t, order, orderCount, pizza } = await setup("fl-lines");
    const lines = Array.from({ length: ORDER_LIST_LIMITS.lines + 1 }, () => ({ productId: pizza.id, quantity: 1, selectedOptionIds: [] }));
    const err = await placeOrder(t.id, order({ lines })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderValidationError);
    expect(err).toMatchObject({ code: "too_many_lines", max: ORDER_LIST_LIMITS.lines });
    expect(await orderCount()).toBe(0);
  });

  it("refuses more option ids on one line than a line may have", async () => {
    const { t, order, orderCount, pizza } = await setup("fl-options");
    const selectedOptionIds = Array.from({ length: ORDER_LIST_LIMITS.selectedOptionIds + 1 }, () => crypto.randomUUID());
    await expect(placeOrder(t.id, order({ lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds }] })))
      .rejects.toMatchObject({ code: "too_many_options", max: ORDER_LIST_LIMITS.selectedOptionIds });
    expect(await orderCount()).toBe(0);
  });
});

describe("assertOrderListSizes", () => {
  const line = (options = 0) => ({ selectedOptionIds: Array.from({ length: options }, (_, i) => `o${i}`) });

  it("accepts exactly the maximum number of lines and refuses one more", () => {
    expect(() => assertOrderListSizes({ lines: Array.from({ length: ORDER_LIST_LIMITS.lines }, () => line()) })).not.toThrow();
    expect(() => assertOrderListSizes({ lines: Array.from({ length: ORDER_LIST_LIMITS.lines + 1 }, () => line()) }))
      .toThrow(OrderListTooLongError);
  });

  it("accepts exactly the maximum number of option ids on a line and refuses one more", () => {
    expect(() => assertOrderListSizes({ lines: [line(), line(ORDER_LIST_LIMITS.selectedOptionIds)] })).not.toThrow();
    expect(() => assertOrderListSizes({ lines: [line(), line(ORDER_LIST_LIMITS.selectedOptionIds + 1)] }))
      .toThrow(OrderListTooLongError);
  });

  it("says what the limit is, in both languages", () => {
    const lines = new OrderListTooLongError("lines", 200);
    expect(lines.code).toBe("too_many_lines");
    expect(lines.messageFor("en")).toContain("200");
    expect(lines.messageFor("ar")).toContain("200");
    expect(new OrderListTooLongError("selectedOptionIds", 50).code).toBe("too_many_options");
  });
});

describe("assertOrderFieldLengths on lines", () => {
  const ok = { customerName: "A", customerPhone: "01000000000" };

  it.each(Object.entries(ORDER_LINE_FIELD_LIMITS))("accepts %s at exactly %d characters and refuses one more", (field, max) => {
    const key = field === "lineNote" ? "note" : "discountReason";
    expect(() => assertOrderFieldLengths({ ...ok, lines: [{}, { [key]: "x".repeat(max) }] })).not.toThrow();
    let thrown: unknown;
    try { assertOrderFieldLengths({ ...ok, lines: [{}, { [key]: "x".repeat(max + 1) }] }); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(OrderFieldTooLongError);
    expect(thrown).toMatchObject({ code: "field_too_long", field, max });
  });
});

describe("truncateOrderTextForReplay", () => {
  it("leaves text at exactly its limit alone and reports nothing", () => {
    const input = { notes: "n".repeat(500), lines: [{ note: "x".repeat(200), discountReason: "promo" }] };
    expect(truncateOrderTextForReplay(input)).toEqual({ input, truncated: [] });
  });

  it("cuts what is over, reports the field, the limit and the original length, and does not modify its argument", () => {
    const input = { notes: `  ${"n".repeat(501)}  `, lines: [{ note: "ok" }, { note: "x".repeat(300) }] };
    const { input: cut, truncated } = truncateOrderTextForReplay(input);
    expect(cut.notes).toBe("n".repeat(500));
    expect(cut.lines[1].note).toBe("x".repeat(200));
    expect(cut.lines[0]).toBe(input.lines[0]);
    expect(truncated).toEqual([
      { field: "notes", max: 500, length: 501 },
      { field: "lines[1].note", max: 200, length: 300 },
    ]);
    expect(input.lines[1].note).toHaveLength(300);
    // Whatever it returns, the refusal it stands in for would now pass.
    expect(() => assertOrderFieldLengths(cut)).not.toThrow();
  });
});

