import { describe, it, expect, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles } from "@/server/auth/schema";
import { loadUserRoleKeys } from "@/server/auth/current-user";
import { listStaff } from "@/server/auth/staff";
import { auditEvents } from "@/server/audit/schema";
import { registerCustomer } from "@/server/customers/service";
import { submitPrescription } from "@/server/prescriptions/service";
import { prescriptions } from "@/server/prescriptions/schema";
import type { VerticalId } from "@/server/verticals";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { createStaffAction, setStaffRoleAction } from "./actions";
import { reviewPrescriptionAction } from "../../prescriptions/actions";

// The session is the only thing faked: who is signed in. Role keys are read
// back from the database, and the permission gates run for real, so an
// appointment that did not actually grant rx:review fails here.
let signedIn: DashboardContext | null = null;

vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!signedIn) throw new Error("No signed-in user set");
    return signedIn;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

async function signIn(userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, user.tenantId!)).limit(1);
  signedIn = { user, tenantId: tenant.id, tenant, roleKeys: await loadUserRoleKeys(user.id) };
}

async function seedTenantWithOwner(slug: string, vertical: VerticalId) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical }).returning();
  const [owner] = await db.insert(users).values({
    tenantId: t.id, name: "Owner", email: `owner-${slug}@x.com`, status: "active",
  }).returning();
  const [ownerRole] = await db.insert(roles).values({ tenantId: t.id, key: "owner", name: "Owner" }).returning();
  await db.insert(userRoles).values({ userId: owner.id, roleId: ownerRole.id });
  return { tenantId: t.id, ownerId: owner.id };
}

const staffForm = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
};

const eventsFor = (tenantId: string, action: string) =>
  withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));

