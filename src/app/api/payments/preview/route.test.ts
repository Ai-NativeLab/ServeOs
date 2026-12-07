import { describe, it, expect, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { seedGatewayTenant } from "@/server/payments/gateway/test-support";
import { startPaymentPreview } from "@/server/payments/gateway/config";
import { PREVIEW_COOKIE } from "@/server/payments/gateway/preview";

afterEach(() => setGatewayTransportForTests(null));

const get = (slug: string, token: string) =>
  GET(new NextRequest(`http://${slug}.serveos.localhost:3000/api/payments/preview?token=${encodeURIComponent(token)}`, { headers: { "x-tenant-slug": slug } }));

describe("GET /api/payments/preview (#49 review)", () => {
  it("turns the owner's token into a cookie on the store's own host", async () => {
    const s = await seedGatewayTenant({ mode: "test" });
    const token = await startPaymentPreview({ tenantId: s.tenantId, userId: s.ownerId });
    const res = await get(s.slug, token);
    expect(res.status).toBe(303);
    expect(res.cookies.get(PREVIEW_COOKIE)?.value).toBe(token);
    expect(res.cookies.get(PREVIEW_COOKIE)?.httpOnly).toBe(true);
  });

  it("404s a token minted for another store, and a live store refuses to mint one", async () => {
    const a = await seedGatewayTenant({ mode: "test" });
    const b = await seedGatewayTenant({ mode: "test" });
    const token = await startPaymentPreview({ tenantId: a.tenantId, userId: a.ownerId });
    expect((await get(b.slug, token)).status).toBe(404);
    const live = await seedGatewayTenant({ mode: "live" });
    await expect(startPaymentPreview({ tenantId: live.tenantId, userId: live.ownerId })).rejects.toMatchObject({ field: "previewLive" });
  });
});
