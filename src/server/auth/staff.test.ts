import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users, sessions, roles, userRoles } from "./schema";
import { createSession } from "./session";
import {
  createStaff, listStaff, setStaffRole, deactivateStaff, assignableStaffRoles, grantableStaffRoles,
  parseStaffRoleKey, type StaffActor,
} from "./staff";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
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

describe("who may hand out which role", () => {
  /** A pharmacy with an owner, a manager and a staff member, and each as an acting user. */
  async function pharmacyTeam(slug: string) {
    const t = await makeTenant(slug, "pharmacy");
    const [owner] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `owner@${slug}.com`, passwordHash: "x" }).returning();
    const [ownerRole] = await db.insert(roles).values({ tenantId: t.id, key: "owner", name: "Owner" }).returning();
    await db.insert(userRoles).values({ userId: owner.id, roleId: ownerRole.id });
    const manager = await createStaff(t.id, { name: "Mona", email: `mona@${slug}.com`, password: "pass1234", roleKey: "manager" });
    const staff = await createStaff(t.id, { name: "Omar", email: `omar@${slug}.com`, password: "pass1234", roleKey: "staff" });
    const asOwner: StaffActor = { userId: owner.id, roleKeys: ["owner"] };
    const asManager: StaffActor = { userId: manager.id, roleKeys: ["manager"] };
    return { tenantId: t.id, owner, manager, staff, asOwner, asManager };
  }
  const roleOf = async (tenantId: string, userId: string) => (await listStaff(tenantId)).find((s) => s.id === userId)?.roleKey;
  const events = (tenantId: string, action: string) =>
    withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));

  it("a manager cannot create a pharmacist: that would be a way to obtain rx:review, which a manager does not hold", async () => {
    const { tenantId, asManager } = await pharmacyTeam("grant-create");

    const attempt = createStaff(tenantId, {
      name: "Shadow", email: "shadow@x.com", password: "known-to-the-manager", roleKey: "pharmacist",
    }, undefined, asManager);

    await expect(attempt).rejects.toMatchObject({ code: "staff_role", reason: "role_exceeds_granter" });
    expect((await listStaff(tenantId)).map((s) => s.name).sort()).toEqual(["Mona", "Omar"]);
    expect((await events(tenantId, "staff.invited")).filter((e) => (e.metadata as { roleKey: string }).roleKey === "pharmacist")).toEqual([]);
  });

  it("a manager cannot promote anyone to pharmacist either, and the member keeps their role", async () => {
    const { tenantId, staff, asManager } = await pharmacyTeam("grant-promote");

    await expect(setStaffRole(tenantId, staff.id, "pharmacist", undefined, asManager))
      .rejects.toMatchObject({ code: "staff_role", reason: "role_exceeds_granter" });

    expect(await roleOf(tenantId, staff.id)).toBe("staff");
    expect(await events(tenantId, "staff.role_changed")).toEqual([]);
  });

  it("the owner appoints a pharmacist, and a manager still hands out the roles a manager's permissions cover", async () => {
    const { tenantId, staff, asOwner, asManager } = await pharmacyTeam("grant-allowed");

    await createStaff(tenantId, { name: "Hana", email: "hana@x.com", password: "pass1234", roleKey: "pharmacist" }, undefined, asOwner);
    await createStaff(tenantId, { name: "Nour", email: "nour@x.com", password: "pass1234", roleKey: "staff" }, undefined, asManager);
    await setStaffRole(tenantId, staff.id, "manager", undefined, asManager);

    const staffList = await listStaff(tenantId);
    expect(staffList.find((s) => s.name === "Hana")?.roleKey).toBe("pharmacist");
    expect(staffList.find((s) => s.name === "Nour")?.roleKey).toBe("staff");
    expect(await roleOf(tenantId, staff.id)).toBe("manager");
  });

  it("nobody grants a role holding permissions they lack, whatever the role", async () => {
    const { tenantId, staff } = await pharmacyTeam("grant-general");
    // Not a combination the dashboard offers today; the rule has to hold anyway.
    const asStaff: StaffActor = { userId: staff.id, roleKeys: ["staff"] };

    await expect(createStaff(tenantId, { name: "X", email: "x@x.com", password: "pass1234", roleKey: "manager" }, undefined, asStaff))
      .rejects.toMatchObject({ reason: "role_exceeds_granter" });
  });

  it("appointing a pharmacist is the owner's alone, even for someone who holds every permission the role carries", async () => {
    const { tenantId, manager, staff } = await pharmacyTeam("grant-owner-only");
    // A manager who is also a pharmacist holds rx:review and staff:invite, but is not the owner.
    const asManagerPharmacist: StaffActor = { userId: manager.id, roleKeys: ["manager", "pharmacist"] };

    await expect(createStaff(tenantId, { name: "Y", email: "y@x.com", password: "pass1234", roleKey: "pharmacist" }, undefined, asManagerPharmacist))
      .rejects.toMatchObject({ code: "staff_role", reason: "owner_only_role" });
    await expect(setStaffRole(tenantId, staff.id, "pharmacist", undefined, asManagerPharmacist))
      .rejects.toMatchObject({ code: "staff_role", reason: "owner_only_role" });

    expect(await roleOf(tenantId, staff.id)).toBe("staff");
    expect(grantableStaffRoles("pharmacy", ["manager", "pharmacist"])).toEqual(["manager", "staff"]);
  });

  it("offers each person only the roles they may grant", () => {
    expect(grantableStaffRoles("pharmacy", ["owner"])).toEqual(["manager", "staff", "pharmacist"]);
    expect(grantableStaffRoles("pharmacy", ["manager"])).toEqual(["manager", "staff"]);
    expect(grantableStaffRoles("restaurant", ["owner"])).toEqual(["manager", "staff"]);
    expect(grantableStaffRoles("pharmacy", ["staff"])).toEqual(["staff"]);
  });

  it("refuses to change the owner's role", async () => {
    const { tenantId, owner, asManager } = await pharmacyTeam("grant-owner-fixed");

    await expect(setStaffRole(tenantId, owner.id, "staff", undefined, asManager))
      .rejects.toMatchObject({ code: "staff_role", reason: "owner_role_fixed" });
    // Even with nobody named as acting: the owner is not demoted through this door.
    await expect(setStaffRole(tenantId, owner.id, "manager")).rejects.toMatchObject({ reason: "owner_role_fixed" });

    expect(await loadUserRoleKeys(owner.id)).toEqual(["owner"]);
  });

  it("refuses to let someone change their own role", async () => {
    const { tenantId, manager, asManager } = await pharmacyTeam("grant-own-role");

    await expect(setStaffRole(tenantId, manager.id, "staff", undefined, asManager))
      .rejects.toMatchObject({ code: "staff_role", reason: "own_role" });

    expect(await roleOf(tenantId, manager.id)).toBe("manager");
  });

  it("writes no audit event when the role is already the one asked for", async () => {
    const { tenantId, staff, asOwner } = await pharmacyTeam("grant-noop");

    await setStaffRole(tenantId, staff.id, "staff", undefined, asOwner);

    expect(await events(tenantId, "staff.role_changed")).toEqual([]);
    expect(await roleOf(tenantId, staff.id)).toBe("staff");
  });

  it("rejects a posted role it does not recognise instead of quietly making it staff", () => {
    expect(parseStaffRoleKey("manager")).toBe("manager");
    expect(parseStaffRoleKey("pharmacist")).toBe("pharmacist");
    for (const bad of ["owner", "super_admin", "admin", "", null, undefined, 3, "constructor"]) {
      expect(() => parseStaffRoleKey(bad), String(bad)).toThrow(expect.objectContaining({ code: "staff_role", reason: "unknown_role" }));
    }
  });
});
