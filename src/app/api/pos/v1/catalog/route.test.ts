import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { withTenant } from "@/db/with-tenant";
import { seedPosContext } from "@/server/pos/test-helpers";
import { PosAuthError } from "@/server/pos/errors";
import { zatcaEgsUnits } from "@/server/fiscal/zatca/schema";
import { seedSaudiPos } from "@/server/fiscal/zatca/test-support/saudi-tenant";

/**
 * What the till learns about tax invoicing when it pulls its catalog. Only
 * `requirePosDevice` is faked — the seam that needs a live device token —
 * everything below the handler runs for real.
 */
vi.mock("@/server/pos/require-device", () => ({ requirePosDevice: vi.fn() }));

import { requirePosDevice } from "@/server/pos/require-device";
import { GET } from "./route";

type Seeded = Awaited<ReturnType<typeof seedPosContext>>;

async function catalogFor(pos: Seeded): Promise<Record<string, unknown>> {
  vi.mocked(requirePosDevice).mockResolvedValue({
    deviceId: pos.ctx.deviceId, tenantId: pos.tenantId, branchId: pos.branchId, createdByUserId: pos.ctx.cashierUserId,
  });
  const res = await GET(new NextRequest("http://localhost/api/pos/v1/catalog"));
  expect(res.status).toBe(200);
  return res.json();
}

describe("GET /api/pos/v1/catalog — the tax-invoice state the till caches", () => {
  it("tells a Saudi till its sales are being issued tax invoices", async () => {
    const body = await catalogFor(await seedSaudiPos());
    // `fiscalEnabled` is the ETA flag and stays what it was for a Saudi tenant.
    expect(body).toMatchObject({ zatcaInvoicing: "issuing", fiscalEnabled: false });
  });

  it("tells it invoicing is paused when no device can sign", async () => {
    const pos = await seedSaudiPos();
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }));
    expect(await catalogFor(pos)).toMatchObject({ zatcaInvoicing: "paused" });
  });

  it("says off to every till that is not a live Saudi one, and leaves the rest of the payload alone", async () => {
    const egyptian = await catalogFor(await seedPosContext("owner"));
    expect(egyptian.zatcaInvoicing).toBe("off");
    expect(Object.keys(egyptian).sort()).toEqual(
      ["catalogVersion", "fiscalEnabled", "menu", "pricing", "shiftPolicy", "syncedAt", "zatcaInvoicing"],
    );
    expect((await catalogFor(await seedSaudiPos({ activation: "pending" }))).zatcaInvoicing).toBe("off");
  });

  it("answers a request without a device token as before", async () => {
    vi.mocked(requirePosDevice).mockRejectedValue(new PosAuthError());
    const res = await GET(new NextRequest("http://localhost/api/pos/v1/catalog"));
    expect(res.status).toBe(401);
  });
});
