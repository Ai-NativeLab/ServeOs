import { describe, it, expect, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

afterEach(() => { delete process.env.CRON_SECRET; });

describe("GET /api/webhooks/worker", () => {
  it("is CRON_SECRET-gated", async () => {
    process.env.CRON_SECRET = "s3cret";
    const denied = await GET(new NextRequest("https://app.test/api/webhooks/worker"));
    expect(denied.status).toBe(401);
    const ok = await GET(new NextRequest("https://app.test/api/webhooks/worker", { headers: { authorization: "Bearer s3cret" } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ webhooks: { succeeded: 0, failed: 0 } });
  });

  it("refuses everything when CRON_SECRET is unset", async () => {
    const res = await GET(new NextRequest("https://app.test/api/webhooks/worker", { headers: { authorization: "Bearer undefined" } }));
    expect(res.status).toBe(401);
  });
});