describe("staff settings — appointing a pharmacist", () => {
  it("a pharmacy owner adds a pharmacist, and the appointment is audited against the owner", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-1", "pharmacy");
    await signIn(ownerId);

    const result = await createStaffAction(staffForm({
      name: "Dr Hana", email: "hana@seha.com", password: "pass1234", roleKey: "pharmacist",
    }));

    expect(result).toBeUndefined();
    expect(await listStaff(tenantId)).toMatchObject([{ name: "Dr Hana", roleKey: "pharmacist" }]);
    const [invited] = await eventsFor(tenantId, "staff.invited");
    expect(invited.actorUserId).toBe(ownerId);
    expect(invited.metadata).toMatchObject({ roleKey: "pharmacist", actorRoleKey: "owner" });
  });

  it("tells a restaurant owner the role is not available instead of crashing, and creates nobody", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-2", "restaurant");
    await signIn(ownerId);

    const result = await createStaffAction(staffForm({
      name: "Dr Hana", email: "hana@roma.com", password: "pass1234", roleKey: "pharmacist",
    }));

    expect(result).toEqual({ error: "This feature is not available for your business type" });
    expect(await listStaff(tenantId)).toHaveLength(0);
    expect(await eventsFor(tenantId, "staff.invited")).toHaveLength(0);
  });

  it("an owner promotes a staff member to pharmacist from the role form, audited before and after", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-3", "pharmacy");
    await signIn(ownerId);
    await createStaffAction(staffForm({ name: "Omar", email: "omar@seha.com", password: "pass1234", roleKey: "staff" }));
    const [omar] = await listStaff(tenantId);

    const result = await setStaffRoleAction(omar.id, staffForm({ roleKey: "pharmacist" }));

    expect(result).toBeUndefined();
    expect(await listStaff(tenantId)).toMatchObject([{ id: omar.id, roleKey: "pharmacist" }]);
    const [changed] = await eventsFor(tenantId, "staff.role_changed");
    expect(changed.actorUserId).toBe(ownerId);
    expect(changed.entityId).toBe(omar.id);
    expect(changed.metadata).toMatchObject({ before: "staff", after: "pharmacist" });
  });

  it("the appointed pharmacist releases a waiting prescription; a plain staff member is turned away", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-4", "pharmacy");
    const patient = await registerCustomer(tenantId, { name: "Patient", email: "patient@x.com", password: "secret123" });
    const rx = await submitPrescription(tenantId, patient.id, "rx/1/script.jpg");
    await signIn(ownerId);
    await createStaffAction(staffForm({ name: "Dr Hana", email: "hana@seha.com", password: "pass1234", roleKey: "pharmacist" }));
    await createStaffAction(staffForm({ name: "Omar", email: "omar@seha.com", password: "pass1234", roleKey: "staff" }));
    const staff = await listStaff(tenantId);
    const hana = staff.find((s) => s.name === "Dr Hana")!;
    const omar = staff.find((s) => s.name === "Omar")!;
    const review = staffForm({ prescriptionId: rx.id, approved: "true" });
    const statusOf = async () => (await withTenant(tenantId, (tx) =>
      tx.select().from(prescriptions).where(eq(prescriptions.id, rx.id))))[0];

    // The permission gate redirects to the denial screen rather than throwing a
    // typed error, so the refusal surfaces as Next's redirect signal.
    await signIn(omar.id);
    await expect(reviewPrescriptionAction(undefined, review)).rejects.toMatchObject({
      digest: expect.stringContaining("/dashboard/denied?permission=rx%3Areview"),
    });
    expect((await statusOf()).status).toBe("pending");

    await signIn(hana.id);
    expect(await reviewPrescriptionAction(undefined, review)).toEqual({});
    expect(await statusOf()).toMatchObject({ status: "approved", reviewedByUserId: hana.id });
  });

  it("a manager cannot mint or promote a pharmacist from the staff screen", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-5", "pharmacy");
    await signIn(ownerId);
    await createStaffAction(staffForm({ name: "Mona", email: "mona@seha.com", password: "pass1234", roleKey: "manager" }));
    await createStaffAction(staffForm({ name: "Omar", email: "omar@seha.com", password: "pass1234", roleKey: "staff" }));
    const staff = await listStaff(tenantId);
    const mona = staff.find((s) => s.name === "Mona")!;
    const omar = staff.find((s) => s.name === "Omar")!;
    const refusal = { error: "You can't assign the Pharmacist role: it carries permissions you don't hold yourself. Ask the account owner." };

    await signIn(mona.id);
    // A pharmacist account with a password the manager chose would be rx:review by another name.
    expect(await createStaffAction(staffForm({
      name: "Shadow", email: "shadow@seha.com", password: "manager-knows-this", roleKey: "pharmacist",
    }))).toEqual(refusal);
    expect(await setStaffRoleAction(omar.id, staffForm({ roleKey: "pharmacist" }))).toEqual(refusal);
    expect(await setStaffRoleAction(mona.id, staffForm({ roleKey: "staff" }))).toEqual({ error: "You can't change your own role." });
    expect(await setStaffRoleAction(ownerId, staffForm({ roleKey: "staff" }))).toEqual({ error: "The owner's role can't be changed." });

    expect((await listStaff(tenantId)).map((s) => [s.name, s.roleKey]).sort()).toEqual([["Mona", "manager"], ["Omar", "staff"]]);
    expect(await loadUserRoleKeys(ownerId)).toEqual(["owner"]);
    expect(await eventsFor(tenantId, "staff.role_changed")).toHaveLength(0);
  });

  it("refuses a role it does not recognise rather than creating a staff account under it", async () => {
    const { tenantId, ownerId } = await seedTenantWithOwner("staff-act-rx-6", "pharmacy");
    await signIn(ownerId);

    const result = await createStaffAction(staffForm({ name: "Typo", email: "typo@seha.com", password: "pass1234", roleKey: "pharmasist" }));

    expect(result).toEqual({ error: "Choose a role from the list." });
    expect(await listStaff(tenantId)).toHaveLength(0);
  });
});
