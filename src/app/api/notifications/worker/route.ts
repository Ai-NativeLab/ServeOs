import { NextRequest, NextResponse } from "next/server";
import { purgeCheckoutPhoneCodes } from "@/server/risk/phone-confirmation";
import { activeEmailProvider } from "@/server/email";
import { drainOutbox } from "@/server/notifications/worker";
import { drainWhatsappStatus } from "@/server/whatsapp/status-worker";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { purgeStalePaymentProofs } from "@/server/payments/offline/proof-cleanup";
import { purgeCustomerSecurityData } from "@/server/customers/purge";
import { drainMissedOrderFollowUps, notConnectedSender, purgeMissedOrders, purgePlatformRateEvents } from "@/server/missed-orders";
import { buildTenantUrl } from "@/lib/urls";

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
  // Missed orders (G5, #228): follow-ups — the sender is the not-connected one
  // until WhatsApp connect (R3) supplies a real one, so every due follow-up is
  // recorded as skipped and nothing is sent — then the 30-day retention purge
  // of records not converted. Guarded like the steps above.
  let missedOrders: Record<string, unknown>;
  try {
    missedOrders = {
      followUps: await drainMissedOrderFollowUps(notConnectedSender, {
        restoreUrl: (slug, token) => buildTenantUrl(slug, `/checkout/restore?t=${encodeURIComponent(token)}`),
      }),
      purged: (await purgeMissedOrders()).deleted,
      // The cross-store limit ledger only ever looks back a day.
      platformRateEventsPurged: await purgePlatformRateEvents(),
      // Order protection (G6, #236): checkout phone codes live a day.
      checkoutPhoneCodesPurged: await purgeCheckoutPhoneCodes(),
    };
  } catch (error) {
    console.error("missed order follow-ups failed", error);
    missedOrders = { error: "missed_orders_failed" };
  }
  return NextResponse.json({ email, whatsapp, paymentProofs, customerSecurity, missedOrders });
}
