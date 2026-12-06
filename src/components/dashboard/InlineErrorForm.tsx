"use client";
import { useActionState, type ReactNode } from "react";
import { unstable_rethrow } from "next/navigation";

type ActionResult = void | { error: string };

/**
 * A form whose action may REFUSE and say why: when the action returns
 * `{ error }` (see domainErrorValue) the message is shown inside the form, and
 * what the user typed stays put.
 *
 * For actions that end in `redirect()` on success — the plain `<form action>`
 * they replace sent a plan-limit refusal to the dashboard's error page, where
 * production strips the message down to a digest. ToastForm cannot take their
 * place: its try/catch would swallow the redirect. Here everything thrown is
 * rethrown — `unstable_rethrow` for Next's own control flow (redirect,
 * notFound), plain `throw` for real failures, which still reach the error
 * boundary — so only a RETURNED refusal is rendered.
 */
export function InlineErrorForm({
  action, className, children,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  className?: string;
  children: ReactNode;
}) {
  const [state, formAction] = useActionState<ActionResult, FormData>(
    async (_previous, formData) => {
      try {
        return await action(formData);
      } catch (err) {
        unstable_rethrow(err);
        throw err;
      }
    },
    undefined,
  );

  return (
    <form action={formAction} className={className}>
      {state?.error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {state.error}
        </p>
      )}
      {children}
    </form>
  );
}
