import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { customerRateEvents } from "./schema";
import { isWithinLimits, recordRateEvent, type RateRule, type RateSubject } from "./rate-limits";

const HOUR = 60 * 60_000;

async function seedShop(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant" }).returning();
  return t.id;
}

const subject = (tenantId: string, over: Partial<RateSubject> = {}): RateSubject => ({
  tenantId, kind: "password_reset", ip: "1.1.1.1", target: "ahmed@x.com", customerId: null, now: new Date(), ...over,
});

/** Asks, and records the attempt when it is allowed — what every caller does. */
async function attempt(s: RateSubject, rules: RateRule[]): Promise<boolean> {
  return withTenant(s.tenantId, async (tx) => {
    if (!(await isWithinLimits(tx, s, rules))) return false;
    await recordRateEvent(tx, s);
    return true;
  });
}

describe("customer request limits", () => {
  it("limit one target across every client address and account", async () => {
    const tenantId = await seedShop("rl-1");
    const rules: RateRule[] = [{ by: "target", windowMs: HOUR, max: 2 }];
    expect(await attempt(subject(tenantId, { ip: "1.1.1.1" }), rules)).toBe(true);
    expect(await attempt(subject(tenantId, { ip: "2.2.2.2" }), rules)).toBe(true);
    expect(await attempt(subject(tenantId, { ip: "3.3.3.3" }), rules)).toBe(false);
    // A differently-typed spelling of the same address is the same target.
    expect(await attempt(subject(tenantId, { ip: "4.4.4.4", target: "  AHMED@x.com " }), rules)).toBe(false);
    expect(await attempt(subject(tenantId, { target: "sara@x.com" }), rules)).toBe(true);
  });

  it("limit one client address across every target", async () => {
    const tenantId = await seedShop("rl-2");
    const rules: RateRule[] = [{ by: "ip", windowMs: HOUR, max: 2, maxWithoutAddress: 1 }];
    expect(await attempt(subject(tenantId, { target: "a@x.com" }), rules)).toBe(true);
    expect(await attempt(subject(tenantId, { target: "b@x.com" }), rules)).toBe(true);
    expect(await attempt(subject(tenantId, { target: "c@x.com" }), rules)).toBe(false);
    expect(await attempt(subject(tenantId, { target: "c@x.com", ip: "9.9.9.9" }), rules)).toBe(true);
  });

  it("give requests with no client address a small allowance per target, which one target cannot use up for the rest", async () => {
    const tenantId = await seedShop("rl-3");
    const rules: RateRule[] = [{ by: "ip", windowMs: HOUR, max: 50, maxWithoutAddress: 2 }];
    const noAddress = (target: string) => subject(tenantId, { ip: null, target });
    expect(await attempt(noAddress("a@x.com"), rules)).toBe(true);
    expect(await attempt(noAddress("a@x.com"), rules)).toBe(true);
    expect(await attempt(noAddress("a@x.com"), rules)).toBe(false); // not a free pass…
    expect(await attempt(noAddress("b@x.com"), rules)).toBe(true);  // …and not everyone's problem
  });

  it("count only the same kind of request, inside the window, at the same store", async () => {
    const roma = await seedShop("rl-4");
    const nobio = await seedShop("rl-4b");
    const rules: RateRule[] = [{ by: "target", windowMs: HOUR, max: 1 }];
    const twoHoursAgo = new Date(Date.now() - 2 * HOUR);
    expect(await attempt(subject(roma, { now: twoHoursAgo }), rules)).toBe(true);
    expect(await attempt(subject(roma, { kind: "email_verification" }), rules)).toBe(true);
    expect(await attempt(subject(nobio), rules)).toBe(true);
    expect(await attempt(subject(roma), rules)).toBe(true);   // the old one has aged out
    expect(await attempt(subject(roma), rules)).toBe(false);
  });

  it("limit one account, whatever it is aimed at", async () => {
    const tenantId = await seedShop("rl-5");
    const { registerCustomer } = await import("./service");
    const c = await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret-123" });
    const rules: RateRule[] = [{ by: "customer", windowMs: HOUR, max: 1 }];
    expect(await attempt(subject(tenantId, { kind: "phone_code", customerId: c.id, target: "1012345678" }), rules)).toBe(true);
    expect(await attempt(subject(tenantId, { kind: "phone_code", customerId: c.id, target: "1112345678" }), rules)).toBe(false);
  });

  it("keep a hash of the target, never the address or number itself", async () => {
    const tenantId = await seedShop("rl-6");
    await attempt(subject(tenantId), []);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(customerRateEvents));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("ahmed");
    expect(rows[0].targetHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
