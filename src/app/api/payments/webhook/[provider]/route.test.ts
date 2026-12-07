import { describe, it, expect, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { seedGatewayTenant, paymobCallback } from "@/server/payments/gateway/test-support";

afterEach(() => setGatewayTransportForTests(null));

const post = (provider: string, body: string, query = "") =>
  POST(new NextRequest(`http://localhost/api/payments/webhook/${provider}${query}`, { method: "POST", body, headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ provider }) });

describe("POST /api/payments/webhook/[provider]", () => {
  it("404s an unknown provider", async () => {
    expect((await post("stripe", "{}")).status).toBe(404);
  });

  it("refuses an oversize body before parsing it", async () => {
    expect((await post("paymob", "x".repeat(70_000))).status).toBe(413);
  });

  it("verifies with the hmac query parameter and answers 200 / 401", async () => {
    const s = await seedGatewayTenant();
    const good = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "42", amountMinor: 100 });
    const ok = await post("paymob", good.body, `?${good.query.toString()}`);
    expect(ok.status).toBe(200);
    expect((await ok.json()).outcome).toBe("flagged:unknown_order");
    const bad = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "42", amountMinor: 100, hmacSecret: "nope" });
    expect((await post("paymob", bad.body, `?${bad.query.toString()}`)).status).toBe(401);
  });
});
