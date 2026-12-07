import { and, eq, ne, or } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { users, roles, userRoles, sessions, type User } from "./schema";
import { hashPassword } from "./password";
import { emailMatches, normalizeEmail } from "./email";
import { StaffContactTakenError, StaffRoleError } from "./errors";
import { getOrCreateRole } from "./roles";
import { tenants } from "@/server/tenancy/schema";
import { getCapabilities, requireCapability, type VerticalId } from "@/server/verticals";
import { can, ROLE_PERMISSIONS, type RoleKey } from "@/server/rbac";

export type StaffRoleKey = "manager" | "staff" | "pharmacist";
/** The name a role is created under and shown as on the staff screen. */
export const STAFF_ROLE_LABELS: Record<StaffRoleKey, string> = {
  manager: "Manager", staff: "Staff", pharmacist: "Pharmacist",
};
export type StaffMember = {
  id: string; name: string; email: string | null; phone: string | null; status: string; roleKey: StaffRoleKey;
};
export type CreateStaffInput = { name: string; email?: string; phone?: string; password: string; roleKey: StaffRoleKey };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Who is making a staff change. Dashboard actions always pass it, from the
 * signed-in session, and the rules below are enforced against it. It is
 * omitted only where no person is acting — seeding and tests — and then there
 * is nobody whose permissions could be exceeded.
 */
export type StaffActor = { userId: string; roleKeys: RoleKey[] };

/**
 * Reads a posted role. An unrecognised one is REFUSED: it used to fall back to
 * `staff`, so a mistyped or tampered form created an account under a role
 * nobody chose and reported success.
 */
export function parseStaffRoleKey(raw: unknown): StaffRoleKey {
  if (typeof raw === "string" && Object.hasOwn(STAFF_ROLE_LABELS, raw)) return raw as StaffRoleKey;
  throw new StaffRoleError("unknown_role");
}

/**
 * The roles an owner or manager may hand out, in the order the staff screen
 * lists them. A pharmacist exists to sign off prescriptions, so the role is
 * only on offer where the vertical gates orders on that review.
 */
export function assignableStaffRoles(vertical: VerticalId): StaffRoleKey[] {
  return getCapabilities(vertical).pharmacistReview ? ["manager", "staff", "pharmacist"] : ["manager", "staff"];
}

/**
 * Roles only the owner hands out. A pharmacist's sign-off is a licensed,
 * compliance-recorded act, so who holds it is the owner's decision — even for
 * someone who happens to hold every permission the role carries (a manager who
 * is also a pharmacist would otherwise pass the rule below).
 */
const OWNER_ONLY_ROLES: ReadonlySet<StaffRoleKey> = new Set(["pharmacist"]);

/** True when every permission the role carries is one the granter already holds. */
function holdsEverything(granterRoleKeys: RoleKey[], role: StaffRoleKey): boolean {
  return ROLE_PERMISSIONS[role].every((permission) => can(granterRoleKeys, permission));
}

function mayGrant(granterRoleKeys: RoleKey[], role: StaffRoleKey): boolean {
  if (OWNER_ONLY_ROLES.has(role) && !granterRoleKeys.includes("owner")) return false;
  return holdsEverything(granterRoleKeys, role);
}

/**
 * Nobody may grant a role holding permissions they do not hold themselves.
 *
 * Without this, `staff:invite` is every permission in disguise: a manager, who
 * does not hold `rx:review`, could create a pharmacist with a password of their
 * own choosing and sign in as one. The pharmacist role is additionally the
 * owner's alone (OWNER_ONLY_ROLES), whatever else the granter holds.
 */
function assertMayGrant(actor: StaffActor | undefined, role: StaffRoleKey): void {
  if (!actor) return;
  if (!holdsEverything(actor.roleKeys, role)) throw new StaffRoleError("role_exceeds_granter", STAFF_ROLE_LABELS[role]);
  if (!mayGrant(actor.roleKeys, role)) throw new StaffRoleError("owner_only_role", STAFF_ROLE_LABELS[role]);
}

/** The roles this person may hand out in this vertical: what the staff screen offers them. */
export function grantableStaffRoles(vertical: VerticalId, granterRoleKeys: RoleKey[]): StaffRoleKey[] {
  return assignableStaffRoles(vertical).filter((role) => mayGrant(granterRoleKeys, role));
}

/**
 * Enforces the same rule in the service, because the dashboard dropdown is not
 * a boundary: a hand-built form post would otherwise mint a pharmacist in a
 * restaurant.
 */
