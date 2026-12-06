import { after } from "next/server";
import { redactedCause } from "@/lib/redacted-cause";

/** Something that can run a task once the response has gone out. Throws when
 *  there is no response to wait for. */
export type AfterScheduler = (task: () => Promise<void>) => void;

/**
 * Runs `task` AFTER the current response has been sent, so the caller's user
 * is never kept waiting on work they do not need the result of.
 *
 * In a Next request — a Route Handler or Server Function — this is `after()`
 * from `next/server`: the response goes out, and the platform keeps the
 * invocation alive until the task settles (bounded by the route's
 * maxDuration). Next's `after` throws when called outside a request scope, and
 * domain services are also called from tests and scripts where there is no
 * response at all; there the task simply runs inline and is awaited, which
 * keeps those callers deterministic.
 *
 * Either way the returned promise never rejects: a deferred task has nobody
 * left to report to, so its failure is logged under `label` instead.
 */
export function createAfterResponse(schedule: AfterScheduler) {
  return async function run(label: string, task: () => Promise<void>): Promise<void> {
    const guarded = async () => {
      try {
        await task();
      } catch (e) {
        console.error(`[after-response] ${label} failed`, redactedCause(e));
      }
    };
    try {
      schedule(guarded);
    } catch {
      await guarded();
    }
  };
}

let override: AfterScheduler | undefined;

/** Test seam: route deferred work through `scheduler` until the returned
 *  function is called. */
export function useAfterResponseScheduler(scheduler: AfterScheduler): () => void {
  override = scheduler;
  return () => { override = undefined; };
}

export const afterResponse = createAfterResponse((task) => {
  if (override) return override(task);
  after(task);
});
