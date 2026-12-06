import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { customers } from "./schema";
import {
  registerCustomer, authenticateCustomer,
  createCustomerSession, validateCustomerSession, invalidateCustomerSession,
  CustomerAuthError, CustomerLoginThrottledError, CustomerRateLimitError,
} from "./service";
import * as passwords from "@/server/auth/password";
import { LOGIN_FAILURES_PER_ACCOUNT, LOGIN_FAILURES_PER_IP, LOGIN_THROTTLE_WINDOW_MS, REGISTRATION_PER_IP_HOURLY } from "./limits";

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant" }).returning();
  return t.id;
}

describe("customer auth", () => {
  it("register → login round-trip, with audit rows as actorType customer", async () => {
    const tenantId = await seed("ca-1");
    const created = await registerCustomer(tenantId, {
      name: "Ahmed", email: "Ahmed@X.com", password: "secret123", phone: "+2011",
    });
    expect(created.email).toBe("ahmed@x.com"); // stored lowercased

    const ok = await authenticateCustomer(tenantId, "AHMED@x.com", "secret123");
    expect(ok.id).toBe(created.id);

    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    const actions = audits.map((a) => a.action);
    expect(actions).toContain("customer.registered");
    expect(actions).toContain("customer.login");
    expect(audits.every((a) => a.actorType === "customer")).toBe(true);
  });

  it("wrong password and unknown email fail with the SAME generic error, and the failure is audited", async () => {
    const tenantId = await seed("ca-2");
    await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });

    const wrongPw = await authenticateCustomer(tenantId, "a@x.com", "nope-nope").catch((e) => e);
    const unknown = await authenticateCustomer(tenantId, "ghost@x.com", "whatever").catch((e) => e);
    expect(wrongPw).toBeInstanceOf(CustomerAuthError);
    expect(unknown).toBeInstanceOf(CustomerAuthError);
    expect(wrongPw.message).toBe(unknown.message); // no account-existence oracle

    const audits = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "customer.login_failed")));
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it("a disabled customer cannot log in", async () => {
    const tenantId = await seed("ca-3");
    const c = await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });
    await withTenant(tenantId, (tx) => tx.update(customers).set({ status: "disabled" }).where(eq(customers.id, c.id)));
    await expect(authenticateCustomer(tenantId, "a@x.com", "secret123")).rejects.toThrow(CustomerAuthError);
  });

  it("refuses a duplicate registration at the same shop with a friendly error", async () => {
    const tenantId = await seed("ca-4");
    await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });
    await expect(registerCustomer(tenantId, { name: "A2", email: "A@X.com", password: "other456" }))
      .rejects.toThrow(/already/i);
  });
});

describe("customer sessions", () => {
  it("creates, validates, and invalidates — and the raw token is never stored", async () => {
    const tenantId = await seed("ca-5");
    const c = await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });

    const token = await createCustomerSession(tenantId, c.id, "vitest");
    expect(token.length).toBeGreaterThan(30);

    const valid = await validateCustomerSession(tenantId, token);
    expect(valid?.customer.id).toBe(c.id);

    // The DB carries a hash, not the token.
    const { customerSessions } = await import("./schema");
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(customerSessions));
    expect(row.tokenHash).not.toBe(token);

    await invalidateCustomerSession(tenantId, token);
    expect(await validateCustomerSession(tenantId, token)).toBeNull();
  });

  it("rejects an expired session and a token presented at the wrong tenant", async () => {
    const a = await seed("ca-6");
    const b = await seed("ca-7");
    const c = await registerCustomer(a, { name: "A", email: "a@x.com", password: "secret123" });
    const token = await createCustomerSession(a, c.id, undefined, new Date(Date.now() - 1000));
    expect(await validateCustomerSession(a, token)).toBeNull(); // expired
    const fresh = await createCustomerSession(a, c.id);
    expect(await validateCustomerSession(b, fresh)).toBeNull(); // wrong shop
  });
});

