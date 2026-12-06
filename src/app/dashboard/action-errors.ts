import { DomainError } from "@/shared/errors";

/**
 * Converts a caught DomainError into a value a server action can return.
 *
 * Thrown errors do not cross the RSC boundary intact — the class identity is
 * lost and production strips the message down to a digest — so ToastForm can
 * only show the domain's localized message if the action returns it as data.
 * Anything that is not a DomainError rethrows: those are bugs, not operator
 * feedback. On the client the caller decides what a rejection becomes —
 * `useActionTransition` / `guardAction` turn it into a generic toast (#159).
 *
 * DO NOT "simplify" a catch that calls this into one that returns an error for
 * everything. Actions call their `require*Permission` helper INSIDE the try,
 * and that helper signals both "no session" and "permission refused" by
 * THROWING `redirect()` (to /login and to the denial screen, #172). Those
 * navigations happen only because the `throw e` below lets them escape.
 * Pinned in purchasing-actions.test.ts.
 */
export function domainErrorValue(e: unknown): { error: string } {
  // TODO(i18n): the locale is hardcoded. Domain errors carry Arabic text too
  // (e.g. the `messageFor("ar")` strings in purchasing/errors.ts), but nothing
  // here knows the operator's language, so those are unreachable from a
  // dashboard action today. Do not assume Arabic works because it is written.
  if (e instanceof DomainError) return { error: e.messageFor("en") };
  throw e;
}
