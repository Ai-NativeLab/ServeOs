import { describe, it, expect, vi, afterEach } from "vitest";
import { createRealtimeHub, type HubConnection } from "./realtime-hub";
import type { TenantEvent, TenantRealtimeConfig } from "./realtime";

const config = (token = "tok"): TenantRealtimeConfig => ({ url: "u", anonKey: "k", topic: "tenant:1", token });

function harness() {
  const connections: { token: () => string; emit: (e: TenantEvent) => void; status: (live: boolean) => void; closed: boolean }[] = [];
  const hub = createRealtimeHub((cfg, getToken, onEvent, onStatus): HubConnection => {
    const c = { token: getToken, emit: onEvent, status: onStatus, closed: false };
    connections.push(c);
    return { close: () => { c.closed = true; } };
  });
  return { hub, connections };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("realtime hub", () => {
  it("shares ONE connection per topic between every subscriber in the tab", () => {
    const { hub, connections } = harness();
    hub.join(config(), ["orders.changed"], () => {}, () => {});
    hub.join(config("other-token"), ["stock.changed"], () => {}, () => {});
    expect(connections).toHaveLength(1);
  });

  it("delivers an event only to the subscribers that asked for its type", () => {
    const { hub, connections } = harness();
    const a: string[] = [];
    const b: string[] = [];
    hub.join(config(), ["orders.changed"], (e) => a.push(e.type), () => {});
    hub.join(config(), ["stock.changed"], (e) => b.push(e.type), () => {});
    connections[0].emit({ type: "orders.changed", entityIds: ["1"] });
    expect(a).toEqual(["orders.changed"]);
    expect(b).toEqual([]);
  });

  it("tells every subscriber when the channel joins or drops, including one that arrives late", () => {
    const { hub, connections } = harness();
    const a: boolean[] = [];
    const b: boolean[] = [];
    hub.join(config(), ["orders.changed"], () => {}, (l) => a.push(l));
    connections[0].status(true);
    hub.join(config(), ["orders.changed"], () => {}, (l) => b.push(l));
    connections[0].status(false);
    expect(a).toEqual([true, false]);
    expect(b).toEqual([true, false]);
  });

  it("closes the connection when the last subscriber leaves, and opens a new one for the next", () => {
    const { hub, connections } = harness();
    const leaveA = hub.join(config(), ["orders.changed"], () => {}, () => {});
    const leaveB = hub.join(config(), ["orders.changed"], () => {}, () => {});
    leaveA();
    expect(connections[0].closed).toBe(false);
    leaveB();
    expect(connections[0].closed).toBe(true);
    hub.join(config(), ["orders.changed"], () => {}, () => {});
    expect(connections).toHaveLength(2);
  });

  it("offers the connection the newest token any subscriber brought", () => {
    const { hub, connections } = harness();
    hub.join(config("old"), ["orders.changed"], () => {}, () => {});
    expect(connections[0].token()).toBe("old");
    hub.join(config("fresh"), ["orders.changed"], () => {}, () => {});
    expect(connections[0].token()).toBe("fresh");
  });

  it("a subscriber that throws on an event does not stop the others from hearing it", () => {
    const { hub, connections } = harness();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const heard: string[] = [];
    hub.join(config(), ["orders.changed"], () => heard.push("first"), () => {});
    hub.join(config(), ["orders.changed"], () => { throw new Error("broken page"); }, () => {});
    hub.join(config(), ["orders.changed"], () => heard.push("last"), () => {});

    expect(() => connections[0].emit({ type: "orders.changed", entityIds: ["1"] })).not.toThrow();

    expect(heard).toEqual(["first", "last"]);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("a subscriber that throws on a status change does not stop the others from learning it", () => {
    const { hub, connections } = harness();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: boolean[] = [];
    hub.join(config(), ["orders.changed"], () => {}, () => { throw new Error("broken page"); });
    hub.join(config(), ["orders.changed"], () => {}, (l) => seen.push(l));

    expect(() => connections[0].status(true)).not.toThrow();
    expect(seen).toEqual([true]);
    // …and a late joiner whose own status handler throws still joins.
    expect(() => hub.join(config(), ["orders.changed"], () => {}, () => { throw new Error("broken"); })).not.toThrow();
    connections[0].emit({ type: "orders.changed", entityIds: [] });
  });

  it("a subscriber that has left hears nothing more, and leaving twice is harmless", () => {
    const { hub, connections } = harness();
    const heard: string[] = [];
    const leave = hub.join(config(), ["orders.changed"], () => heard.push("gone"), () => {});
    hub.join(config(), ["orders.changed"], () => heard.push("here"), () => {});
    leave();
    leave();
    connections[0].emit({ type: "orders.changed", entityIds: [] });
    expect(heard).toEqual(["here"]);
    expect(connections[0].closed).toBe(false);
  });

  it("keeps separate connections for separate topics", () => {
    const { hub, connections } = harness();
    hub.join(config(), ["orders.changed"], () => {}, () => {});
    hub.join({ ...config(), topic: "tenant:2" }, ["orders.changed"], () => {}, () => {});
    expect(connections).toHaveLength(2);
  });
});