async function assertRoleAssignable(tx: Tx, tenantId: string, key: StaffRoleKey): Promise<void> {
  if (key !== "pharmacist") return;
  const [tenant] = await tx.select({ vertical: tenants.vertical }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw new Error("Tenant not found");
  requireCapability(tenant.vertical as VerticalId, "pharmacistReview");
}

async function getOrCreateTenantRole(tx: Tx, tenantId: string, key: StaffRoleKey): Promise<{ id: string }> {
  await assertRoleAssignable(tx, tenantId, key);
  return getOrCreateRole(tx, tenantId, key, STAFF_ROLE_LABELS[key]);
}

export async function listStaff(tenantId: string): Promise<StaffMember[]> {
  const rows = await db
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(users.tenantId, tenantId), ne(roles.key, "owner")));
  return rows.map((r) => ({
    id: r.user.id, name: r.user.name, email: r.user.email, phone: r.user.phone,
    status: r.user.status, roleKey: r.roleKey as StaffRoleKey,
  }));
}

export async function createStaff(
  tenantId: string, input: CreateStaffInput, audit?: AuditActorInput, actor?: StaffActor,
): Promise<User> {
  assertMayGrant(actor, input.roleKey);
  const email = input.email ? normalizeEmail(input.email) || null : null;
  const phone = input.phone?.trim() || null;
  if (!email && !phone) throw new Error("Staff member needs an email or phone");

  const contactConditions = [
    email ? emailMatches(users.email, email) : null,
    phone ? eq(users.phone, phone) : null,
  ].filter((c): c is NonNullable<typeof c> => c !== null);

  // withTenant (not db.transaction): control tables have no RLS, so the writes
  // are unaffected, and the audit insert now has app.tenant_id.
  return withTenant(tenantId, async (tx) => {
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), or(...contactConditions)))
      .limit(1);
    if (existing) throw new StaffContactTakenError(email ?? phone!);

    const passwordHash = await hashPassword(input.password);
    const role = await getOrCreateTenantRole(tx, tenantId, input.roleKey);

    const [user] = await tx.insert(users).values({ tenantId, name: input.name, email, phone, passwordHash }).returning();
    await tx.insert(userRoles).values({ userId: user.id, roleId: role.id });
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "staff.invited", entityType: "staff", entityId: user.id,
        summary: `Staff "${input.name}" invited as ${input.roleKey}`,
        metadata: { roleKey: input.roleKey, actorRoleKey: audit?.roleKey ?? null }, actorType: audit?.actorType },
      tx,
    );
    return user;
  });
}

export async function setStaffRole(
  tenantId: string, userId: string, roleKey: StaffRoleKey, audit?: AuditActorInput, actor?: StaffActor,
): Promise<void> {
  assertMayGrant(actor, roleKey);
  // Changing your own role is how a manager would shed the restrictions of the
  // role they hold, or lock themselves out by accident.
  if (actor?.userId === userId) throw new StaffRoleError("own_role");

  await withTenant(tenantId, async (tx) => {
    const [target] = await tx.select().from(users).where(and(eq(users.id, userId), eq(users.tenantId, tenantId))).limit(1);
    if (!target) throw new Error("Staff member not found");
    const held = await tx.select({ key: roles.key })
      .from(userRoles).innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(eq(userRoles.userId, userId));
    // The owner is not listed on the staff screen, but this is reachable with
    // any user id. Demoting the owner here would leave the tenant with nobody
    // who can manage billing or appoint a pharmacist.
    if (held.some((r) => r.key === "owner")) throw new StaffRoleError("owner_role_fixed");
    const before = held[0]?.key ?? null;
    // Nothing to change: no rows rewritten, and no audit event claiming a
    // change that did not happen.
    if (held.length === 1 && before === roleKey) return;

    const role = await getOrCreateTenantRole(tx, tenantId, roleKey);
    await tx.delete(userRoles).where(eq(userRoles.userId, userId));
    await tx.insert(userRoles).values({ userId, roleId: role.id });
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "staff.role_changed", entityType: "staff", entityId: userId,
        summary: `Role ${before ?? "?"} → ${roleKey}`,
        metadata: { before, after: roleKey, actorRoleKey: audit?.roleKey ?? null }, actorType: audit?.actorType },
      tx,
    );
  });
}

export async function deactivateStaff(tenantId: string, userId: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [target] = await tx
      .update(users)
      .set({ status: "inactive" })
      .where(and(eq(users.id, userId), eq(users.tenantId, tenantId)))
      .returning({ id: users.id });
    if (!target) throw new Error("Staff member not found");
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "staff.deactivated", entityType: "staff", entityId: userId,
        summary: `Staff deactivated`, metadata: { sessionsRevoked: true, actorRoleKey: audit?.roleKey ?? null }, actorType: audit?.actorType },
      tx,
    );
  });
}
