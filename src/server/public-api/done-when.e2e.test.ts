import { describe, it, expect, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { placeOrder } from "@/server/ordering/service";
import { createApiKey } from "@/server/public-api/keys";
import { createWebhookEndpoint } from "@/server/webhooks/endpoints";
import { drainWebhookDeliveries } from "@/server/webhooks/dispatch";
import type { WebhookTransport } from "@/server/webhooks/transport";
import * as productsRoute from "@/app/api/public/v1/products/route";
import * as productRoute from "@/app/api/public/v1/products/[id]/route";
import * as categoriesRoute from "@/app/api/public/v1/categories/route";
import { callRoute, seedStoreWithKey } from "./test-helpers";

/**
 * DONE WHEN (#262): an outside script with a key creates a product and
 * receives a signed `order.created` webhook that verifies.
 *
 * What is real: the key, the v1 route handlers (auth, scope, rate limit,
 * idempotency, catalog service), the storefront's placeOrder, the outbox, the
 * worker, the signature, and a receiver in a SEPARATE node process verifying
 * with the documented sample (docs/api/examples/verify-webhook.mjs).
 *
 * What is substituted: the network hop. The receiver listens on loopback over
 * plain http, which the production transport refuses by design (https only,
 * SSRF guard), so the transport here forwards the exact signed request to
 * the receiver. The production transport's refusals are tested on their own
 * (webhooks/crypto-transport.test.ts, url-guard.test.ts).
 */

let receiver: ChildProcess | null = null;
afterAll(() => { receiver?.kill(); });

function startReceiver(secret: string) {
  receiver = spawn(process.execPath, ["src/server/public-api/test-fixtures/webhook-receiver.mjs"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", SERVEOS_WEBHOOK_SECRET: secret },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: receiver.stdout! });
  const queue: Record<string, unknown>[] = [];
  const waiters: ((v: Record<string, unknown>) => void)[] = [];
  lines.on("line", (l) => {
    const v = JSON.parse(l);
    const w = waiters.shift();
    if (w) w(v); else queue.push(v);
  });
  const next = () => new Promise<Record<string, unknown>>((r) => { const v = queue.shift(); if (v) r(v); else waiters.push(r); });
  return { next };
}

function forwardTo(port: number): WebhookTransport {
  return (req) => new Promise((resolve) => {
    const started = Date.now();
    const r = request({ host: "127.0.0.1", port, method: "POST", path: new URL(req.url).pathname, headers: req.headers }, (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? null, error: null, durationMs: Date.now() - started });
    });
    r.on("error", (e) => resolve({ statusCode: null, error: e.message, durationMs: Date.now() - started }));
    r.end(req.body);
  });
}

describe("done when: outside script → product via API → signed order.created that verifies", () => {
  it("works end to end", async () => {
    // The owner sets up the integration in the dashboard (services behind it).
    const s = await seedStoreWithKey(["orders:read"]);
    const { secret: apiKey } = await createApiKey(s.tenantId, { name: "Outside script", scopes: ["products:read", "products:write"] }, s.ownerAudit);
    const { secret: signingSecret } = await createWebhookEndpoint(
      s.tenantId, { url: "https://hooks.example.com/serveos", events: ["order.created"], personalDataAcknowledged: true }, s.ownerAudit,
      async () => [{ address: "93.184.216.34", family: 4 }],
    );
    const rx = startReceiver(signingSecret);
    const { port } = (await rx.next()) as { port: number };

    // The outside script: only the key and HTTP.
    const cat = await (await callRoute(categoriesRoute.POST, { key: apiKey, method: "POST", path: "/categories", body: { name_en: "API", name_ar: "واجهة" } })).json();
    const created = await callRoute(productsRoute.POST, {
      key: apiKey, method: "POST", path: "/products", headers: { "idempotency-key": "create-widget-1" },
      body: { category_id: cat.data.id, name_en: "Widget", name_ar: "ودجت", base_price: "42.00" },
    });
    expect(created.status).toBe(201);
    const product = (await created.json()).data;
    const published = await callRoute(productRoute.PATCH, {
      key: apiKey, method: "PATCH", path: `/products/${product.id}`, params: { id: product.id }, body: { is_published: true },
    });
    expect(published.status).toBe(200);

    // A customer orders it on the storefront.
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "Customer", customerPhone: "01012345678",
      lines: [{ productId: product.id, quantity: 2, selectedOptionIds: [] }],
    });

    // The worker delivers; the separate receiver process verifies.
    const drained = await drainWebhookDeliveries(forwardTo(port), { tenantId: s.tenantId });
    expect(drained).toEqual({ succeeded: 1, failed: 0 });
    const got = (await rx.next()) as { type: string; verified: boolean; body: { type: string; data: { order: { id: string; items: { product_id: string; quantity: number }[] } } } };
    expect(got.verified).toBe(true);
    expect(got.type).toBe("order.created");
    expect(got.body.data.order.id).toBe(placed.orderId);
    expect(got.body.data.order.items).toEqual([expect.objectContaining({ product_id: product.id, quantity: 2 })]);
  });
});
