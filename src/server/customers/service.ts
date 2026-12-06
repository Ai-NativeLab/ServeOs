import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { phoneKey } from "@/lib/phone";
import { isUuid } from "@/lib/uuid";
import { hashPassword, verifyPassword } from "@/server/auth/password";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { RATE_RULES } from "./limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "./rate-limits";
import { customers, customerSessions, type Customer } from "./schema";
import { customerAudit, type RequestOrigin } from "./self-audit";

/** One generic message for every auth failure — no account-existence oracle. */
export class CustomerAuthError extends Error {
  constructor(message = "Invalid email or password") { super(message); }
}

/**
 * Sign-in is paused for this address or this client after too many wrong
 * passwords. Raised BEFORE the password is looked at, for addresses with and
 * without an account alike — so the pause itself says nothing about whether
 * an account exists, and guessing cannot continue during it.
 */
export class CustomerLoginThrottledError extends CustomerAuthError {
  constructor() { super("Too many sign-in attempts"); }
}

/** A limit on how often something may be asked for was reached. */
export class CustomerRateLimitError extends Error {
  constructor() { super("Too many requests"); }
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/**
 * Creates an account. Unverified by design (guest checkout is the default and
 * an account is a convenience), which is exactly why it is limited: anyone
 * can type anyone's address here. Attempts are capped per client address, and
 * every attempt counts — including one for an address that is already taken —
 * so the "already exists" answer cannot be used to sweep a list of addresses.
 * The check runs before the password is hashed.
 */
export async function registerCustomer(
  tenantId: string,
  input: { name: string; email: string; password: string; phone?: string },
  origin: RequestOrigin & { now?: Date } = { ip: null },
): Promise<Customer> {
  const email = normalizeEmail(input.email);
  const now = origin.now ?? new Date();

  const allowed = await withTenant(tenantId, async (tx) => {
    await lockRateLimits(tx, tenantId);
    const attempt: RateSubject = { tenantId, kind: "registration", ip: origin.ip, target: email, customerId: null, now };
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.registration))) return false;
    await recordRateEvent(tx, attempt);
    return true;
  });
  if (!allowed) throw new CustomerRateLimitError();

  const passwordHash = await hashPassword(input.password);

  return withTenant(tenantId, async (tx) => {
    const [existing] = await tx.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.tenantId, tenantId), eq(customers.email, email))).limit(1);
    if (existing) throw new Error("An account with this email already exists");

    const [customer] = await tx.insert(customers).values({
      tenantId, name: input.name.trim(), email, phone: input.phone ?? null, passwordHash,
    }).returning();

    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.registered",
      entityType: "customer",
      entityId: customer.id,
      summary: `Customer ${customer.name} registered`,
      actorType: "customer",
    }, tx);

    return customer;
  });
}

/** A real hash of nothing anyone knows, checked when there is no account to check against. */
let decoyHash: Promise<string> | null = null;
const decoyPasswordHash = () => (decoyHash ??= hashPassword(randomBytes(32).toString("hex")));

/**
 * Checks an email and password.
 *
 * Wrong guesses are counted per address and per client address
 * (`RATE_RULES.login_failed`); past the limit, sign-in pauses with
 * `CustomerLoginThrottledError` until the window passes. When there is no
 * usable account the password is still run through the slow hash, against a
 * decoy, so a wrong address and a wrong password take the same time.
 */
export async function authenticateCustomer(
  tenantId: string,
  email: string,
  password: string,
  origin: RequestOrigin & { now?: Date } = { ip: null },
): Promise<Customer> {
  const normalized = normalizeEmail(email);
  const now = origin.now ?? new Date();
  const attempt: RateSubject = { tenantId, kind: "login_failed", ip: origin.ip, target: normalized, customerId: null, now };

  const open = await withTenant(tenantId, (tx) => isWithinLimits(tx, attempt, RATE_RULES.login_failed));
  if (!open) throw new CustomerLoginThrottledError();

  const result = await withTenant(tenantId, async (tx) => {
    const [customer] = await tx.select().from(customers)
      .where(and(eq(customers.tenantId, tenantId), eq(customers.email, normalized))).limit(1);

    const usable = customer && customer.status === "active" ? customer : null;
    const matches = await verifyPassword(password, usable?.passwordHash ?? await decoyPasswordHash());
    if (!usable || !matches) return { customer: null, failedId: customer?.id ?? normalized };

    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.login",
      entityType: "customer",
      entityId: usable.id,
      summary: `Customer ${usable.name} signed in`,
      actorType: "customer",
    }, tx);
    return { customer: usable, failedId: null };
  });

  if (!result.customer) {
    // Audited per D1 — failed customer logins are auth events too. Recorded in
    // its OWN transaction: throwing inside the check's tx would roll the audit
    // row back with it. Entity id is the email tried when no row exists. The
    // failure is counted toward the throttle in the same transaction.
    await withTenant(tenantId, async (tx) => {
      await recordRateEvent(tx, attempt);
      await recordAuditEvent(customerAudit(tenantId, origin), {
        action: "customer.login_failed",
        entityType: "customer",
        entityId: result.failedId!,
        summary: `Failed customer login for ${normalized}`,
        actorType: "customer",
      }, tx);
    });
    throw new CustomerAuthError();
  }

  return result.customer;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Returns the RAW token for the cookie; only its sha256 touches the database. */
export async function createCustomerSession(
  tenantId: string,
  customerId: string,
  userAgent?: string,
  expiresAt?: Date,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await withTenant(tenantId, (tx) => tx.insert(customerSessions).values({
    tenantId, customerId,
    tokenHash: sha256(token),
    userAgent: userAgent ?? null,
    expiresAt: expiresAt ?? new Date(Date.now() + SESSION_TTL_MS),
  }));
  return token;
}

