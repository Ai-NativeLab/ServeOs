import type { TrackingSettingsInput } from "@/server/tracking";

/** The form's fields, read as strings; the service validates them. */
export function trackingFormInput(formData: FormData): TrackingSettingsInput {
  const s = (k: string) => String(formData.get(k) ?? "");
  return {
    metaPixelId: s("metaPixelId"),
    metaCapiToken: s("metaCapiToken"),
    removeMetaCapiToken: formData.get("removeMetaCapiToken") === "on",
    metaTestEventCode: s("metaTestEventCode"),
    tiktokPixelId: s("tiktokPixelId"),
    tiktokEventsToken: s("tiktokEventsToken"),
    removeTiktokEventsToken: formData.get("removeTiktokEventsToken") === "on",
    snapPixelId: s("snapPixelId"),
    ga4MeasurementId: s("ga4MeasurementId"),
    gtmContainerId: s("gtmContainerId"),
    purchaseTrigger: formData.get("purchaseTrigger") === "completed" ? "completed" : "placed",
  };
}
