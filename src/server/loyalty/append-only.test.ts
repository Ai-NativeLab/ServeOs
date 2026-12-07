import { describe, it, expect } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { adjustLoyaltyBalance } from "./service";
import { loyaltyClaims, loyaltyLedger, loyaltyWallets } from "./schema";
import { seedLoyaltyStore } from "./test-support";

/**
 * The loyalty tables are the record of customers' money (spec §3). Review #2:
 * the ledger refused UPDATE only — DELETE and TRUNCATE went straight through.
 */

const PHONE = "01012345678";

async function withBalance() {
  const s = await seedLoyaltyStore("append-only");
  await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 40, reason: "x" });
  await withTenant(s.tenantId, async (tx) => {
    const [w] = await tx.select().from(loyaltyWallets);
    await tx.insert(loyaltyClaims).values({ tenantId: s.tenantId, walletId: w.id, deviceId: crypto.randomUUID(), creditAmount: "1.00" });
  });
  return s;
}

/** The trigger's RAISE lands on the DrizzleQueryError's `cause`; read the whole chain. */
async function expectRefused(run: () => Promise<unknown>, table: string) {
  const err = await run().then(() => null, (e: unknown) => e);
  expect(err, "expected the append-only trigger to refuse the write").not.toBeNull();
  let chain = "";
  for (let cur: unknown = err; cur; cur = (cur as { cause?: unknown }).cause) chain += ` ${String((cur as { message?: unknown }).message ?? "")}`;
  expect(chain).toMatch(new RegExp(`${table} is append-only`));
}

describe("loyalty tables refuse DELETE and TRUNCATE (review #2)", () => {
  it("a ledger entry cannot be deleted", async () => {
    const s = await withBalance();
    await expectRefused(() => withTenant(s.tenantId, (tx) => tx.delete(loyaltyLedger)), "loyalty_ledger");
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(loyaltyLedger))).toHaveLength(1);
  });

  it("a wallet cannot be deleted (its cascade would take the ledger with it), nor a hold", async () => {
    const s = await withBalance();
    await expectRefused(() => withTenant(s.tenantId, (tx) => tx.delete(loyaltyWallets)), "loyalty_wallets");
    await expectRefused(() => withTenant(s.tenantId, (tx) => tx.delete(loyaltyClaims)), "loyalty_claims");
  });

  it("a wallet cannot be re-pointed at another handset", async () => {
    const s = await withBalance();
    await expectRefused(() => withTenant(s.tenantId, (tx) => tx.update(loyaltyWallets).set({ phoneKey: "1099999999" })), "loyalty_wallets");
  });

  it.each(["loyalty_ledger", "loyalty_wallets", "loyalty_claims"])("%s cannot be truncated", async (table) => {
    await withBalance();
    await expectRefused(() => db.execute(sql.raw(`TRUNCATE "${table}" CASCADE`)), table);
  });

  it("deleting a whole tenant still cascades through (offboarding, fixture cleanup)", async () => {
    const s = await withBalance();
    await db.delete(tenants).where(eq(tenants.id, s.tenantId));
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM loyalty_ledger`);
    expect(rows[0].n).toBe(0);
  });
});
