import { describe, it, expect, vi, afterEach } from "vitest";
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

  // #159 review: the toast is the same for every failure, so without a log the
  // failure itself was gone — a genuine bug looked exactly like a dropped
  // connection, and neither left a trace in the browser console.
  describe("logging", () => {
    afterEach(() => vi.restoreAllMocks());

    it("logs the error with the action's name BEFORE the toast, so a genuine bug is visible", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const notify = vi.fn();
      const bug = new TypeError("Cannot read properties of undefined (reading 'id')");

      await guardAction(async () => { throw bug; }, notify, "sendPo");

      expect(logged).toHaveBeenCalledOnce();
      const [message, error] = logged.mock.calls[0];
      expect(message).toContain("sendPo");
      expect(error).toBe(bug); // the error itself, stack and all — not a string of it
      expect(logged.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0]);
    });

    it("does not log a redirect or notFound — those are navigation, not failures, and still rethrow first", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const toLogin = thrownBy(() => redirect("/login"));
      await expect(guardAction(async () => { throw toLogin; }, vi.fn(), "sendPo")).rejects.toBe(toLogin);
      const missing = thrownBy(() => notFound());
      await expect(guardAction(async () => { throw missing; }, vi.fn(), "sendPo")).rejects.toBe(missing);
      expect(logged).not.toHaveBeenCalled();
    });

    it("logs nothing when the action succeeds", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await guardAction(async () => {}, vi.fn(), "sendPo");
      expect(logged).not.toHaveBeenCalled();
    });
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

  // Each transition says which action it runs, so the log line above names it.
  it.each(Object.entries({
    "purchase-orders/[id]/PoActionBar.tsx": ["sendPo"],
    "purchase-orders/[id]/ReceiveStockDialog.tsx": ["postReceipt"],
    "purchase-orders/[id]/EnterInvoiceDialog.tsx": ["enterInvoice"],
    "purchase-orders/new/DraftPoForm.tsx": ["createDraftPo"],
    "purchase-orders/reorder-rules/ReorderRuleForm.tsx": ["upsertReorderRule", "runReorderCheck"],
    "suppliers/[id]/EditSupplierForm.tsx": ["updateSupplier"],
    "suppliers/[id]/SupplierItemCatalog.tsx": ["upsertSupplierItem"],
  }))("%s names its action(s)", (file, names) => {
    const source = readFileSync(path.join(DASHBOARD, file), "utf8");
    const named = [...source.matchAll(/useActionTransition\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(named).toEqual(names);
    expect(source).not.toMatch(/useActionTransition\(\s*\)/);
  });
});
