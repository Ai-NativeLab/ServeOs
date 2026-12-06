import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { redirect, notFound } from "next/navigation";
import { guardAction, ACTION_FAILED_MESSAGE } from "./guard-action";

/**
 * #159 — a server action awaited bare inside `startTransition` hands any
 * rejection to the nearest error boundary, so a transient database failure (or
 * any other non-domain error) replaced the operator's page, and whatever
 * dialog they had half-filled, with "Something went wrong".
 */

/** The error Next throws for control flow, captured the way a caller's catch would see it. */
function thrownBy(fn: () => never): unknown {
  try { fn(); } catch (e) { return e; }
  throw new Error("expected a throw");
}

describe("guardAction", () => {
  it("turns a rejected action into a toast instead of letting it reach the error boundary", async () => {
    const notify = vi.fn();
    await expect(guardAction(async () => { throw new Error("connection terminated unexpectedly"); }, notify))
      .resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledExactlyOnceWith(ACTION_FAILED_MESSAGE);
  });

  it("never shows the raw error — the message is the same for every unexpected failure", async () => {
    const notify = vi.fn();
    await guardAction(async () => { throw new Error('relation "purchase_orders" does not exist'); }, notify);
    expect(notify).toHaveBeenCalledExactlyOnceWith("Something went wrong. Please try again.");
  });

  it("rethrows a redirect FIRST, so an expired session or a revoked permission still navigates rather than toasting", async () => {
    const notify = vi.fn();
    const toLogin = thrownBy(() => redirect("/login"));
    await expect(guardAction(async () => { throw toLogin; }, notify)).rejects.toBe(toLogin);
    expect(notify).not.toHaveBeenCalled();
  });

  it("rethrows notFound() too — every framework control-flow throw passes through", async () => {
    const notify = vi.fn();
    const missing = thrownBy(() => notFound());
    await expect(guardAction(async () => { throw missing; }, notify)).rejects.toBe(missing);
    expect(notify).not.toHaveBeenCalled();
  });

  it("stays out of the way when the action succeeds", async () => {
    const notify = vi.fn();
    const ran = vi.fn();
    await guardAction(async () => { ran(); }, notify);
    expect(ran).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });
});

/**
 * The seven purchasing components the issue names. A component cannot be
 * rendered in this (node) environment, so this pins the wiring by source: each
 * one takes its transition from `useActionTransition` and none starts a bare
 * `useTransition`, which is exactly the shape that leaked to the boundary. The
 * behaviour itself is covered above and in tests/e2e/purchasing.spec.ts.
 */
describe("purchasing components route server actions through useActionTransition", () => {
  const DASHBOARD = path.resolve(__dirname, "../../app/dashboard");
  it.each([
    "purchase-orders/[id]/PoActionBar.tsx",
    "purchase-orders/[id]/ReceiveStockDialog.tsx",
    "purchase-orders/[id]/EnterInvoiceDialog.tsx",
    "purchase-orders/new/DraftPoForm.tsx",
    "purchase-orders/reorder-rules/ReorderRuleForm.tsx",
    "suppliers/[id]/EditSupplierForm.tsx",
    "suppliers/[id]/SupplierItemCatalog.tsx",
  ])("%s", (file) => {
    const source = readFileSync(path.join(DASHBOARD, file), "utf8");
    expect(source).toContain("useActionTransition");
    expect(source).not.toMatch(/\buseTransition\b/);
  });
});
