import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/** The cron gate only: `runScheduledDailyCloses` has its own suite (daily-close.test.ts). */
vi.mock("@/server/reconciliation/daily-close", () => ({
  runScheduledDailyCloses: vi.fn(async () => ({ tenants: 2, ran: 2, skipped: 0, failed: 0 })),
}));

import { GET } from "./route";
import { runScheduledDailyCloses } from "@/server/reconciliation/daily-close";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/reconciliation/worker", { headers: auth ? { authorization: auth } : {} });

const ORIGINAL = process.env.CRON_SECRET;

beforeEach(() => {
  vi.mocked(runScheduledDailyCloses).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
});

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/reconciliation/worker", () => {
  it("runs the scheduled daily closes on the cron bearer", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reconciliation: { tenants: 2, ran: 2, skipped: 0, failed: 0 } });
    expect(runScheduledDailyCloses).toHaveBeenCalledTimes(1);
  });

  it("401s a missing, wrong or unprefixed token, and when no secret is configured", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    delete process.env.CRON_SECRET;
    expect((await GET(req("Bearer "))).status).toBe(401);
    expect(runScheduledDailyCloses).not.toHaveBeenCalled();
  });
});
