import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";

/** What the operator is told when an action fails for a reason they cannot act
 *  on. Deliberately the same words as ConfirmActionButton and ToastForm. */
export const ACTION_FAILED_MESSAGE = "Something went wrong. Please try again.";

/**
 * Runs a server-action call so that a REJECTION becomes a toast instead of
 * reaching the error boundary (#159).
 *
 * An error thrown inside `startTransition` bubbles to the nearest boundary —
 * for the dashboard that is `app/dashboard/error.tsx`, which replaces the
 * whole page, along with any dialog the operator had half-filled. Actions
 * RETURN `{ error }` for domain refusals, but anything else they hit (a
 * dropped connection, a failed deploy mid-request, a bug) rejects, and the
 * client cannot tell those apart: the error arrives stripped of its class and,
 * in production, of its message.
 *
 * `unstable_rethrow` goes FIRST and must stay first: `redirect()` and
 * `notFound()` work by throwing, and the action's permission gate redirects an
 * expired session to /login and a revoked permission to the denial screen
 * (#172). Toasting before rethrowing would swallow that navigation into
 * "Something went wrong".
 *
 * The same shape as ConfirmActionButton's catch, in one place. This only
 * guards the action's rejection — an error while RENDERING still reaches the
 * boundary, which is where a rendering bug belongs.
 */
export async function guardAction(
  action: () => Promise<void>,
  notify: (message: string) => void = toast.error,
): Promise<void> {
  try {
    await action();
  } catch (err) {
    unstable_rethrow(err);
    notify(ACTION_FAILED_MESSAGE);
  }
}
