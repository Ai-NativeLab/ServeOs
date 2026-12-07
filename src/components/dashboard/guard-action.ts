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
 * THE ERROR IS LOGGED before the toast (`console.error`, with `name`). The
 * toast is deliberately the same words for every failure, so without the log
 * the failure itself was gone: a genuine bug looked exactly like a dropped
 * connection, and neither left a trace. `name` says which action it was —
 * the caller passes it, because the callback is a closure and carries no
 * usable name of its own. After `unstable_rethrow`, so a redirect is never
 * logged as a failure.
 *
 * The same shape as ConfirmActionButton's catch, in one place. This only
 * guards the action's rejection — an error while RENDERING still reaches the
 * boundary, which is where a rendering bug belongs.
 */
export async function guardAction(
  action: () => Promise<void>,
  notify: (message: string) => void = toast.error,
  name = "server action",
): Promise<void> {
  try {
    await action();
  } catch (err) {
    unstable_rethrow(err);
    console.error(`[action] ${name} failed`, err);
    notify(ACTION_FAILED_MESSAGE);
  }
}
