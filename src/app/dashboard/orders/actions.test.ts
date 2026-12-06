import { describe, it, expect, vi } from "vitest";
import { placeOrder, getOrder, transitionStatus } from "@/server/ordering/service";
import { seedOrderingTenant, type OrderingFixture } from "@/server/ordering/test-helpers";
import { bulkTransitionAction } from "./actions";

// The services are tested where they live. THIS file pins what only the action
// layer does: re-check the permission inside the action, validate what arrives
// from the browser, and turn a domain refusal into `{ error }` instead of a
// crash toast.

let currentMockUser: { tenantId: string; user: { id: string; name: string }; roleKeys: string[] } | null = null;
let denyWith: Error | null = null;

vi.mock("../orders-permission", () => ({
  requireOrdersPermission: async () => {
    if (denyWith) throw denyWith;
    if (!currentMockUser) throw new Error("No mock user set");
    return currentMockUser;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

function signIn(f: OrderingFixture, roleKeys = ["staff"]) {
  denyWith = null;
  currentMockUser = { tenantId: f.tenantId, user: { id: f.userId, name: "Staff" }, roleKeys };
}

async function place(f: OrderingFixture) {
  return placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
    lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

describe("bulkTransitionAction", () => {
  it("returns which orders moved and which were refused, with the reason", async () => {
    const f = await seedOrderingTenant("act-bulk");
    signIn(f);
    const a = await place(f);
    const b = await place(f);
    await transitionStatus(f.tenantId, b.orderId, "confirmed", f.userId);

    const res = await bulkTransitionAction([a.orderId, b.orderId], "confirmed");

    expect(res).toEqual({
      result: {
        succeeded: [{ orderId: a.orderId, orderNumber: 1 }],
        refused: [{ orderId: b.orderId, orderNumber: 2, code: "invalid_transition", message: expect.any(String) }],
      },
    });
    expect((await getOrder(f.tenantId, a.orderId)).status).toBe("confirmed");
  });

  it("rejects a status that is not an order status, and an empty selection", async () => {
    const f = await seedOrderingTenant("act-bulk-bad");
    signIn(f);
    const a = await place(f);
    expect(await bulkTransitionAction([a.orderId], "shipped" as never)).toEqual({ error: expect.stringMatching(/status/i) });
    expect(await bulkTransitionAction([], "confirmed")).toEqual({ error: expect.stringMatching(/select/i) });
    expect((await getOrder(f.tenantId, a.orderId)).status).toBe("pending");
  });

  it("returns the over-the-cap refusal as {error}", async () => {
    const f = await seedOrderingTenant("act-bulk-cap");
    signIn(f);
    const ids = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(await bulkTransitionAction(ids, "confirmed")).toEqual({ error: expect.stringMatching(/at most 100/i) });
  });

  it("re-checks the permission inside the action", async () => {
    const f = await seedOrderingTenant("act-bulk-perm");
    const a = await place(f);
    denyWith = new Error("NEXT_REDIRECT");
    await expect(bulkTransitionAction([a.orderId], "confirmed")).rejects.toThrow("NEXT_REDIRECT");
    expect((await getOrder(f.tenantId, a.orderId)).status).toBe("pending");
  });
});
