/** Single-product landing pages (#239). Server-only. */
export { landingPages, type LandingPageRow } from "./schema";
export {
  landingPagesEnabled, defaultLandingDocument, createLandingPage, getLandingForEditor, saveLandingDraft, publishLanding,
  revertLanding, unpublishLanding, duplicateLanding, listLandingPages, getPublishedLanding, getLandingDraftBySlug,
  recordLandingView, isCountedVisitor, orderFormButtonLabel,
  type LandingSummary, type LandingEditorState, type LandingVisitor, type ServedLanding, type LandingStatus,
} from "./service";
export {
  LandingNotFoundError, InvalidLandingError, LandingSlugTakenError, LandingPagesUnavailableError, LandingPrescriptionProductError,
  LandingNeedsProductError,
} from "./errors";
export { releaseLandingPagesOfProduct } from "./product-removed";
