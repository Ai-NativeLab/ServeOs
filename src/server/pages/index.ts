/**
 * Storefront sections and pages (#238). `sections.ts` is pure and may be
 * imported by client components directly (`@/server/pages/sections`). This
 * barrel is server-only.
 */
export { storefrontPages, type StorefrontPageRow } from "./schema";
export {
  listPages, getPageForEditor, ensureHomePage, ensurePolicyPage, createCustomPage, savePageDraft, discardPageDraft,
  publishPage, revertPage, unpublishPage, deleteCustomPage, getPublishedHome, getPublishedPage, getPageDraft,
  listFooterPages, isValidCustomSlug, mediaBaseFor, RESERVED_SLUGS,
  type PageSummary, type PageEditorState, type PageStatus, type ServedPage, type FooterPage, type CustomPageInput,
} from "./service";
export {
  InvalidPageError, PageNotFoundError, NoPageDraftError, NothingToRevertPageError, PageNotPublishedError,
  InvalidPageSlugError, PageSlugTakenError, NotACustomPageError, CustomPageLimitError,
} from "./errors";
export {
  SECTION_TYPES, PAGE_KINDS, POLICY_SLUGS, HOME_SLUG, MAX_SECTIONS, parsePageDocument, storedPageDocument,
  defaultDocument, emptySection, sectionChanges, storePagePath, parseVideoUrl, videoEmbedSrc,
  type Section, type SectionType, type SectionSettings, type PageDocument, type PageKind, type PolicySlug, type SectionChange,
} from "./sections";
