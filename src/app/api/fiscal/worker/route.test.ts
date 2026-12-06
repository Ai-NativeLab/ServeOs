import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The cron gate, and only the cron gate: `drainEtaSubmissions` has its own
 * exhaustive suite (`server/fiscal/worker.test.ts`) and is faked here so this
 * file tests the one thing the route adds — that an unauthenticated caller
 * cannot make the deployment talk to ETA.
 */
vi.mock("@/server/fiscal/worker", () => ({
  drainEtaSubmissions: vi.fn(async () => ({
    processed: 1, submitted: 1, accepted: 0, rejected: 0, failed: 0, deferred: 0, reconciled: 0, skippedTenants: 0,
  })),
}));

// Saudi ZATCA drain (#221): faked for the same reason — its behaviour is covered
// by `server/fiscal/zatca/pipeline.test.ts`; here only the route's handling of it is.
vi.mock("@/server/fiscal/zatca/zatca-worker", () => ({
  drainZatcaSubmissions: vi.fn(async () => ({
    processed: 2, accepted: 2, rejected: 0, failed: 0, retrying: 0, deferred: 0, reconciled: 0,
  })),
}));

import { GET } from "./route";
import { drainEtaSubmissions } from "@/server/fiscal/worker";
import { drainZatcaSubmissions } from "@/server/fiscal/zatca/zatca-worker";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/fiscal/worker", {
    headers: auth ? { authorization: auth } : {},
  });

const ORIGINAL = process.env.CRON_SECRET;

beforeEach(() => {
  vi.mocked(drainEtaSubmissions).mockClear();
  vi.mocked(drainZatcaSubmissions).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
});

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/fiscal/worker", () => {
  it("drains on Vercel's bearer token", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    // `fiscal` is the ETA result, unchanged; `zatca` is reported beside it (#221).
    expect(await res.json()).toEqual({
      fiscal: expect.objectContaining({ processed: 1 }),
      zatca: expect.objectContaining({ processed: 2, accepted: 2 }),
    });
    expect(drainEtaSubmissions).toHaveBeenCalledTimes(1);
    expect(drainZatcaSubmissions).toHaveBeenCalledTimes(1);
  });

  it("still returns the ETA result when the ZATCA drain throws", async () => {
    vi.mocked(drainZatcaSubmissions).mockRejectedValueOnce(new Error("zatca down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(req("Bearer cron-secret-value"));
    errors.mockRestore();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      fiscal: expect.objectContaining({ processed: 1 }),
      zatca: { error: "zatca drain failed" },
    });
  });

  it("401s a missing, wrong or unprefixed token without touching ETA", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      const res = await GET(req(auth));
      expect(res.status).toBe(401);
    }
    expect(drainEtaSubmissions).not.toHaveBeenCalled();
    expect(drainZatcaSubmissions).not.toHaveBeenCalled();
  });

  it("401s when CRON_SECRET is unset — an unconfigured deployment is closed, not open", async () => {
    delete process.env.CRON_SECRET;
    // Without this branch, `Bearer undefined` would match an absent header
    // comparison and leave the endpoint world-callable.
    expect((await GET(req("Bearer undefined"))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(drainEtaSubmissions).not.toHaveBeenCalled();
  });
});
