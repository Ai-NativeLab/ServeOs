import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The daily tick's G1 housekeeping: the tracking retention purge runs beside
 * the other purges, and its failure is reported without failing the tick.
 * Every job is faked; each has its own suite.
 */
vi.mock("@/server/email", () => ({ activeEmailProvider: vi.fn(() => ({})) }));
vi.mock("@/server/notifications/worker", () => ({ drainOutbox: vi.fn(async () => ({ sent: 0, failed: 0 })) }));
vi.mock("@/server/whatsapp/status-worker", () => ({ drainWhatsappStatus: vi.fn(async () => ({ sent: 0 })) }));
vi.mock("@/server/whatsapp/cloud-api-provider", () => ({ CloudApiProvider: class {} }));
vi.mock("@/server/payments/offline/proof-cleanup", () => ({ purgeStalePaymentProofs: vi.fn(async () => ({ deleted: 0, failed: 0 })) }));
vi.mock("@/server/customers/purge", () => ({ purgeCustomerSecurityData: vi.fn(async () => ({ tokens: 0, codes: 0, rateEvents: 0 })) }));
vi.mock("@/server/tracking/relay", () => ({ drainTrackingOutbox: vi.fn(async () => ({ sent: 0, failed: 0, skipped: 0 })) }));
vi.mock("@/server/tracking/retention", () => ({ purgeTrackingData: vi.fn(async () => ({ attributionsCleared: 3, outboxDeleted: 4 })) }));

import { GET } from "./route";
import { purgeTrackingData } from "@/server/tracking/retention";

const req = () => new NextRequest("http://localhost/api/notifications/worker", { headers: { authorization: "Bearer s" } });
const ORIGINAL = process.env.CRON_SECRET;
beforeEach(() => { process.env.CRON_SECRET = "s"; });
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe("GET /api/notifications/worker — tracking retention", () => {
  it("runs the tracking retention purge on the daily tick", async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect((await res.json()).trackingRetention).toEqual({ attributionsCleared: 3, outboxDeleted: 4 });
  });

  it("reports a failed purge without failing the tick", async () => {
    vi.mocked(purgeTrackingData).mockRejectedValueOnce(new Error("db down"));
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect((await res.json()).trackingRetention).toEqual({ error: "purge_failed" });
  });
});
