"use client";
import { useTransition } from "react";
import { guardAction } from "./guard-action";

/**
 * `useTransition` for a callback that awaits a server action. Same tuple, same
 * call shape — `startTransition(async () => { … })` — but a rejection inside
 * the callback is a toast, not the dashboard error boundary. See `guardAction`
 * for why, and for why framework redirects still pass through.
 *
 * Use this, not a bare `useTransition`, whenever the callback calls an action.
 *
 * `name` is the action this transition runs (`"sendPo"`, `"postReceipt"`); it
 * is what the console line for a rejection says failed. Required: a rejection
 * logged without it cannot be told from any other.
 */
export function useActionTransition(name: string): [pending: boolean, startTransition: (action: () => Promise<void>) => void] {
  const [pending, startTransition] = useTransition();
  return [pending, (action) => startTransition(() => guardAction(action, undefined, name))];
}
