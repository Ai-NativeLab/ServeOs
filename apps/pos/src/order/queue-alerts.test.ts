import { describe, it, expect } from "vitest";
import { detectNewOnlineOrders, readQueueMuted, writeQueueMuted } from "./queue-alerts";

const order = (id: string, source: "online" | "walkin" = "online", status = "pending") => ({ id, source, status });

describe("detectNewOnlineOrders", () => {
  it("treats the first load as the baseline — orders already in the queue do not ring", () => {
    const { fresh, seen } = detectNewOnlineOrders(null, [order("a"), order("b")]);
    expect(fresh).toEqual([]);
    expect([...seen].sort()).toEqual(["a", "b"]);
  });

  it("rings once for an online order that arrives after the baseline", () => {
    const base = detectNewOnlineOrders(null, [order("a")]).seen;
    const next = detectNewOnlineOrders(base, [order("a"), order("b")]);
    expect(next.fresh).toEqual(["b"]);
    expect(detectNewOnlineOrders(next.seen, [order("a"), order("b")]).fresh).toEqual([]);
  });

  it("never rings for a walk-in sale rung up on a till", () => {
    const base = detectNewOnlineOrders(null, []).seen;
    expect(detectNewOnlineOrders(base, [order("w", "walkin")]).fresh).toEqual([]);
  });

  it("does not ring for an online order first seen already past pending", () => {
    const base = detectNewOnlineOrders(null, []).seen;
    const next = detectNewOnlineOrders(base, [order("late", "online", "preparing")]);
    expect(next.fresh).toEqual([]);
    // …and it is remembered, so it cannot ring later either.
    expect(detectNewOnlineOrders(next.seen, [order("late", "online", "pending")]).fresh).toEqual([]);
  });

  it("does not treat an empty offline answer as a reason to re-ring everything on reconnect", () => {
    const base = detectNewOnlineOrders(null, [order("a")]).seen;
    const offline = detectNewOnlineOrders(base, []);
    expect(detectNewOnlineOrders(offline.seen, [order("a")]).fresh).toEqual([]);
  });
});

describe("queue mute preference", () => {
  function storage() {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  }

  it("is audible by default and remembers a mute", () => {
    const s = storage();
    expect(readQueueMuted(s)).toBe(false);
    writeQueueMuted(s, true);
    expect(readQueueMuted(s)).toBe(true);
    writeQueueMuted(s, false);
    expect(readQueueMuted(s)).toBe(false);
  });

  it("falls back to audible when storage is unavailable", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(readQueueMuted(broken)).toBe(false);
    expect(() => writeQueueMuted(broken, true)).not.toThrow();
    expect(readQueueMuted(undefined)).toBe(false);
  });
});
