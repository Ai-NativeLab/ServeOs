import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The cron gate only. `runSubscriptionLifecycle` has its own suite
 * (`server/subscription/lifecycle.test.ts`) and is faked here.
 */
vi.mock("@/server/subscription/lifecycle", () => ({
  runSubscriptionLifecycle: vi.fn(async () => ({
    reminders: 2, trialsEnded: 1, freeTrialsCompleted: 0, lapsed: 0, suspended: 0,
    planChangesApplied: 0, pausedForVerification: 0, errors: 0,
  })),
}));

import { GET } from "./route";
import { runSubscriptionLifecycle } from "@/server/subscription/lifecycle";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/billing/worker", { headers: auth ? { authorization: auth } : {} });

const ORIGINAL = process.env.CRON_SECRET;

beforeEach(() => {
  vi.mocked(runSubscriptionLifecycle).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
});

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/billing/worker", () => {
  it("runs the lifecycle job on the cron bearer token and reports what it did", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ billing: expect.objectContaining({ reminders: 2, trialsEnded: 1 }) });
    expect(runSubscriptionLifecycle).toHaveBeenCalledTimes(1);
  });

  it("401s a missing, wrong or unprefixed token without running the job", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    expect(runSubscriptionLifecycle).not.toHaveBeenCalled();
  });

  it("401s when CRON_SECRET is unset — an unconfigured deployment is closed, not open", async () => {
    delete process.env.CRON_SECRET;
    expect((await GET(req("Bearer undefined"))).status).toBe(401);
    expect(runSubscriptionLifecycle).not.toHaveBeenCalled();
  });

  it("answers 500, with what it did do, when any subscription failed — so the schedule goes red", async () => {
    vi.mocked(runSubscriptionLifecycle).mockResolvedValueOnce({
      reminders: 1, trialsEnded: 0, freeTrialsCompleted: 0, lapsed: 0, suspended: 0,
      planChangesApplied: 0, pausedForVerification: 0, errors: 2,
    });
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "2 subscription(s) failed; see the server log",
      billing: expect.objectContaining({ reminders: 1, errors: 2 }),
    });
  });
});
