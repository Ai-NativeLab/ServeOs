import { describe, it, expect } from "vitest";
import { planNoticeCopy } from "./plan-notice-copy";

describe("planNoticeCopy", () => {
  it("tells a lapsed trial it is on the Free plan and the store is still open", () => {
    const copy = planNoticeCopy({ kind: "plan_lapsed", planName: "Starter", reason: "trial_ended" });
    expect(copy.tone).toBe("critical");
    expect(copy.title).toMatch(/Starter trial has ended/);
    expect(copy.body).toMatch(/Free plan/);
    expect(copy.body).toMatch(/still open/);
    expect(copy.cta).toBe("Choose a plan");
  });

  it("gives an overdue payment its deadline", () => {
    const copy = planNoticeCopy({ kind: "payment_overdue", planName: "Growth", graceEndsAt: new Date("2026-12-20T09:00:00Z") });
    expect(copy.title).toMatch(/overdue/i);
    expect(copy.body).toMatch(/20 Dec 2026/);
    expect(copy.cta).toBe("Renew now");
  });

  it("escalates the order-cap prompt from warning to the merchant-side consequence", () => {
    const base = { kind: "usage" as const, metric: "orders" as const, limit: 200, graceLimit: 220 };
    const warning = planNoticeCopy({ ...base, state: "warning", used: 165 });
    const grace = planNoticeCopy({ ...base, state: "grace", used: 205 });
    const exceeded = planNoticeCopy({ ...base, state: "exceeded", used: 230 });

    expect(warning.tone).toBe("warning");
    expect(warning.title).toMatch(/165 of 200 orders/);
    expect(grace.body).toMatch(/220/);
    expect(exceeded.tone).toBe("critical");
    expect(exceeded.body).toMatch(/can't add products, branches or staff/);
    expect(exceeded.body).toMatch(/Customers can still order/);
    for (const c of [warning, grace, exceeded]) expect(c.cta).toBe("Upgrade plan");
  });

  it("says what the WhatsApp message limit stops", () => {
    const copy = planNoticeCopy({ kind: "usage", metric: "messages", state: "exceeded", used: 5600, limit: 5000, graceLimit: 5500 });
    expect(copy.body).toMatch(/order-status messages/);
  });
});
