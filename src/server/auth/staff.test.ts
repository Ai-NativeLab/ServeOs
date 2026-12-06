import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users, sessions, roles, userRoles } from "./schema";
import { createSession } from "./session";
import { createStaff, listStaff, setStaffRole, deactivateStaff } from "./staff";
import { StaffContactTakenError } from "./errors";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { QuotaExceededError } from "@/server/entitlements";

// Staff are a plan-limited resource (issue #217), so every tenant here needs a
// plan. Starter allows ten, which none of the non-quota tests approach.
async function makeTenant(slug: string, planKey = "pro") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, planKey);
  return t;
}

describe("staff management", () => {
  it("creates a staff member with a tenant-scoped role", async () => {
    const t = await makeTenant("staff-create");
    const user = await createStaff(t.id, { name: "Nour", email: "nour@roma.com", password: "pass1234", roleKey: "manager" });
    const staff = await listStaff(t.id);
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({ id: user.id, name: "Nour", roleKey: "manager", status: "active" });
  });

  it("rejects a duplicate email within the same tenant", async () => {
    const t = await makeTenant("staff-dup");
    await createStaff(t.id, { name: "Nour", email: "dup@roma.com", password: "pass1234", roleKey: "staff" });
    await expect(
      createStaff(t.id, { name: "Karim", email: "dup@roma.com", password: "pass1234", roleKey: "staff" }),
    ).rejects.toBeInstanceOf(StaffContactTakenError);
  });

  it("stores a new staff email lowercased and trimmed", async () => {
    const t = await makeTenant("staff-lower");
    const user = await createStaff(t.id, { name: "Sara", email: " Sara@Roma.COM ", password: "pass1234", roleKey: "staff" });
    expect(user.email).toBe("sara@roma.com");
  });

  it("rejects an email that differs from an existing one only by case", async () => {
    const t = await makeTenant("staff-dup-case");
    await createStaff(t.id, { name: "Nour", email: "nour@roma.com", password: "pass1234", roleKey: "staff" });
    await expect(
      createStaff(t.id, { name: "Nour Again", email: "Nour@Roma.com", password: "pass1234", roleKey: "staff" }),
    ).rejects.toBeInstanceOf(StaffContactTakenError);
  });

  it("rejects a duplicate phone even when a different email is also submitted", async () => {
    const t = await makeTenant("staff-dup-phone");
    await createStaff(t.id, { name: "Nour", phone: "01000000001", password: "pass1234", roleKey: "staff" });
    await expect(
      createStaff(t.id, { name: "Karim", email: "new@roma.com", phone: "01000000001", password: "pass1234", roleKey: "staff" }),
    ).rejects.toBeInstanceOf(StaffContactTakenError);
  });

  it("changes a staff member's role", async () => {
    const t = await makeTenant("staff-role");
    const user = await createStaff(t.id, { name: "Nour", email: "role@roma.com", password: "pass1234", roleKey: "staff" });
    await setStaffRole(t.id, user.id, "manager");
    const staff = await listStaff(t.id);
    expect(staff[0].roleKey).toBe("manager");
  });

  it("deactivates a staff member and clears their sessions", async () => {
    const t = await makeTenant("staff-deactivate");
    const user = await createStaff(t.id, { name: "Nour", email: "deact@roma.com", password: "pass1234", roleKey: "staff" });
    await createSession(user.id);
    await deactivateStaff(t.id, user.id);

    const [row] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
    expect(row.status).toBe("inactive");
    const remainingSessions = await db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(remainingSessions).toHaveLength(0);
  });

  it("excludes the owner from the staff list", async () => {
    const t = await makeTenant("staff-owner-excl");
    const [owner] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: "owner@roma.com", passwordHash: "x" }).returning();
    const [ownerRole] = await db.insert(roles).values({ tenantId: t.id, key: "owner", name: "Owner" }).returning();
    await db.insert(userRoles).values({ userId: owner.id, roleId: ownerRole.id });
    await createStaff(t.id, { name: "Nour", email: "staffmember@roma.com", password: "pass1234", roleKey: "staff" });

    const staff = await listStaff(t.id);
    expect(staff).toHaveLength(1);
    expect(staff[0].name).toBe("Nour");
  });

  // Free allows two staff besides the owner.
  it("refuses a staff member beyond the plan's staff limit", async () => {
    const t = await makeTenant("staff-quota", "basic");
    await createStaff(t.id, { name: "One", email: "one@quota.test", password: "pass1234", roleKey: "staff" });
    await createStaff(t.id, { name: "Two", email: "two@quota.test", password: "pass1234", roleKey: "staff" });
    const refused = createStaff(t.id, { name: "Three", email: "three@quota.test", password: "pass1234", roleKey: "staff" });
    await expect(refused).rejects.toBeInstanceOf(QuotaExceededError);
    await expect(refused).rejects.toMatchObject({ resource: "staff", limit: 2 });
    expect(await listStaff(t.id)).toHaveLength(2);
  });

  it("does not count a deactivated staff member against the limit", async () => {
    const t = await makeTenant("staff-quota-freed", "basic");
    const one = await createStaff(t.id, { name: "One", email: "one@freed.test", password: "pass1234", roleKey: "staff" });
    await createStaff(t.id, { name: "Two", email: "two@freed.test", password: "pass1234", roleKey: "staff" });
    await deactivateStaff(t.id, one.id);
    await expect(createStaff(t.id, { name: "Three", email: "three@freed.test", password: "pass1234", roleKey: "staff" }))
      .resolves.toMatchObject({ name: "Three" });
  });
});
