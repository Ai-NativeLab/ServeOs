import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// Everything on the tick is stubbed: this pins the wiring of the custom-domain
// check (#234) — that it runs, and that its failure cannot fail the mail drain.
const m = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("@/server/email", () => ({ activeEmailProvider: () => ({}) }));
vi.mock("@/server/notifications/worker", () => ({ drainOutbox: async () => ({ sent: 0, failed: 0 }) }));
vi.mock("@/server/whatsapp/status-worker", () => ({ drainWhatsappStatus: async () => ({ sent: 0, failed: 0 }) }));
vi.mock("@/server/whatsapp/cloud-api-provider", () => ({ CloudApiProvider: class {} }));
vi.mock("@/server/payments/offline/proof-cleanup", () => ({ purgeStalePaymentProofs: async () => ({ deleted: 0, failed: 0 }) }));
vi.mock("@/server/customers/purge", () => ({ purgeCustomerSecurityData: async () => ({ tokens: 0, codes: 0, rateEvents: 0 }) }));
vi.mock("@/server/domains/active-provider", () => ({ activeDomainProvider: () => null }));
vi.mock("@/server/domains/sweep", () => ({ checkAllCustomDomains: m.check }));

const { GET } = await import("./route");

const call = () => GET(new NextRequest("https://app.serveos.tech/api/notifications/worker", {
  headers: { authorization: "Bearer test-cron-secret" },
}));

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  m.check.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("daily worker tick", () => {
  it("runs the custom-domain check and reports it", async () => {
    m.check.mockResolvedValue({ checked: 2, disabled: 0, alerted: 1, failed: 0 });
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).customDomains).toEqual({ checked: 2, disabled: 0, alerted: 1, failed: 0 });
    expect(m.check).toHaveBeenCalledWith(null, { root: expect.any(String) });
  });

  it("contains a failed domain check so the mail drain still succeeds", async () => {
    m.check.mockRejectedValue(new Error("provider down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.customDomains).toEqual({ error: "domain_check_failed" });
    expect(body.email).toEqual({ sent: 0, failed: 0 });
  });

  it("still refuses a request without the cron secret", async () => {
    const res = await GET(new NextRequest("https://app.serveos.tech/api/notifications/worker"));
    expect(res.status).toBe(401);
    expect(m.check).not.toHaveBeenCalled();
  });
});
