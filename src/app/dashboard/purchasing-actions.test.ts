import { describe, it, expect, vi, beforeEach } from "vitest";
import { redirect } from "next/navigation";

/**
 * #159 — what a purchasing server action does when the caller may not run it.
 *
 * Every action checks its permission INSIDE its try (one convention, all
 * twelve: `createSupplierAction` used to be the exception), and the catch is
 * `domainErrorValue`, which returns domain refusals as `{ error }` and
 * RETHROWS everything else. That rethrow is load-bearing: both "no session"
 * and "permission revoked" are signalled by a thrown `redirect()` (#172), and
 * the navigation only happens if it escapes the action. A catch "simplified"
 * to return an error for anything would turn both into a toast on a page the
 * operator can no longer use.
 *
 * Only the session lookup is stubbed; the real gate and the real catch run.
 */

type Ctx = { tenantId: string; user: { id: string }; roleKeys: string[] };
const session = vi.fn<() => Promise<Ctx>>();
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: () => session(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { createDraftPoAction, updateDraftPoAction } from "./purchase-orders/actions";
import { sendPoAction, cancelPoAction, closePoAction, enterInvoiceAction, postReceiptAction } from "./purchase-orders/[id]/actions";
import { upsertReorderRuleAction, runReorderCheckAction } from "./purchase-orders/reorder-rules/actions";
import { createSupplierAction, updateSupplierAction, upsertSupplierItemAction } from "./suppliers/actions";

const ID = "33333333-3333-4333-8333-333333333333";
const supplierForm = () => { const f = new FormData(); f.set("name", "Acme"); return f; };
const poData = { supplierId: ID, lines: [{ itemId: ID, qtyOrdered: 1, uom: "kg" as const, unitCost: 1 }] };

const ACTIONS: [string, () => Promise<unknown>][] = [
  ["createDraftPoAction", () => createDraftPoAction(poData)],
  ["updateDraftPoAction", () => updateDraftPoAction(ID, poData)],
  ["sendPoAction", () => sendPoAction(ID)],
  ["cancelPoAction", () => cancelPoAction(ID)],
  ["closePoAction", () => closePoAction(ID)],
  ["enterInvoiceAction", () => enterInvoiceAction(ID, 10)],
  ["postReceiptAction", () => postReceiptAction(ID, { lines: [{ poLineId: ID, receivedQty: 1, uom: "kg" }] })],
  ["upsertReorderRuleAction", () => upsertReorderRuleAction({ itemId: ID, locationId: ID, reorderPoint: 1, reorderQty: 1 })],
  ["runReorderCheckAction", () => runReorderCheckAction()],
  ["createSupplierAction", () => createSupplierAction(supplierForm())],
  ["updateSupplierAction", () => updateSupplierAction(ID, { name: "Acme" })],
  ["upsertSupplierItemAction", () => upsertSupplierItemAction(ID, { itemId: ID })],
];

describe("purchasing actions refuse by navigating, never by swallowing (#159)", () => {
  // Braces matter: a hook that RETURNS a function registers it as teardown, and
  // `mockReset()` returns the mock itself.
  beforeEach(() => { session.mockReset(); });

  it.each(ACTIONS)("%s sends a caller whose permission was revoked to the denial screen", async (_name, run) => {
    // Staff hold neither purchasing:manage nor suppliers:manage.
    session.mockResolvedValue({ tenantId: ID, user: { id: ID }, roleKeys: ["staff"] });
    await expect(run()).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;.*\/dashboard\/denied\?permission=(purchasing|suppliers)%3Amanage/),
    });
  });

  it.each(ACTIONS)("%s lets the /login redirect through for an expired session", async (_name, run) => {
    let toLogin: unknown;
    try { redirect("/login"); } catch (e) { toLogin = e; }
    session.mockRejectedValue(toLogin);
    await expect(run()).rejects.toBe(toLogin);
  });
});
