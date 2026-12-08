import { NextRequest, NextResponse } from "next/server";
import { activeEmailProvider } from "@/server/email";
import { drainOutbox } from "@/server/notifications/worker";
import { drainWhatsappStatus } from "@/server/whatsapp/status-worker";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { purgeStalePaymentProofs } from "@/server/payments/offline/proof-cleanup";
import { purgeCustomerSecurityData } from "@/server/customers/purge";
import { drainTrackingOutbox } from "@/server/tracking/relay";
import { activeRelayProviders } from "@/server/tracking/providers";
import { purgeTrackingData } from "@/server/tracking/retention";
import { rollUpAndPurgeFunnel } from "@/server/funnel/retention";

/**
 * The outbox drain, fired by Vercel Cron (vercel.json). CRON_SECRET-gated:
 * Vercel sends `Authorization: Bearer ${CRON_SECRET}`; anything else is 401.
 * Anyone triggering it early only makes queued mail leave sooner — but the
 * gate stays, because an open endpoint invites hammering the provider.
 *
 * The ETA fiscal drain used to ride this tick and no longer does: it owns
 * `/api/fiscal/worker`, driven every 15 minutes by a GitHub Actions schedule
 * (Vercel Hobby rejects sub-daily crons), because this route's daily 3am slot
 * leaves a receipt almost no margin inside ETA's 24-hour submission window.
 * See that route for the full reasoning and the go-live gate.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // One scheduled tick, two outboxes: transactional email and WhatsApp
  // order-status messages share the drain discipline (claim / attempt / back
  // off / alert) and the cron slot.
  const email = await drainOutbox(activeEmailProvider());
  const whatsapp = await drainWhatsappStatus(new CloudApiProvider());
  // Housekeeping on the same daily tick (the plan allows no further crons):
  // payment receipts never attached to an order after 24h, or replaced by a
  // newer upload, are deleted from storage. Guarded on its own — a storage
  // hiccup here must not turn a successful mail drain into a failed run.
  let paymentProofs: { deleted: number; failed: number } | { error: string };
  try {
    paymentProofs = await purgeStalePaymentProofs();
  } catch (error) {
    console.error("payment proof cleanup failed", error);
    paymentProofs = { error: "cleanup_failed" };
  }
  // Same tick, same guard: expired customer links and codes, and limit records
  // (with the client addresses they hold) older than any limit still counts.
  let customerSecurity: Awaited<ReturnType<typeof purgeCustomerSecurityData>> | { error: string };
  try {
    customerSecurity = await purgeCustomerSecurityData();
  } catch (error) {
    console.error("customer security data purge failed", error);
    customerSecurity = { error: "purge_failed" };
  }
  // G1: the relay's real retry cadence is /api/tracking/worker every five
  // minutes; this daily drain is the backstop if that schedule stops.
  let tracking: Awaited<ReturnType<typeof drainTrackingOutbox>> | { error: string };
  try {
    tracking = await drainTrackingOutbox(activeRelayProviders());
  } catch (error) {
    console.error("tracking relay drain failed", { error: error instanceof Error ? error.name : "unknown" });
    tracking = { error: "drain_failed" };
  }
  // G1 retention, same guard: shoppers' IP and browser cleared after 90 days,
  // finished relay payloads deleted after 30 (src/server/tracking/retention.ts).
  let trackingRetention: Awaited<ReturnType<typeof purgeTrackingData>> | { error: string };
  try {
    trackingRetention = await purgeTrackingData();
  } catch (error) {
    console.error("tracking data purge failed", { error: error instanceof Error ? error.name : "unknown" });
    trackingRetention = { error: "purge_failed" };
  }
  // G14: roll closed days into the funnel's daily tables, then delete raw
  // events older than 90 days (src/server/funnel/retention.ts).
  let funnel: Awaited<ReturnType<typeof rollUpAndPurgeFunnel>> | { error: string };
  try {
    funnel = await rollUpAndPurgeFunnel();
  } catch (error) {
    console.error("funnel rollup failed", { error: error instanceof Error ? error.name : "unknown" });
    funnel = { error: "rollup_failed" };
  }
  return NextResponse.json({ email, whatsapp, paymentProofs, customerSecurity, tracking, trackingRetention, funnel });
}
