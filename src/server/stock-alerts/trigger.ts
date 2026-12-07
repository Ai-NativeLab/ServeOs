import { activeEmailProvider } from "@/server/email";
import { drainOutbox } from "@/server/notifications/worker";
import { processBackInStock } from "./service";

/**
 * After a merchant changed stock, publishing or prices from the dashboard:
 * queue any back-in-stock emails now due and send this store's queue right
 * away. Best-effort — a failure here must never fail the merchant's edit; the
 * daily worker tick runs the same sweep and drain for every store.
 */
export async function notifyBackInStockNow(tenantId: string): Promise<void> {
  try {
    const { notified } = await processBackInStock(tenantId);
    if (notified > 0) await drainOutbox(activeEmailProvider(), { tenantIds: [tenantId], limitPerTenant: 50 });
  } catch (error) {
    console.error("back-in-stock sweep failed", { tenantId, error });
  }
}
