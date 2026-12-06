import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The cron gate and the response shape only: `drainZatcaSubmissions` has its
 * own suite (`server/fiscal/zatca/pipeline.test.ts`) and is faked here.
 */
vi.mock("@/server/fiscal/zatca/zatca-worker", () => ({
  ZATCA_DRAIN_BUDGET_MS: 240_000,
  drainZatcaSubmissions: vi.fn(async () => ({ processed: 2, accepted: 2 })),
}));

import { GET, maxDuration } from "./route";
import { drainZatcaSubmissions } from "@/server/fiscal/zatca/zatca-worker";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/fiscal/zatca-worker", { headers: auth ? { authorization: auth } : {} });

const ORIGINAL = process.env.CRON_SECRET;

beforeEach(() => {
  vi.mocked(drainZatcaSubmissions).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
});

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/fiscal/zatca-worker", () => {
  it("drains ZATCA on the cron bearer token, with a budget inside the function's own limit", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ zatca: { processed: 2, accepted: 2 } });
    expect(drainZatcaSubmissions).toHaveBeenCalledTimes(1);
    const [options] = vi.mocked(drainZatcaSubmissions).mock.calls[0];
    expect(options?.budgetMs).toBeGreaterThan(0);
    // Leave at least a minute between "stop starting work" and the platform's kill.
    expect(options!.budgetMs!).toBeLessThanOrEqual((maxDuration - 60) * 1000);
  });

  it("401s a missing, wrong or unprefixed token without touching ZATCA", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    expect(drainZatcaSubmissions).not.toHaveBeenCalled();
  });

  it("401s when CRON_SECRET is unset — an unconfigured deployment is closed, not open", async () => {
    delete process.env.CRON_SECRET;
    expect((await GET(req("Bearer undefined"))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(drainZatcaSubmissions).not.toHaveBeenCalled();
  });
});
