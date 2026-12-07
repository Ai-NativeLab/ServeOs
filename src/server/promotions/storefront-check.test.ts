import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch } from "@/server/branches/service";
import { customerRateEvents } from "@/server/customers/schema";
import { hashTarget } from "@/server/customers/rate-limits";
import { COUPON_CHECKS_PER_IP, COUPON_CHECKS_PER_STORE_HOURLY } from "@/server/customers/limits";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createPromotion } from "./service";
import { checkStorefrontCoupon, STORE_TARGET } from "./storefront-check";

// Review #6: the storefront's "Apply" is the one place a stranger can try
// codes, so it is rate-limited per client address and per store, and a code
// that does not exist reads exactly like one that is not for this store.

const audit = { fingerprint: emptyFingerprint() };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await createPromotion(t.id, { nameEn: "Welcome", code: "WELCOME10", type: "percentage", value: 10, channels: ["web"] }, audit);
  await createPromotion(t.id, { nameEn: "Till only", code: "TILLONLY", type: "fixed", value: 5, channels: ["pos"] }, audit);
  return { t, branch };
}

const check = (tenantId: string, branchId: string, code: string, ip: string | null) =>
  checkStorefrontCoupon(tenantId, { code, branchId, ip, timeZone: "Africa/Cairo" });

describe("the storefront coupon check (review #6)", () => {
  it("stops one address after its allowance, even for a good code; another address is unaffected", async () => {
    const { t, branch } = await setup("coupon-rate-ip");
    for (let i = 0; i < COUPON_CHECKS_PER_IP; i++) await check(t.id, branch.id, `GUESS${i}X`, "10.0.0.1");
    expect(await check(t.id, branch.id, "WELCOME10", "10.0.0.1")).toEqual({ ok: false, reason: "too_many_attempts" });
    expect((await check(t.id, branch.id, "WELCOME10", "10.0.0.2")).ok).toBe(true);
  });

  it("stops the whole store once it has seen too many tries from everywhere", async () => {
    const { t, branch } = await setup("coupon-rate-store");
    const target = hashTarget(STORE_TARGET);
    await withTenant(t.id, (tx) => tx.insert(customerRateEvents).values(
      Array.from({ length: COUPON_CHECKS_PER_STORE_HOURLY }, (_, i) => ({ tenantId: t.id, kind: "coupon_check", ip: `10.1.${Math.floor(i / 250)}.${i % 250}`, targetHash: target })),
    ));
    expect(await check(t.id, branch.id, "WELCOME10", "10.9.9.9")).toEqual({ ok: false, reason: "too_many_attempts" });
  });

  it("answers an unknown code exactly as it answers a code that is not for this store", async () => {
    const { t, branch } = await setup("coupon-same-answer");
    const unknown = await check(t.id, branch.id, "NOSUCHCODE", "10.0.0.3");
    const elsewhere = await check(t.id, branch.id, "TILLONLY", "10.0.0.3");
    expect(unknown).toEqual({ ok: false, reason: "invalid" });
    expect(elsewhere).toEqual(unknown);
  });
});
