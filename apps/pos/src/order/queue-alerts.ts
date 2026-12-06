/**
 * When the online-orders queue should ring. Pure, so the rules are testable
 * without a till: the screen feeds it each refreshed list and plays the chime
 * when `fresh` is non-empty.
 */

type QueueOrder = { id: string; source: "walkin" | "online"; status: string };

/**
 * `seen` is null until the first list arrives: that list is the baseline, and
 * nothing in it rings — opening the queue must not announce orders that were
 * already waiting. After that, an order rings once, the first time it is seen,
 * and only if it is an online order still awaiting acceptance.
 *
 * `seen` only ever grows. The queue answers `[]` while the till is offline, and
 * forgetting on an empty list would re-ring every waiting order on reconnect.
 */
export function detectNewOnlineOrders(
  seen: ReadonlySet<string> | null,
  orders: readonly QueueOrder[],
): { seen: Set<string>; fresh: string[] } {
  const next = new Set(seen ?? []);
  const fresh: string[] = [];
  for (const o of orders) {
    if (next.has(o.id)) continue;
    next.add(o.id);
    if (seen !== null && o.source === "online" && o.status === "pending") fresh.push(o.id);
  }
  return { seen: next, fresh };
}

const MUTE_KEY = "pos.queue.muted";

type MuteStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** Per till, not per cashier: the speaker belongs to the counter it sits on. */
export function readQueueMuted(storage: MuteStorage | undefined): boolean {
  try {
    return storage?.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeQueueMuted(storage: MuteStorage | undefined, muted: boolean): void {
  try {
    storage?.setItem(MUTE_KEY, muted ? "1" : "0");
  } catch { /* the toggle still works for this session */ }
}