export async function validateCustomerSession(
  tenantId: string,
  token: string,
): Promise<{ customer: Customer } | null> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select({ customer: customers })
      .from(customerSessions)
      .innerJoin(customers, eq(customers.id, customerSessions.customerId))
      .where(and(
        eq(customerSessions.tenantId, tenantId),
        eq(customerSessions.tokenHash, sha256(token)),
        gt(customerSessions.expiresAt, new Date()),
      ))
      .limit(1);
    if (!row || row.customer.status !== "active") return null;
    return { customer: row.customer };
  });
}

export async function invalidateCustomerSession(tenantId: string, token: string): Promise<void> {
  await withTenant(tenantId, (tx) => tx.delete(customerSessions)
    .where(and(eq(customerSessions.tenantId, tenantId), eq(customerSessions.tokenHash, sha256(token)))));
}

/** The customer's own storefront orders, newest first — powering /account. */
export async function listCustomerOrders(tenantId: string, customerId: string, limit = 20) {
  const { orders } = await import("@/server/ordering/schema");
  const { desc } = await import("drizzle-orm");
  return withTenant(tenantId, (tx) =>
    tx.select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      total: orders.total,
      fulfillmentType: orders.fulfillmentType,
      placedAt: orders.placedAt,
      statusToken: orders.statusToken,
    }).from(orders)
      .where(and(eq(orders.tenantId, tenantId), eq(orders.customerId, customerId)))
      .orderBy(desc(orders.placedAt))
      .limit(limit));
}

/**
 * Staff-only trade-account toggle (decision T5) — there is no client-writable
 * path to either column; only this function, called from the dashboard action,
 * sets them. Revoking clears the percent so a later re-approval never
 * inherits a stale number.
 */
export async function setTradeApproval(
  tenantId: string,
  customerId: string,
  input: { approved: boolean; discountPercent?: number },
  audit?: AuditActorInput,
): Promise<Customer> {
  if (input.approved) {
    const pct = input.discountPercent ?? 0;
    if (!(pct >= 0 && pct <= 100)) throw new Error("Discount percent must be between 0 and 100");
  }

  return withTenant(tenantId, async (tx) => {
    const [updated] = await tx.update(customers)
      .set({
        tradeApproved: input.approved,
        tradeDiscountPercent: input.approved ? String(input.discountPercent ?? 0) : null,
      })
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId)))
      .returning();
    if (!updated) throw new Error("Customer not found");

    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: input.approved ? "customer.trade_approved" : "customer.trade_revoked",
        entityType: "customer",
        entityId: customerId,
        summary: input.approved
          ? `Trade account approved for ${updated.name} (${input.discountPercent ?? 0}% off)`
          : `Trade account revoked for ${updated.name}`,
        actorType: audit?.actorType ?? "user",
      },
      tx,
    );

    return updated;
  });
}

/**
 * Staff-only: stop a customer signing in, or let them back in (R7). Disabling
 * also ends every session the account has, so the lockout is immediate and a
 * later re-enable does not hand an old browser its access back. Does nothing —
 * and records nothing — when the customer is already in that state.
 */
export async function setCustomerStatus(
  tenantId: string,
  customerId: string,
  status: Customer["status"],
  audit: AuditActorInput,
): Promise<Customer> {
  if (!isUuid(customerId)) throw new Error("Customer not found");
  return withTenant(tenantId, async (tx) => {
    const [current] = await tx.select().from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1).for("update");
    if (!current) throw new Error("Customer not found");
    if (current.status === status) return current;

    const [updated] = await tx.update(customers).set({ status })
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).returning();
    if (status === "disabled") {
      await tx.delete(customerSessions).where(eq(customerSessions.customerId, customerId));
    }

    await recordAuditEvent(
      { tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint },
      {
        action: status === "disabled" ? "customer.disabled" : "customer.enabled",
        entityType: "customer",
        entityId: customerId,
        summary: status === "disabled"
          ? `Customer ${updated.name} disabled; all sessions ended`
          : `Customer ${updated.name} enabled`,
        metadata: { roleKey: audit.roleKey ?? null },
        actorType: audit.actorType ?? "user",
      },
      tx,
    );
    return updated;
  });
}

/**
 * The customer editing their own details from the storefront. Changing the
 * phone NUMBER (not merely how it is spelled) clears both its verification and
 * its confirmation — whatever was proved was proved about the old number. Audited by field name only: the trail records
 * that the phone changed, never what it changed to.
 */
export async function updateCustomerProfile(
  tenantId: string,
  customerId: string,
  input: { name: string; phone: string | null; defaultAddressText: string | null },
  origin?: RequestOrigin,
): Promise<Customer> {
  return withTenant(tenantId, async (tx) => {
    const [current] = await tx.select().from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1).for("update");
    if (!current) throw new Error("Customer not found");

    const fields = (["name", "phone", "defaultAddressText"] as const).filter((f) => (current[f] ?? null) !== (input[f] ?? null));
    if (fields.length === 0) return current;
    const numberChanged = phoneKey(current.phone) !== phoneKey(input.phone);

    const [updated] = await tx.update(customers)
      .set({
        name: input.name, phone: input.phone, defaultAddressText: input.defaultAddressText,
        // Neither proof — of the handset, or the holder's own say-so — is about the new number.
        ...(numberChanged ? { phoneVerifiedAt: null, phoneConfirmedAt: null } : {}),
      })
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).returning();

    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.profile_updated",
      entityType: "customer",
      entityId: customerId,
      summary: "Customer updated their profile",
      metadata: { fields },
      actorType: "customer",
    }, tx);
    return updated;
  });
}
