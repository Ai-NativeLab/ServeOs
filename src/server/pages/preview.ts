/**
 * The page editor's one message into the preview iframe (#238), carried by
 * the theme customizer's bridge: scroll to the section being edited. Pure and
 * client-safe; origin-checked like the theme messages, and the id must look
 * like a section id before it goes anywhere near a selector.
 */
export const PAGES_PREVIEW_FOCUS = "serveos:pages-preview:focus";
const SECTION_ID = /^[a-z0-9]{6,24}$/;

export function focusTargetFromMessage(data: unknown, origin: string, dashboardOrigins: readonly string[]): string | null {
  if (!dashboardOrigins.includes(origin)) return null;
  if (typeof data !== "object" || data === null) return null;
  const msg = data as { type?: unknown; sectionId?: unknown };
  if (msg.type !== PAGES_PREVIEW_FOCUS || typeof msg.sectionId !== "string") return null;
  return SECTION_ID.test(msg.sectionId) ? msg.sectionId : null;
}
