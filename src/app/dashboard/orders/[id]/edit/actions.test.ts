import { describe, it, expect, vi } from "vitest";
import { placeOrder, getOrder, transitionStatus } from "@/server/ordering/service";
import { listOrderEdits } from "@/server/ordering/edit";
import { seedOrderingTenant, type OrderingFixture } from "@/server/ordering/test-helpers";
import { editOrderAction } from "./actions";

// Pins the action layer only: the orders:edit gate is re-checked inside the
// action, the browser's payload is validated before it reaches the service,
// and a refusal comes back as `{ error }` in words a person can act on.

let ctx: { tenantId: string; user: { id: string }; roleKeys: string[] } | null = null;
let deny = false;

vi.mock("../../../orders-permission", () => ({
  requireOrderEditPermission: async () => {
    if (deny) throw new Error("NEXT_REDIRECT");
    if (!ctx) throw new Error("No mock user set");
    return ctx;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

async function setup(slug: string) {
  const f: OrderingFixture = await seedOrderingTenant(slug);
  deny = false;
  ctx = { tenantId: f.tenantId, user: { id: f.userId }, roleKeys: ["manager"] };
  const placed = await placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
    lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }],
  });
  const order = await getOrder(f.tenantId, placed.orderId);
  return { f, orderId: placed.orderId, itemId: order.items[0].id };
}

describe("editOrderAction", () => {
  it("saves an edit and reports whether anything changed", async () => {
    const { f, orderId, itemId } = await setup("eda-1");
    expect(await editOrderAction(orderId, { lines: [{ orderItemId: itemId, quantity: 2 }], notes: "extra napkins" }))
      .toEqual({ changed: true });
    const order = await getOrder(f.tenantId, orderId);
    expect([order.items[0].quantity, order.notes, Number(order.total)]).toEqual([2, "extra napkins", 228]);
    expect(await editOrderAction(orderId, { notes: "extra napkins" })).toEqual({ changed: false });
  });

  it("returns a rule refusal as {error} with the reason in plain words", async () => {
    const { f, orderId, itemId } = await setup("eda-2");
    await transitionStatus(f.tenantId, orderId, "confirmed", f.userId);
    expect(await editOrderAction(orderId, { lines: [{ orderItemId: itemId, quantity: 2 }] }))
      .toEqual({ error: expect.stringMatching(/before the order is confirmed/i) });
  });

  it("explains an input problem in edit terms, not checkout terms", async () => {
    const { orderId } = await setup("eda-3");
    const res = await editOrderAction(orderId, { addLines: [{ productId: "00000000-0000-4000-8000-000000000000", quantity: 1, selectedOptionIds: [] }] });
    expect(res).toEqual({ error: expect.stringMatching(/couldn't save the changes.*product unavailable/i) });
    expect(JSON.stringify(res)).not.toMatch(/cart/i);
  });

  it("refuses a malformed payload without touching the order", async () => {
    const { f, orderId, itemId } = await setup("eda-4");
    const bad: unknown[] = [
      null, "x", { lines: "all" }, { lines: [{ orderItemId: itemId, quantity: "2" }] }, { lines: [{ quantity: 2 }] },
      { addLines: [{ productId: 5, quantity: 1 }] }, { fulfillmentType: "teleport" }, { areaId: 7 }, { notes: 12 },
      { addLines: Array.from({ length: 51 }, () => ({ productId: f.productId, quantity: 1, selectedOptionIds: [] })) },
    ];
    for (const payload of bad) {
      expect(await editOrderAction(orderId, payload as never)).toEqual({ error: expect.stringMatching(/couldn't save/i) });
    }
    expect(await listOrderEdits(f.tenantId, orderId)).toEqual([]);
  });

  it("refuses a save from a stale screen with a clear message, and says so as a conflict", async () => {
    const { f, orderId, itemId } = await setup("eda-6");
    const loadedAt = (await getOrder(f.tenantId, orderId)).updatedAt.toISOString();
    expect(await editOrderAction(orderId, { lines: [{ orderItemId: itemId, quantity: 2 }], expectedUpdatedAt: loadedAt })).toEqual({ changed: true });
    expect(await editOrderAction(orderId, { lines: [{ orderItemId: itemId, quantity: 4 }], expectedUpdatedAt: loadedAt }))
      .toEqual({ error: expect.stringMatching(/changed since you opened it/i), conflict: true });
    expect((await getOrder(f.tenantId, orderId)).items[0].quantity).toBe(2);
    expect(await editOrderAction(orderId, { notes: "x", expectedUpdatedAt: 5 } as never)).toEqual({ error: expect.stringMatching(/couldn't save/i) });
  });

  it("re-checks orders:edit inside the action", async () => {
    const { f, orderId, itemId } = await setup("eda-5");
    deny = true;
    await expect(editOrderAction(orderId, { lines: [{ orderItemId: itemId, quantity: 5 }] })).rejects.toThrow("NEXT_REDIRECT");
    expect((await getOrder(f.tenantId, orderId)).items[0].quantity).toBe(1);
  });
});
