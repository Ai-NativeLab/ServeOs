import { FEED_VENDORS, type FeedVendor } from "@/lib/feeds/format";
import type { FeedsEnabledInput } from "@/server/feeds";

/** Each vendor's switch: only a ticked checkbox ("on") turns a feed on. */
export function feedsFormInput(formData: FormData): FeedsEnabledInput {
  return { meta: formData.get("meta") === "on", google: formData.get("google") === "on", tiktok: formData.get("tiktok") === "on" };
}

export function feedVendorFromForm(formData: FormData): FeedVendor | null {
  const v = formData.get("vendor");
  return FEED_VENDORS.find((x) => x === v) ?? null;
}
