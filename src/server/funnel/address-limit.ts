/**
 * Best-effort per-client-address limit for the funnel beacon (G14, spec A5):
 * an in-process fixed window per address. It stores nothing — no address
 * reaches the database — so it holds per server instance only; the durable
 * limit is the per-visitor count on the events table.
 */
export const ADDRESS_EVENTS_PER_MINUTE = 300;
const WINDOW_MS = 60_000;
const MAX_TRACKED = 10_000;

const windows = new Map<string, { start: number; count: number }>();

export function addressAllowed(address: string | null, now = Date.now()): boolean {
  if (!address) return true;
  const w = windows.get(address);
  if (!w || now - w.start >= WINDOW_MS) {
    if (windows.size >= MAX_TRACKED) {
      for (const [k, v] of windows) if (now - v.start >= WINDOW_MS) windows.delete(k);
      if (windows.size >= MAX_TRACKED) windows.clear();
    }
    windows.set(address, { start: now, count: 1 });
    return true;
  }
  w.count += 1;
  return w.count <= ADDRESS_EVENTS_PER_MINUTE;
}

/** Tests only. */
export function resetAddressLimits(): void {
  windows.clear();
}
