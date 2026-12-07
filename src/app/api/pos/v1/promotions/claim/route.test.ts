import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createPromotion } from "@/server/promotions";
import { seedPosContext } from "@/server/pos/test-helpers";
import { POST } from "./route";

const claim = (deviceToken: string, cashierToken: string | null, body: unknown) =>
  POST(new NextRequest("http://localhost/api/pos/v1/promotions/claim", {
    method: "POST",
    headers: {
      authorization: `Bearer ${deviceToken}`, "content-type": "application/json",
      ...(cashierToken ? { "x-pos-cashier": cashierToken } : {}),
    },
    body: JSON.stringify(body),
  }));

describe("POST /api/pos/v1/promotions/claim (review #1)", () => {
  it("holds a use and answers the rule; a second claim on a one-use code is 409 coupon_exhausted", async () => {
    const { tenantId, deviceToken, cashierToken } = await seedPosContext("owner");
    const promo = await createPromotion(tenantId, { nameEn: "Ten off", code: "ROUTE10", type: "fixed", value: "10", usageLimit: 1, channels: ["pos"] }, { fingerprint: emptyFingerprint() });

    const first = await claim(deviceToken, cashierToken, { code: "route10" });
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body.claimId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.rule).toMatchObject({ id: promo.id, code: "ROUTE10" });

    const second = await claim(deviceToken, cashierToken, { code: "ROUTE10" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: "coupon_exhausted" });
  });

  it("needs a signed-in cashier", async () => {
    const { deviceToken } = await seedPosContext("owner");
    expect((await claim(deviceToken, null, { code: "ROUTE10" })).status).toBe(401);
  });
});