describe("registration limits", () => {
  const signUp = (tenantId: string, i: number, ip: string | null) =>
    registerCustomer(tenantId, { name: `C${i}`, email: `c${i}@x.com`, password: "secret123" }, { ip });

  it("stops one client address creating account after account", async () => {
    const tenantId = await seed("reg-1");
    for (let i = 0; i < REGISTRATION_PER_IP_HOURLY; i++) await signUp(tenantId, i, "6.6.6.6");
    await expect(signUp(tenantId, 99, "6.6.6.6")).rejects.toThrow(CustomerRateLimitError);
    // Nothing was created by the refused attempt, and another address is unaffected.
    expect(await withTenant(tenantId, (tx) => tx.select().from(customers))).toHaveLength(REGISTRATION_PER_IP_HOURLY);
    await expect(signUp(tenantId, 100, "7.7.7.7")).resolves.toBeDefined();
  });

  it("counts attempts that create nothing, so it also bounds probing for registered addresses", async () => {
    const tenantId = await seed("reg-2");
    await signUp(tenantId, 0, "6.6.6.6");
    for (let i = 1; i < REGISTRATION_PER_IP_HOURLY; i++) {
      await expect(signUp(tenantId, 0, "6.6.6.6")).rejects.toThrow(/already/i);
    }
    await expect(signUp(tenantId, 0, "6.6.6.6")).rejects.toThrow(CustomerRateLimitError);
  });

  it("does not let sign-ups with no client address use up one shared allowance", async () => {
    const tenantId = await seed("reg-3");
    for (let i = 0; i < REGISTRATION_PER_IP_HOURLY + 3; i++) await signUp(tenantId, i, null);
    expect(await withTenant(tenantId, (tx) => tx.select().from(customers))).toHaveLength(REGISTRATION_PER_IP_HOURLY + 3);
  });

  it("refuses before doing the slow password hashing", async () => {
    const tenantId = await seed("reg-4");
    for (let i = 0; i < REGISTRATION_PER_IP_HOURLY; i++) await signUp(tenantId, i, "6.6.6.6");
    const hashing = vi.spyOn(passwords, "hashPassword");
    await expect(signUp(tenantId, 99, "6.6.6.6")).rejects.toThrow(CustomerRateLimitError);
    expect(hashing).not.toHaveBeenCalled();
    hashing.mockRestore();
  });
});

describe("sign-in throttling", () => {
  const wrong = (tenantId: string, email: string, ip: string | null) =>
    authenticateCustomer(tenantId, email, "not-the-password", { ip }).catch((e) => e);

  it("pauses sign-in for an address after too many wrong passwords, even for the right one, then lets it resume", async () => {
    const tenantId = await seed("thr-1");
    await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });
    for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT; i++) {
      // From a different client address each time: this is the per-account pause.
      expect(await wrong(tenantId, "a@x.com", `10.0.0.${i}`)).toBeInstanceOf(CustomerAuthError);
    }
    const paused = await authenticateCustomer(tenantId, "a@x.com", "secret123", { ip: "9.9.9.9" }).catch((e) => e);
    expect(paused).toBeInstanceOf(CustomerLoginThrottledError);

    const later = new Date(Date.now() + LOGIN_THROTTLE_WINDOW_MS + 1000);
    await expect(authenticateCustomer(tenantId, "a@x.com", "secret123", { ip: "9.9.9.9", now: later })).resolves.toBeDefined();
  });

  it("pauses an address with no account in exactly the same way, so the pause reveals nothing", async () => {
    const tenantId = await seed("thr-2");
    for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT; i++) await wrong(tenantId, "ghost@x.com", `10.0.0.${i}`);
    expect(await wrong(tenantId, "ghost@x.com", "9.9.9.9")).toBeInstanceOf(CustomerLoginThrottledError);
  });

  it("pauses one client address that tries many accounts", async () => {
    const tenantId = await seed("thr-3");
    for (let i = 0; i < LOGIN_FAILURES_PER_IP; i++) await wrong(tenantId, `c${i}@x.com`, "6.6.6.6");
    expect(await wrong(tenantId, "someone-new@x.com", "6.6.6.6")).toBeInstanceOf(CustomerLoginThrottledError);
    // Someone else, elsewhere, is not affected.
    expect(await wrong(tenantId, "someone-new@x.com", "7.7.7.7")).not.toBeInstanceOf(CustomerLoginThrottledError);
  });

  it("does the password work for an address with no account too, so timing does not reveal which exist", async () => {
    const tenantId = await seed("thr-4");
    await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });
    const verifying = vi.spyOn(passwords, "verifyPassword");
    await wrong(tenantId, "a@x.com", null);
    const forKnown = verifying.mock.calls.length;
    await wrong(tenantId, "ghost@x.com", null);
    expect(forKnown).toBe(1);
    expect(verifying.mock.calls.length - forKnown).toBe(1);
    verifying.mockRestore();
  });

  it("does not count a throttled attempt, or a successful one, as another failure", async () => {
    const tenantId = await seed("thr-5");
    await registerCustomer(tenantId, { name: "A", email: "a@x.com", password: "secret123" });
    await authenticateCustomer(tenantId, "a@x.com", "secret123", { ip: null });
    for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT + 5; i++) await wrong(tenantId, "a@x.com", `10.0.0.${i}`);
    const { customerRateEvents } = await import("./schema");
    const failures = (await withTenant(tenantId, (tx) => tx.select().from(customerRateEvents))).filter((r) => r.kind === "login_failed");
    expect(failures).toHaveLength(LOGIN_FAILURES_PER_ACCOUNT);
  });
});
