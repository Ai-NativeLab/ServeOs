/** Customer messaging (#229): order emails, marketing consent, segments,
 *  campaigns and their results. See docs/moai/specs/2026-12-09-customer-messaging-design.md. */
export {
  getMessagingSettings, updateMessagingSettings, DEFAULT_MESSAGING_SETTINGS,
  type MessagingSettings, type MessagingActor,
} from "./settings";
export { enqueueOrderEmail, renderOrderUpdateEmail, type OrderEmailEvent } from "./order-emails";
export {
  recordCheckoutConsent, withdrawConsent, unsubscribeByToken, consentCounts, consentWording,
  marketingWhatsappOffered, type UnsubscribeResult,
} from "./consent";
export type { MarketingChannel, MarketingConsent } from "./schema";
export {
  resolveSegment, countSegment, parseSegment, describeSegment,
  type Segment, type SegmentRecipient,
} from "./segments";
export {
  createCampaign, listCampaigns, getCampaign, previewCampaign, scheduleCampaign, cancelCampaign,
  listMarketingTemplates, type CampaignInput, type CampaignPreview,
} from "./campaigns";
export { drainCampaigns, inQuietHours } from "./campaign-worker";
export { MessagingError } from "./errors";
export { campaignResults, type CampaignResults } from "./results";
