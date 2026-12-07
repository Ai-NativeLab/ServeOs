import type { NextRequest } from "next/server";
import { ingestCourierWebhook } from "@/server/shipping/couriers/sync";

/**
 * Courier status webhooks (S6, D6): one URL per merchant courier account,
 * `/api/couriers/<courier>/webhook/<endpointKey>`. Thin: the service resolves
 * the tenant from the endpoint key, verifies the courier's authentication and
 * applies the events.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ courier: string; endpointKey: string }> }) {
  const { courier, endpointKey } = await params;
  const res = await ingestCourierWebhook(courier, endpointKey, req.headers, await req.text());
  return new Response(res.body, { status: res.status, headers: { "Content-Type": res.contentType } });
}
