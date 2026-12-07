import { NextRequest, NextResponse } from "next/server";
import { activeEmailProvider } from "@/server/email";
import { drainOutbox } from "@/server/notifications/worker";
import { drainWhatsappStatus } from "@/server/whatsapp/status-worker";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { purgeStalePaymentProofs } from "@/server/payments/offline/proof-cleanup";
import { purgeCustomerSecurityData } from "@/server/customers/purge";
import { processBackInStockAllTenants, purgeClosedBackInStockRequests } from "@/server/stock-alerts/service";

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
  // G9: queue back-in-stock emails for products that came back through a path
  // with no hook of its own (refund/cancel restocks, inventory) BEFORE the
  // drain, so they leave on this same tick. Guarded: a sweep failure must not
  // stop the mail that is already queued.
  let backInStock: { notified: number } | { error: string };
  try {
    backInStock = await processBackInStockAllTenants();
  } catch (error) {
    console.error("back-in-stock sweep failed", error);
    backInStock = { error: "sweep_failed" };
  }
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
  // Same tick, same guard: back-in-stock requests closed 30+ days ago (each
  // holds a shopper's email address) are deleted.
  let backInStockPurge: { requests: number } | { error: string };
  try {
    backInStockPurge = await purgeClosedBackInStockRequests();
  } catch (error) {
    console.error("back-in-stock purge failed", error);
    backInStockPurge = { error: "purge_failed" };
  }
  return NextResponse.json({ email, whatsapp, paymentProofs, customerSecurity, backInStock, backInStockPurge });
}
