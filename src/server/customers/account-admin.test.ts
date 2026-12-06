import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import type { AuditActorInput } from "@/server/audit/service";
import { customers } from "./schema";
import {
  registerCustomer, authenticateCustomer, CustomerAuthError,
  createCustomerSession, validateCustomerSession,
  setCustomerStatus, updateCustomerProfile,
} from "./service";

const fp = () => ({ deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null });

async function seedShop(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `${slug}@owner.test`, status: "active" }).returning();
  const staff: AuditActorInput = { actorUserId: u.id, actorType: "user", roleKey: "owner", fingerprint: fp() };
  return { tenantId: t.id, staff };
}

const audits = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
const reload = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(customers).where(eq(customers.id, id)))[0]);

describe("disabling and enabling a customer from the dashboard", () => {
  it("a disabled customer is signed out everywhere and cannot sign back in", async () => {
    const { tenantId, staff } = await seedShop("adm-1");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const session = await createCustomerSession(tenantId, c.id);

    const updated = await setCustomerStatus(tenantId, c.id, "disabled", staff);
    expect(updated.status).toBe("disabled");
    expect(await validateCustomerSession(tenantId, session)).toBeNull();
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "secret-123")).rejects.toThrow(CustomerAuthError);
  });

  it("enabling lets the customer sign in again, without reviving old sessions", async () => {
    const { tenantId, staff } = await seedShop("adm-2");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const before = await createCustomerSession(tenantId, c.id);
    await setCustomerStatus(tenantId, c.id, "disabled", staff);
    await setCustomerStatus(tenantId, c.id, "active", staff);

    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "secret-123")).resolves.toBeDefined();
    expect(await validateCustomerSession(tenantId, before)).toBeNull();
  });

  it("is recorded in the audit trail under the staff member who did it", async () => {
    const { tenantId, staff } = await seedShop("adm-3");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    await setCustomerStatus(tenantId, c.id, "disabled", staff);
    await setCustomerStatus(tenantId, c.id, "active", staff);

    const mine = (await audits(tenantId)).filter((a) => a.action === "customer.disabled" || a.action === "customer.enabled");
    expect(mine.map((a) => a.action)).toEqual(["customer.disabled", "customer.enabled"]);
    expect(mine.every((a) => a.actorType === "user" && a.actorUserId === staff.actorUserId && a.entityId === c.id)).toBe(true);
  });

  it("does nothing, and records nothing, when the customer is already in that state", async () => {
    const { tenantId, staff } = await seedShop("adm-4");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const session = await createCustomerSession(tenantId, c.id);
    await setCustomerStatus(tenantId, c.id, "active", staff);
    expect(await validateCustomerSession(tenantId, session)).not.toBeNull();
    expect((await audits(tenantId)).some((a) => a.action === "customer.enabled")).toBe(false);
  });

  it("cannot reach a customer of another shop", async () => {
    const a = await seedShop("adm-5");
    const b = await seedShop("adm-5b");
    const c = await registerCustomer(a.tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    await expect(setCustomerStatus(b.tenantId, c.id, "disabled", b.staff)).rejects.toThrow(/not found/i);
    expect((await reload(a.tenantId, c.id)).status).toBe("active");
  });
});

describe("a customer updating their own profile", () => {
  it("saves the new details", async () => {
    const { tenantId } = await seedShop("prof-1");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    const updated = await updateCustomerProfile(tenantId, c.id, { name: "Ahmed Ali", phone: "01012345678", defaultAddressText: "12 Nile St" });
    expect(updated).toMatchObject({ name: "Ahmed Ali", phone: "01012345678", defaultAddressText: "12 Nile St" });
  });

  it("un-verifies the phone when the number changes, but not when only its spelling does", async () => {
    const { tenantId } = await seedShop("prof-2");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: "01012345678" });
    await withTenant(tenantId, (tx) => tx.update(customers)
      .set({ phoneVerifiedAt: new Date(), phoneConfirmedAt: new Date() }).where(eq(customers.id, c.id)));

    const respelled = await updateCustomerProfile(tenantId, c.id, { name: "Ahmed", phone: "+20 101 234 5678", defaultAddressText: null });
    expect(respelled.phoneVerifiedAt).toBeInstanceOf(Date);
    expect(respelled.phoneConfirmedAt).toBeInstanceOf(Date);

    // Neither kind of proof carries over to a different number.
    const changed = await updateCustomerProfile(tenantId, c.id, { name: "Ahmed", phone: "01199999999", defaultAddressText: null });
    expect(changed.phoneVerifiedAt).toBeNull();
    expect(changed.phoneConfirmedAt).toBeNull();
  });

  it("is audited by field name, never by value", async () => {
    const { tenantId } = await seedShop("prof-3");
    const c = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    await updateCustomerProfile(tenantId, c.id, { name: "Ahmed", phone: "01012345678", defaultAddressText: "12 Nile St" });
    const [event] = (await audits(tenantId)).filter((a) => a.action === "customer.profile_updated");
    expect(event.actorType).toBe("customer");
    expect(event.metadata).toEqual({ fields: ["phone", "defaultAddressText"] });
    expect(JSON.stringify(event)).not.toContain("01012345678");
    expect(JSON.stringify(event)).not.toContain("Nile");
  });
});
