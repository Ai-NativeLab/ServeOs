import { describe, it, expect, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { ShippingNotAvailableError } from "@/server/shipping/errors";
import {
  connectCourier, disconnectCourier, listCourierAccounts, resolveWebhookEndpoint, testCourierAccount, getCourierAccount, providerForAccount,
  rotateCourierWebhook,
} from "./accounts";
import { courierAccounts, courierWebhookEndpoints } from "./schema";
import { RecordingTransport, json } from "./transport";
import { CourierAuthError, CourierNotConnectedError, InvalidCourierCredentialsError } from "./errors";
import { onlineStore, useCourierKey } from "./test-helpers";

const audit = (userId: string) => ({ actorUserId: userId, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" });
const SECRET = "bosta_live_TOPSECRET_7788";

async function actions(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
  return rows.filter((r) => r.action.startsWith("courier.")).map((r) => ({ action: r.action, metadata: r.metadata }));
}

describe("courier accounts", () => {
  beforeEach(() => useCourierKey());

  it("connects Bosta only after the courier accepts the key, stores it encrypted, shows only the hint, and audits", async () => {
    const { tenantId, ownerId } = await onlineStore("cour-connect");
    const t = new RecordingTransport().reply(json(200, { data: [] }));
    const v = await connectCourier(tenantId, { courier: "bosta", fields: { apiKey: SECRET } }, audit(ownerId), { transport: t });

    expect(t.requests[0].headers.Authorization).toBe(SECRET);
    expect(v).toMatchObject({ courier: "bosta", name: "Bosta", credentialsHint: "••••7788", lastTestOk: true, environment: "production" });
    expect(v.webhookUrl).toMatch(/\/api\/couriers\/bosta\/webhook\/[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(v)).not.toContain(SECRET);
    expect(JSON.stringify(await listCourierAccounts(tenantId))).not.toContain("TOPSECRET");

    const [row] = await withTenant(tenantId, (tx) => tx.select().from(courierAccounts));
    expect(row.credentialsCiphertext).not.toContain("TOPSECRET");
    expect(row.credentialsCiphertext.startsWith("v1:")).toBe(true);

    const events = await actions(tenantId);
    expect(events).toEqual([{ action: "courier.connected", metadata: expect.objectContaining({ courier: "bosta", credentialsHint: "••••7788" }) }]);
    expect(JSON.stringify(events)).not.toContain("TOPSECRET");

    expect(await resolveWebhookEndpoint("bosta", row.endpointKey)).toEqual({ tenantId });
    expect(await resolveWebhookEndpoint("jnt", row.endpointKey)).toBeNull();
  });

  it("stores nothing when the courier refuses the key", async () => {
    const { tenantId, ownerId } = await onlineStore("cour-refused");
    await expect(connectCourier(tenantId, { courier: "bosta", fields: { apiKey: SECRET } }, audit(ownerId), { transport: new RecordingTransport().reply(json(401, {})) }))
      .rejects.toThrow(CourierAuthError);
    expect(await listCourierAccounts(tenantId)).toEqual([]);
    expect(await db.select().from(courierWebhookEndpoints)).toEqual([]);
    expect(await actions(tenantId)).toEqual([]);
  });

  it("validates J&T credentials and sender before calling anyone", async () => {
    const { tenantId } = await onlineStore("cour-jnt-invalid");
    const t = new RecordingTransport();
    await expect(connectCourier(tenantId, { courier: "jnt", fields: { apiAccount: "1", privateKey: "k", customerCode: "c", password: "p" } }, undefined, { transport: t }))
      .rejects.toThrow(InvalidCourierCredentialsError);
    expect(t.requests).toHaveLength(0);
  });

  it("replacing credentials keeps the webhook endpoint and rewrites the ciphertext", async () => {
    const { tenantId, ownerId } = await onlineStore("cour-replace");
    const first = await connectCourier(tenantId, { courier: "fake", fields: { apiKey: "key-one-1111" } }, audit(ownerId));
    const second = await connectCourier(tenantId, { courier: "fake", fields: { apiKey: "key-two-2222" } }, audit(ownerId));
    expect(second.webhookUrl).toBe(first.webhookUrl);
    expect(second.credentialsHint).toBe("••••2222");
    expect(await listCourierAccounts(tenantId)).toHaveLength(1);
    expect((await actions(tenantId)).map((e) => e.metadata)).toEqual([
      expect.objectContaining({ replaced: false }), expect.objectContaining({ replaced: true }),
    ]);
  });

  it("tests stored credentials and records a failure without throwing", async () => {
    const { tenantId, ownerId } = await onlineStore("cour-test");
    await connectCourier(tenantId, { courier: "bosta", fields: { apiKey: SECRET } }, audit(ownerId), { transport: new RecordingTransport().reply(json(200, {})) });
    const res = await testCourierAccount(tenantId, "bosta", audit(ownerId), { transport: new RecordingTransport().reply(json(403, {})) });
    expect(res.ok).toBe(false);
    expect(res.message).not.toContain(SECRET);
    expect((await listCourierAccounts(tenantId))[0].lastTestOk).toBe(false);
    expect((await actions(tenantId)).at(-1)).toEqual({ action: "courier.tested", metadata: expect.objectContaining({ ok: false }) });
  });

  it("the owner can rotate the webhook endpoint: the old URL and token stop working at once, audited without the key (review item 10)", async () => {
    const { ingestCourierWebhook } = await import("./sync");
    const { webhookToken } = await import("./crypto");
    const { BOSTA_WEBHOOK_HEADER } = await import("./bosta");
    const { tenantId, ownerId } = await onlineStore("cour-rotate");
    await connectCourier(tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } }, audit(ownerId));
    const old = await getCourierAccount(tenantId, "fake");
    const body = JSON.stringify({ trackingNumber: "NOT-OURS", status: "picked_up" });
    const post = (key: string, token: string) => ingestCourierWebhook("fake", key, new Headers({ [BOSTA_WEBHOOK_HEADER]: token }), body);
    expect((await post(old.endpointKey, webhookToken(old.endpointKey))).status).toBe(200);

    const view = await rotateCourierWebhook(tenantId, "fake", audit(ownerId));
    const fresh = await getCourierAccount(tenantId, "fake");
    expect(fresh.endpointKey).not.toBe(old.endpointKey);
    expect(view.webhookUrl).toContain(fresh.endpointKey);
    expect(await resolveWebhookEndpoint("fake", old.endpointKey)).toBeNull();
    expect(await resolveWebhookEndpoint("fake", fresh.endpointKey)).toEqual({ tenantId });
    expect((await post(old.endpointKey, webhookToken(old.endpointKey))).status).toBe(404);
    expect((await post(fresh.endpointKey, webhookToken(old.endpointKey))).status).toBe(401);
    expect((await post(fresh.endpointKey, webhookToken(fresh.endpointKey))).status).toBe(200);

    const last = (await actions(tenantId)).at(-1)!;
    expect(last.action).toBe("courier.webhook_rotated");
    expect(JSON.stringify(last.metadata)).not.toContain(fresh.endpointKey);
    expect(JSON.stringify(last.metadata)).not.toContain(old.endpointKey);
  });

  it("disconnect deletes the ciphertext and the webhook route, and is audited", async () => {
    const { tenantId, ownerId } = await onlineStore("cour-disc");
    await connectCourier(tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } }, audit(ownerId));
    const acct = await getCourierAccount(tenantId, "fake");
    await disconnectCourier(tenantId, "fake", audit(ownerId));
    expect(await listCourierAccounts(tenantId)).toEqual([]);
    expect(await resolveWebhookEndpoint("fake", acct.endpointKey)).toBeNull();
    await expect(getCourierAccount(tenantId, "fake")).rejects.toThrow(CourierNotConnectedError);
    expect((await actions(tenantId)).at(-1)?.action).toBe("courier.disconnected");
  });

  it("is refused for a vertical without shipping", async () => {
    const [t] = await db.insert(tenants).values({ slug: "cour-resto", name: "R", country: "EG", vertical: "restaurant" }).returning();
    await expect(connectCourier(t.id, { courier: "fake", fields: { apiKey: "fake-key-1234" } })).rejects.toThrow(ShippingNotAvailableError);
  });

  it("decrypted credentials build a working provider (and only for their own tenant)", async () => {
    const { tenantId } = await onlineStore("cour-provider");
    await connectCourier(tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } });
    const acct = await getCourierAccount(tenantId, "fake");
    await expect(providerForAccount(acct).testConnection()).resolves.toBeUndefined();
    expect(() => providerForAccount({ ...acct, tenantId: "00000000-0000-0000-0000-0000000000ff" })).toThrow();
  });

  it("RLS: another tenant cannot see or write an account; no tenant context sees nothing", async () => {
    const a = await onlineStore("cour-rls-a");
    const b = await onlineStore("cour-rls-b");
    await connectCourier(a.tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } });
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(courierAccounts))).toHaveLength(0);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(courierAccounts))).toHaveLength(1);
    expect(await db.select().from(courierAccounts)).toHaveLength(0);
    await expect(withTenant(b.tenantId, (tx) => tx.insert(courierAccounts).values({
      tenantId: a.tenantId, courier: "bosta", credentialsCiphertext: "x", credentialsHint: "x", endpointKey: "k".repeat(30),
    }))).rejects.toThrow();
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(courierAccounts).where(and(eq(courierAccounts.courier, "bosta"))))).toHaveLength(0);
  });
});
