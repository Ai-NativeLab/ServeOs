import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { customers, customerOtpCodes, customerRateEvents, customerTokens } from "./schema";
import { purgeCustomerSecurityData } from "./purge";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

async function seedShop(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant" }).returning();
  const [c] = await withTenant(t.id, (tx) => tx.insert(customers).values({
    tenantId: t.id, name: "A", email: "a@x.com", passwordHash: "h",
  }).returning());
  return { tenantId: t.id, customerId: c.id };
}

/** One token, one code and one ledger row that all stopped mattering `ageMs` ago. */
async function leftovers(shop: { tenantId: string; customerId: string }, ageMs: number, tag: string) {
  const at = new Date(Date.now() - ageMs);
  await withTenant(shop.tenantId, async (tx) => {
    await tx.insert(customerTokens).values({ ...shop, purpose: "password_reset", tokenHash: tag, expiresAt: at, createdAt: at });
    await tx.insert(customerOtpCodes).values({ ...shop, channel: "email", destination: "1012345678", codeHash: tag, expiresAt: at, createdAt: at });
    await tx.insert(customerRateEvents).values({ ...shop, kind: "password_reset", ip: "203.0.113.9", targetHash: tag, createdAt: at });
  });
}

const remaining = (tenantId: string) => withTenant(tenantId, async (tx) => ({
  tokens: (await tx.select().from(customerTokens)).map((r) => r.tokenHash),
  codes: (await tx.select().from(customerOtpCodes)).map((r) => r.codeHash),
  events: await tx.select().from(customerRateEvents),
}));

describe("purging spent customer security data", () => {
  it("deletes expired links and codes, and old limit records with the client addresses they hold", async () => {
    const shop = await seedShop("purge-1");
    await leftovers(shop, 3 * DAY, "old");
    await leftovers(shop, HOUR, "recent");

    const result = await purgeCustomerSecurityData();
    expect(result).toEqual({ tokens: 1, codes: 1, rateEvents: 1 });

    const left = await remaining(shop.tenantId);
    expect(left.tokens).toEqual(["recent"]);
    expect(left.codes).toEqual(["recent"]);
    // What the limits still need to count is kept; the older address is gone.
    expect(left.events.map((e) => e.targetHash)).toEqual(["recent"]);
  });

  it("keeps a link that has not expired yet, however old", async () => {
    const shop = await seedShop("purge-2");
    await withTenant(shop.tenantId, (tx) => tx.insert(customerTokens).values({
      ...shop, purpose: "email_verification", tokenHash: "live",
      createdAt: new Date(Date.now() - 5 * DAY), expiresAt: new Date(Date.now() + HOUR),
    }));
    await purgeCustomerSecurityData();
    expect((await remaining(shop.tenantId)).tokens).toEqual(["live"]);
  });

  it("works store by store, and leaves one summary in each store's audit trail only when it removed something", async () => {
    const busy = await seedShop("purge-3");
    const quiet = await seedShop("purge-3b");
    await leftovers(busy, 3 * DAY, "old");

    expect(await purgeCustomerSecurityData()).toEqual({ tokens: 1, codes: 1, rateEvents: 1 });
    const trail = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    const [summary] = await trail(busy.tenantId);
    expect(summary).toMatchObject({
      action: "customer.security_data_purged", actorType: "system", metadata: { tokens: 1, codes: 1, rateEvents: 1 },
    });
    expect(await trail(quiet.tenantId)).toHaveLength(0);
    // A second run finds nothing and says nothing.
    expect(await purgeCustomerSecurityData()).toEqual({ tokens: 0, codes: 0, rateEvents: 0 });
    expect(await trail(busy.tenantId)).toHaveLength(1);
  });
});
