import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users, sessions, roles, userRoles } from "./schema";
import { createSession } from "./session";
import { createStaff, listStaff, setStaffRole, deactivateStaff, assignableStaffRoles } from "./staff";
import { StaffContactTakenError } from "./errors";
import { loadUserRoleKeys } from "./current-user";
import { can } from "@/server/rbac/authorize";
import { CapabilityNotEnabledError } from "@/server/verticals";
import type { VerticalId } from "@/server/verticals";

async function makeTenant(slug: string, vertical: VerticalId = "restaurant") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical }).returning();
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

  it("refuses to appoint a pharmacist where the vertical has no pharmacist review", async () => {
    const t = await makeTenant("staff-rx-restaurant", "restaurant");
    await expect(
      createStaff(t.id, { name: "Hana", email: "hana@roma.com", password: "pass1234", roleKey: "pharmacist" }),
    ).rejects.toBeInstanceOf(CapabilityNotEnabledError);
    expect(await listStaff(t.id)).toHaveLength(0);
  });

  it("appoints a pharmacist in a pharmacy, under a role named for what it is, holding rx:review", async () => {
    const t = await makeTenant("staff-rx-pharmacy", "pharmacy");
    const user = await createStaff(t.id, { name: "Hana", email: "hana@seha.com", password: "pass1234", roleKey: "pharmacist" });

    expect(await listStaff(t.id)).toMatchObject([{ id: user.id, roleKey: "pharmacist" }]);
    const [role] = await db.select().from(roles).where(eq(roles.tenantId, t.id));
    expect(role).toMatchObject({ key: "pharmacist", name: "Pharmacist" });

    const roleKeys = await loadUserRoleKeys(user.id);
    expect(can(roleKeys, "rx:review")).toBe(true);
    // Nothing administrative rides along with the appointment.
    expect(can(roleKeys, "staff:invite")).toBe(false);
    expect(can(roleKeys, "inventory:manage")).toBe(false);
  });

  it("offers the pharmacist role only to verticals that review prescriptions", () => {
    expect(assignableStaffRoles("pharmacy")).toEqual(["manager", "staff", "pharmacist"]);
    for (const vertical of ["restaurant", "retail", "timber"] as const) {
      expect(assignableStaffRoles(vertical), vertical).toEqual(["manager", "staff"]);
    }
  });

  it("leaves a staff member's role untouched when a pharmacist promotion is refused", async () => {
    const t = await makeTenant("staff-rx-promote-refused", "retail");
    const user = await createStaff(t.id, { name: "Omar", email: "omar@shop.com", password: "pass1234", roleKey: "staff" });
    await expect(setStaffRole(t.id, user.id, "pharmacist")).rejects.toBeInstanceOf(CapabilityNotEnabledError);
    expect(await listStaff(t.id)).toMatchObject([{ id: user.id, roleKey: "staff" }]);
  });
});
