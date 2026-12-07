import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { CheckoutFieldConfigError } from "@/lib/checkout-fields";
import { checkoutFields } from "./schema";
import { getCheckoutFields, saveCheckoutField, moveCheckoutField } from "./service";

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function tenant(slug: string, country = "EG") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country }).returning();
  return t;
}
async function actions(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
  return rows.map((r) => r.action);
}
const activeKeys = async (tenantId: string) => (await getCheckoutFields(tenantId)).filter((f) => f.active).map((f) => f.key);

describe("checkout_fields RLS", () => {
  it("is invisible outside its tenant and fails closed without one", async () => {
    const a = await tenant("cf-a");
    const b = await tenant("cf-b");
    await withTenant(a.id, (tx) => tx.insert(checkoutFields).values({ tenantId: a.id, key: "phone2", active: true }));
    expect(await withTenant(a.id, (tx) => tx.select().from(checkoutFields))).toHaveLength(1);
    expect(await withTenant(b.id, (tx) => tx.select().from(checkoutFields))).toHaveLength(0);
    expect(await db.select().from(checkoutFields)).toHaveLength(0);
    await expect(withTenant(b.id, (tx) => tx.insert(checkoutFields).values({ tenantId: a.id, key: "email" }))).rejects.toThrow();
  });
});

describe("checkout field registry", () => {
  it("serves the defaults to a store that never configured its checkout", async () => {
    const t = await tenant("cf-defaults");
    expect(await activeKeys(t.id)).toEqual(["name", "phone", "notes"]);
  });

  it("adds a required second phone and moves it above the notes, auditing both", async () => {
    const t = await tenant("cf-phone2");
    await saveCheckoutField(t.id, { key: "phone2", active: true, required: true, labelEn: "Other number" }, audit);
    expect(await activeKeys(t.id)).toEqual(["name", "phone", "notes", "phone2"]);
    await moveCheckoutField(t.id, "phone2", "up", audit);
    const fields = (await getCheckoutFields(t.id)).filter((f) => f.active);
    expect(fields.map((f) => f.key)).toEqual(["name", "phone", "phone2", "notes"]);
    expect(fields.find((f) => f.key === "phone2")).toMatchObject({ required: true, labelEn: "Other number" });
    expect((await actions(t.id)).sort()).toEqual(["checkout_config.reordered", "checkout_config.updated"]);
  });

  it("keeps a field's position when it is edited", async () => {
    const t = await tenant("cf-keep");
    await moveCheckoutField(t.id, "notes", "up", audit);
    await saveCheckoutField(t.id, { key: "notes", active: true, required: true }, audit);
    expect(await activeKeys(t.id)).toEqual(["name", "notes", "phone"]);
  });

  it("moving the first field up changes nothing and records nothing", async () => {
    const t = await tenant("cf-edge");
    await moveCheckoutField(t.id, "name", "up", audit);
    expect(await actions(t.id)).toEqual([]);
  });

  it("refuses to switch the phone off and writes nothing", async () => {
    const t = await tenant("cf-refuse");
    await expect(saveCheckoutField(t.id, { key: "phone", active: false, required: false }, audit)).rejects.toBeInstanceOf(CheckoutFieldConfigError);
    expect(await withTenant(t.id, (tx) => tx.select().from(checkoutFields))).toHaveLength(0);
    expect(await actions(t.id)).toEqual([]);
  });

  it("stores the merchant's tax-receipt designation on the email field, keeps it across a move, and audits it", async () => {
    const t = await tenant("cf-receipt");
    await saveCheckoutField(t.id, { key: "email", active: true, receiptEmail: true }, audit);
    await moveCheckoutField(t.id, "email", "up", audit);
    expect((await getCheckoutFields(t.id)).find((f) => f.key === "email")?.receiptEmail).toBe(true);
    await saveCheckoutField(t.id, { key: "email", active: true, labelEn: "Gift recipient's email" }, audit);
    expect((await getCheckoutFields(t.id)).find((f) => f.key === "email")?.receiptEmail).toBe(false);
    const rows = await withTenant(t.id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, t.id)));
    expect(rows.filter((r) => r.action === "checkout_config.updated").map((r) => (r.metadata as { receiptEmail?: boolean }).receiptEmail)).toEqual([true, false]);
  });

  it("offers the national address to a Saudi store", async () => {
    const t = await tenant("cf-sa", "SA");
    await saveCheckoutField(t.id, { key: "national_address", active: true, required: true }, audit);
    expect(await activeKeys(t.id)).toContain("national_address");
  });
});
