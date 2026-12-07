import { after } from "next/server";
import { drainTrackingOutbox } from "./relay";
import { activeRelayProviders } from "./providers";

/**
 * Sends this tenant's queued purchase events once the response has gone out
 * (`after`, D8): checkout never waits on Meta or TikTok, and a failure here is
 * retried by the daily cron. Only the error's NAME is logged — never a payload
 * or a token.
 */
export function scheduleRelayDrain(tenantId: string): void {
  after(async () => {
    try {
      await drainTrackingOutbox(activeRelayProviders(), { tenantId });
    } catch (error) {
      console.error("tracking relay drain failed", { tenantId, error: error instanceof Error ? error.name : "unknown" });
    }
  });
}
