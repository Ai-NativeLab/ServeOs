import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The cron gate: `drainTrackingOutbox` has its own suite (server/tracking/
 * relay.test.ts) and is faked here, so this file tests what the route adds —
 * an unauthenticated caller cannot make the deployment talk to Meta or TikTok.
 */
vi.mock("@/server/tracking/relay", () => ({
  drainTrackingOutbox: vi.fn(async () => ({ sent: 1, failed: 0, skipped: 0 })),
}));

import { GET } from "./route";
import { drainTrackingOutbox } from "@/server/tracking/relay";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/tracking/worker", { headers: auth ? { authorization: auth } : {} });

const ORIGINAL = process.env.CRON_SECRET;
beforeEach(() => {
  vi.mocked(drainTrackingOutbox).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
});
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/tracking/worker", () => {
  it("drains every tenant's purchase relay on the cron bearer token", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tracking: { sent: 1, failed: 0, skipped: 0 } });
    expect(drainTrackingOutbox).toHaveBeenCalledTimes(1);
  });

  it("401s a missing, wrong or unprefixed token, and an unset CRON_SECRET", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    delete process.env.CRON_SECRET;
    expect((await GET(req("Bearer undefined"))).status).toBe(401);
    expect(drainTrackingOutbox).not.toHaveBeenCalled();
  });
});
