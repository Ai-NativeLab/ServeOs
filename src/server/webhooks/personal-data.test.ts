import { describe, it, expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder } from "@/server/ordering/service";
import { updateProduct } from "@/server/catalog/service";
import { seedStoreWithKey } from "@/server/public-api/test-helpers";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEvents } from "./schema";
import { createWebhookEndpoint, retryDelivery, setWebhookEndpointContact, WebhookInputError } from "./endpoints";
import { drainWebhookDeliveries } from "./dispatch";
import { purgeWebhookPayloads, PAYLOAD_RETENTION_DAYS } from "./retention";
import type { WebhookRequest, WebhookTransport } from "./transport";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
type Store = Awaited<ReturnType<typeof seedStoreWithKey>>;

function capture(status = 200) {
  const sent: WebhookRequest[] = [];
  const transport: WebhookTransport = async (req) => { sent.push(req); return { statusCode: status, error: null, durationMs: 3 }; };
  return { sent, transport };
}

function addEndpoint(s: Store, opts: { events?: string[]; includeCustomerContact?: boolean; ack?: boolean; host?: string } = {}) {
  return createWebhookEndpoint(s.tenantId, {
    url: `https://${opts.host ?? "hooks.example.com"}/x`,
    events: opts.events ?? ["order.created"],
    includeCustomerContact: opts.includeCustomerContact,
    personalDataAcknowledged: opts.ack ?? true,
  }, s.ownerAudit, publicDns);
}

function order(s: Store) {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Said", customerPhone: "01012345678",
    customerEmail: "mona@example.com", lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

const orderOf = (req: WebhookRequest) => JSON.parse(req.body).data.order as { customer: Record<string, unknown>; id: string };

describe("acknowledging personal data before an endpoint exists", () => {
  it("refuses an order-event endpoint without the owner's acknowledgement; product-only needs none", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    await expect(addEndpoint(s, { ack: false })).rejects.toBeInstanceOf(WebhookInputError);
    await expect(addEndpoint(s, { ack: false, events: ["product.updated"] })).resolves.toBeDefined();
    const { endpoint } = await addEndpoint(s, { ack: true });
    expect(endpoint.includeCustomerContact).toBe(false); // excluded unless asked for
    const [created] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "webhook.endpoint.created"), eq(auditEvents.entityId, endpoint.id))));
    expect(created.metadata).toMatchObject({ personalDataAcknowledged: true, includeCustomerContact: false });
  });
});

describe("customer contact fields per endpoint", () => {
  it("are left out by default and included only where the owner opted in", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    await addEndpoint(s, { host: "without.example.com" });
    await addEndpoint(s, { host: "with.example.com", includeCustomerContact: true });
    await order(s);
    const t = capture();
    await drainWebhookDeliveries(t.transport, { tenantId: s.tenantId });
    const without = t.sent.find((r) => r.url.includes("without"))!;
    const withContact = t.sent.find((r) => r.url.includes("with.example"))!;
    expect(orderOf(without).customer).toEqual({ id: null, name: null, phone: null, email: null });
    expect(without.body).not.toContain("01012345678");
    expect(without.body).not.toContain("Mona Said");
    expect(orderOf(withContact).customer).toMatchObject({ name: "Mona Said", phone: "01012345678", email: "mona@example.com" });
  });

  it("can be switched per endpoint, audited", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    const { endpoint } = await addEndpoint(s);
    await expect(setWebhookEndpointContact(s.tenantId, endpoint.id, true, s.ownerAudit, { personalDataAcknowledged: false }))
      .rejects.toBeInstanceOf(WebhookInputError);
    const on = await setWebhookEndpointContact(s.tenantId, endpoint.id, true, s.ownerAudit, { personalDataAcknowledged: true });
    expect(on.includeCustomerContact).toBe(true);
    const actions = await withTenant(s.tenantId, (tx) => tx.select({ a: auditEvents.action }).from(auditEvents));
    expect(actions.map((r) => r.a)).toContain("webhook.endpoint.contact_fields_changed");
  });
});

describe("disclosure record", () => {
  it("records one audit event per delivery batch naming the receiver, orders and fields, never the values", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    const { endpoint } = await addEndpoint(s, { events: ["order.created", "product.updated"] });
    const a = await order(s);
    const b = await order(s);
    await updateProduct(s.tenantId, s.productId, { nameEn: "Renamed" }); // no personal data in this one
    await drainWebhookDeliveries(capture().transport, { tenantId: s.tenantId });

    const disclosed = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, "webhook.personal_data_disclosed")));
    expect(disclosed).toHaveLength(1);
    const meta = disclosed[0].metadata as { recipients: { endpointId: string; host: string; orderIds: string[]; fields: string[] }[]; deliveries: number };
    expect(meta.deliveries).toBe(2);
    expect(meta.recipients).toEqual([expect.objectContaining({ endpointId: endpoint.id, host: "hooks.example.com" })]);
    expect(meta.recipients[0].orderIds.sort()).toEqual([a.orderId, b.orderId].sort());
    expect(meta.recipients[0].fields).toContain("order.notes");
    expect(meta.recipients[0].fields).not.toContain("order.customer.phone");
    expect(JSON.stringify(disclosed[0])).not.toContain("01012345678");
  });

  it("a send that never left (blocked) is not a disclosure", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    await addEndpoint(s);
    await order(s);
    const blocked: WebhookTransport = async () => ({ statusCode: null, error: "blocked_address", durationMs: 0 });
    await drainWebhookDeliveries(blocked, { tenantId: s.tenantId });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "webhook.personal_data_disclosed")))).toHaveLength(0);
  });
});

describe("retention", () => {
  it(`empties event payloads after ${PAYLOAD_RETENTION_DAYS} days and never sends or retries a purged event`, async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    await addEndpoint(s);
    await order(s);
    await order(s);
    // Age one event past retention and leave its delivery failed.
    const [old] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents).limit(1));
    await withTenant(s.tenantId, async (tx) => {
      await tx.update(webhookEvents).set({ createdAt: sql`now() - interval '31 days'` }).where(eq(webhookEvents.id, old.id));
      await tx.update(webhookDeliveries).set({ status: "failed", attempts: 1 }).where(eq(webhookDeliveries.eventId, old.id));
    });
    await purgeWebhookPayloads();

    const events = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents));
    const purged = events.find((e) => e.id === old.id)!;
    expect(purged.payload).toEqual({});
    expect(purged.payloadPurgedAt).not.toBeNull();
    expect(events.find((e) => e.id !== old.id)!.payloadPurgedAt).toBeNull();

    const t = capture();
    await drainWebhookDeliveries(t.transport, { tenantId: s.tenantId });
    expect(t.sent).toHaveLength(1); // only the fresh one
    const [d] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookDeliveries).where(eq(webhookDeliveries.eventId, old.id)));
    expect(d).toMatchObject({ status: "dead", lastError: "payload_purged" });
    await expect(retryDelivery(s.tenantId, d.id, s.ownerAudit, t.transport)).rejects.toBeInstanceOf(WebhookInputError);
    expect(t.sent).toHaveLength(1);
  });

  it("delivery attempts keep no request or response body to purge", async () => {
    const cols = Object.keys(webhookDeliveryAttempts);
    expect(cols.filter((c) => /body|payload|response/i.test(c))).toEqual([]);
  });
});
