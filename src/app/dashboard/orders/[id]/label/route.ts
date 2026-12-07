import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireOrdersPermission } from "../../../orders-permission";
import { getShipmentLabel } from "@/server/shipping/couriers/send";
import { CourierError } from "@/server/shipping/couriers/errors";

/** The courier's airway bill for this order, as a PDF, fetched on demand (not stored). */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { tenantId } = await requireOrdersPermission();
  const { id } = await ctx.params;
  try {
    const { label, trackingNumber } = await getShipmentLabel(tenantId, id);
    return new NextResponse(new Uint8Array(label.bytes), {
      headers: {
        "Content-Type": label.contentType,
        "Content-Disposition": `inline; filename="awb-${trackingNumber.replace(/[^A-Za-z0-9_-]/g, "")}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof CourierError) return NextResponse.json({ error: e.message }, { status: 422 });
    throw e;
  }
}
