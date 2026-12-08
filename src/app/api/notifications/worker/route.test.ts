import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The route's own contract, and nothing else: the two drains have their own
 * suites and are faked here. What the route adds is the cron gate, and — now
 * that a five-minute workflow is its only trigger — that one outbox failing
 * neither starves the other nor passes for success.
 */
vi.mock("@/server/notifications/worker", () => ({ drainOutbox: vi.fn(async () => ({ sent: 2, failed: 0 })) }));
vi.mock("@/server/whatsapp/status-worker", () => ({
  drainWhatsappStatus: vi.fn(async () => ({ sent: 1, skipped: 0, failed: 0 })),
}));

// #229: the campaign drain rides the same tick.
vi.mock("@/server/messaging/campaign-worker", () => ({
  drainCampaigns: vi.fn(async () => ({ sent: 3, skipped: 1, failed: 0 })),
}));

import { GET } from "./route";
import { drainCampaigns } from "@/server/messaging/campaign-worker";
import { drainOutbox } from "@/server/notifications/worker";
import { drainWhatsappStatus } from "@/server/whatsapp/status-worker";

const req = (auth?: string) =>
  new NextRequest("http://localhost/api/notifications/worker", { headers: auth ? { authorization: auth } : {} });

const ORIGINAL = process.env.CRON_SECRET;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.mocked(drainOutbox).mockClear();
  vi.mocked(drainWhatsappStatus).mockClear();
  vi.mocked(drainCampaigns).mockClear();
  process.env.CRON_SECRET = "cron-secret-value";
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/notifications/worker", () => {
  it("drains both outboxes on the bearer token", async () => {
    const res = await GET(req("Bearer cron-secret-value"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: { sent: 2, failed: 0 }, whatsapp: { sent: 1, skipped: 0, failed: 0 }, campaigns: { sent: 3, skipped: 1, failed: 0 } });
  });

  it("401s a missing, wrong or unprefixed token without draining anything", async () => {
    for (const auth of [undefined, "cron-secret-value", "Bearer wrong", "Bearer "]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    expect(drainOutbox).not.toHaveBeenCalled();
    expect(drainWhatsappStatus).not.toHaveBeenCalled();
  });

  it("401s when CRON_SECRET is unset — an unconfigured deployment is closed, not open", async () => {
    delete process.env.CRON_SECRET;
    expect((await GET(req("Bearer undefined"))).status).toBe(401);
    expect(drainOutbox).not.toHaveBeenCalled();
  });

  it("still drains WhatsApp when the email drain throws, and reports the failure as a 500", async () => {
    vi.mocked(drainOutbox).mockRejectedValueOnce(new Error("resend is down"));

    const res = await GET(req("Bearer cron-secret-value"));

    expect(drainWhatsappStatus).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      email: { error: "drain failed" }, whatsapp: { sent: 1, skipped: 0, failed: 0 }, campaigns: { sent: 3, skipped: 1, failed: 0 },
    });
  });

  it("reports a WhatsApp drain failure as a 500 without hiding the email result", async () => {
    vi.mocked(drainWhatsappStatus).mockRejectedValueOnce(new Error("boom"));

    const res = await GET(req("Bearer cron-secret-value"));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ email: { sent: 2, failed: 0 }, whatsapp: { error: "drain failed" }, campaigns: { sent: 3, skipped: 1, failed: 0 } });
  });

  it("reports a campaign drain failure as a 500 while the transactional drains still run", async () => {
    vi.mocked(drainCampaigns).mockRejectedValueOnce(new Error("boom"));

    const res = await GET(req("Bearer cron-secret-value"));

    expect(drainOutbox).toHaveBeenCalledTimes(1);
    expect(drainWhatsappStatus).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      email: { sent: 2, failed: 0 }, whatsapp: { sent: 1, skipped: 0, failed: 0 }, campaigns: { error: "drain failed" },
    });
  });
});
