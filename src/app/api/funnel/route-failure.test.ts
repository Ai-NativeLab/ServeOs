import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

// The write itself fails (a dropped connection): the beacon still answers
// 204, says nothing, and logs the failure for the platform.
vi.mock("@/server/funnel/record", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/funnel/record")>()),
  recordBeaconEvent: async () => { throw new Error("connection terminated"); },
}));

const { POST } = await import("./route");
const { issuePageToken } = await import("@/server/funnel/keys");
const { seedTrackingStore } = await import("@/server/tracking/test-helpers");

const VID = "11111111-1111-4111-8111-111111111111";

describe("POST /api/funnel when the database write fails", () => {
  it("answers 204 and logs it", async () => {
    const { tenant, pizza } = await seedTrackingStore("bc-dbfail");
    const k = await issuePageToken(tenant.id, VID);
    const host = "bc-dbfail.serveos.localhost:3000";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await POST(new NextRequest(`http://${host}/api/funnel`, {
        method: "POST", body: JSON.stringify({ e: "product_view", p: pizza.id, k }),
        headers: { host, "x-surface": "storefront", "x-tenant-slug": "bc-dbfail", origin: `http://${host}`, cookie: `serveos_vid=${VID}` },
      }));
      expect(res.status).toBe(204);
      expect(log).toHaveBeenCalledWith("funnel beacon not recorded", { error: "Error" });
    } finally {
      log.mockRestore();
    }
  });
});
