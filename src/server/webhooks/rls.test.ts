import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { seedApiKey } from "@/server/public-api/test-helpers";
import { apiIdempotencyKeys, apiPiiReads } from "@/server/public-api/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEndpoints, webhookEvents } from "./schema";
import { createWebhookEndpoint } from "./endpoints";

/**
 * FORCE row-level security on the tenant tables #262 added: another tenant
 * neither sees a row nor can write one in this tenant's name, and a
 * connection with no tenant set sees nothing (fails closed).
 */
async function seedRows() {
  const a = await seedApiKey(["products:write"]);
  const { endpoint } = await createWebhookEndpoint(a.tenantId, { url: "https://hooks.example.com/x", events: ["product.updated"] }, a.ownerAudit,
    async () => [{ address: "93.184.216.34", family: 4 }]);
  const ids = await withTenant(a.tenantId, async (tx) => {
    const [ev] = await tx.insert(webhookEvents).values({ tenantId: a.tenantId, type: "product.updated", payload: { x: 1 } }).returning();
    const [d] = await tx.insert(webhookDeliveries).values({ tenantId: a.tenantId, endpointId: endpoint.id, eventId: ev.id }).returning();
    const [at] = await tx.insert(webhookDeliveryAttempts).values({ tenantId: a.tenantId, deliveryId: d.id, attemptNumber: 1, durationMs: 1 }).returning();
    const [ik] = await tx.insert(apiIdempotencyKeys).values({ tenantId: a.tenantId, apiKeyId: a.keyId, idempotencyKey: "k", requestHash: "h" }).returning();
    const [pr] = await tx.insert(apiPiiReads).values({
      tenantId: a.tenantId, apiKeyId: a.keyId, keyPrefix: "p", requestId: "r", entityType: "order", entityIds: ["x"], fields: ["f"],
      fingerprint: emptyFingerprint() as unknown as Record<string, unknown>,
    }).returning();
    return { endpointId: endpoint.id, eventId: ev.id, deliveryId: d.id, attemptId: at.id, idemId: ik.id, piiId: pr.id };
  });
  return { a, ids };
}

const TABLES = [
  ["webhook_events", webhookEvents],
  ["webhook_deliveries", webhookDeliveries],
  ["webhook_delivery_attempts", webhookDeliveryAttempts],
  ["api_idempotency_keys", apiIdempotencyKeys],
  ["api_pii_reads", apiPiiReads],
] as const;

describe("RLS isolation of the #262 tenant tables", () => {
  it("another tenant sees none of the rows, and no tenant at all sees nothing", async () => {
    await seedRows();
    const b = await seedApiKey(["products:write"]);
    for (const [name, table] of TABLES) {
      expect(await withTenant(b.tenantId, (tx) => tx.select().from(table)), `${name} via tenant B`).toEqual([]);
      expect(await db.select().from(table), `${name} with no tenant`).toEqual([]);
    }
  });

  it("another tenant cannot write a row in this tenant's name", async () => {
    const { a, ids } = await seedRows();
    const b = await seedApiKey(["products:write"]);
    const attempts: [string, () => Promise<unknown>][] = [
      ["webhook_events", () => withTenant(b.tenantId, (tx) => tx.insert(webhookEvents).values({ tenantId: a.tenantId, type: "x", payload: {} }))],
      ["webhook_deliveries", () => withTenant(b.tenantId, (tx) => tx.insert(webhookDeliveries).values({ tenantId: a.tenantId, endpointId: ids.endpointId, eventId: ids.eventId }))],
      ["webhook_delivery_attempts", () => withTenant(b.tenantId, (tx) => tx.insert(webhookDeliveryAttempts).values({ tenantId: a.tenantId, deliveryId: ids.deliveryId, attemptNumber: 2, durationMs: 1 }))],
      ["api_idempotency_keys", () => withTenant(b.tenantId, (tx) => tx.insert(apiIdempotencyKeys).values({ tenantId: a.tenantId, apiKeyId: a.keyId, idempotencyKey: "k2", requestHash: "h" }))],
      ["api_pii_reads", () => withTenant(b.tenantId, (tx) => tx.insert(apiPiiReads).values({
        tenantId: a.tenantId, apiKeyId: a.keyId, keyPrefix: "p", requestId: "r", entityType: "order", entityIds: [], fields: [], fingerprint: {},
      }))],
    ];
    for (const [name, write] of attempts) {
      await expect(write(), name).rejects.toThrow();
    }
    // …and cannot change or delete the existing ones (the statements match no row).
    const touched = await withTenant(b.tenantId, async (tx) => [
      ...(await tx.update(webhookEndpoints).set({ status: "disabled" }).returning()),
      ...(await tx.delete(webhookEvents).returning()),
      ...(await tx.delete(apiIdempotencyKeys).returning()),
    ]);
    expect(touched).toEqual([]);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(webhookEvents))).toHaveLength(1);
  });
});
