import { describe, it, expect } from "vitest";
import { nextStatuses, canTransition } from "./state-machine";

describe("order state machine", () => {
  it("pending can go to confirmed/rejected/cancelled", () => {
    expect(nextStatuses("pending", "delivery").sort()).toEqual(["cancelled", "confirmed", "rejected"]);
  });
  it("ready → out_for_delivery for delivery, → completed for pickup", () => {
    expect(canTransition("ready", "out_for_delivery", "delivery")).toBe(true);
    expect(canTransition("ready", "out_for_delivery", "pickup")).toBe(false);
    expect(canTransition("ready", "completed", "pickup")).toBe(true);
    expect(canTransition("ready", "completed", "delivery")).toBe(false);
  });
  it("pickup never enters out_for_delivery", () => {
    expect(nextStatuses("ready", "pickup")).not.toContain("out_for_delivery");
  });
  it("terminal states have no transitions", () => {
    for (const s of ["completed", "rejected", "cancelled"] as const) {
      expect(nextStatuses(s, "delivery")).toEqual([]);
    }
  });
  it("rejects illegal jumps", () => {
    expect(canTransition("pending", "completed", "pickup")).toBe(false);
    expect(canTransition("confirmed", "rejected", "delivery")).toBe(false);
  });
});

describe("shipping orders (S1)", () => {
  it("take the delivery path: out_for_delivery stands for 'shipped' until courier states (S6)", () => {
    expect(nextStatuses("ready", "shipping")).toEqual(["out_for_delivery", "cancelled"]);
    expect(canTransition("ready", "completed", "shipping")).toBe(false);
    expect(nextStatuses("out_for_delivery", "shipping")).toEqual(["completed", "cancelled"]);
  });

  it("gain no new states — every other step matches delivery", () => {
    for (const s of ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "rejected", "cancelled"] as const) {
      expect(nextStatuses(s, "shipping"), s).toEqual(nextStatuses(s, "delivery"));
    }
  });
});

describe("courier states (S6) — only a shipped order with a shipment reaches them", () => {
  const ship = { hasShipment: true };

  it("sending to the courier: confirmed, preparing or ready → awaiting_pickup", () => {
    for (const s of ["confirmed", "preparing", "ready"] as const) {
      expect(canTransition(s, "awaiting_pickup", "shipping", ship), s).toBe(true);
      expect(canTransition(s, "awaiting_pickup", "shipping"), `${s} without shipment`).toBe(false);
    }
    expect(canTransition("pending", "awaiting_pickup", "shipping", ship)).toBe(false);
  });

  it("the courier path: awaiting_pickup → in_delivery → delivered, or returning → returned", () => {
    expect(nextStatuses("awaiting_pickup", "shipping", ship).sort()).toEqual(["cancelled", "delivered", "in_delivery", "returning"]);
    expect(nextStatuses("in_delivery", "shipping", ship).sort()).toEqual(["delivered", "returning"]);
    expect(nextStatuses("returning", "shipping", ship)).toEqual(["returned"]);
    expect(nextStatuses("delivered", "shipping", ship)).toEqual([]);
    expect(nextStatuses("returned", "shipping", ship)).toEqual([]);
  });

  it("an order sent to a courier can no longer be shipped by hand", () => {
    expect(nextStatuses("ready", "shipping", ship)).not.toContain("out_for_delivery");
    expect(canTransition("in_delivery", "cancelled", "shipping", ship)).toBe(false);
  });

  it("pickup, delivery and restaurant orders never reach a courier state, shipment or not", () => {
    const courierStates = ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"] as const;
    const all = ["pending", "confirmed", "preparing", "ready", "out_for_delivery", "completed", "rejected", "cancelled", ...courierStates] as const;
    for (const f of ["pickup", "delivery"] as const) {
      for (const from of all) {
        for (const to of courierStates) {
          expect(canTransition(from, to, f, ship), `${f} ${from}→${to}`).toBe(false);
        }
        expect(nextStatuses(from, f, ship), `${f} ${from}`).toEqual(nextStatuses(from, f));
      }
    }
  });

  it("without a shipment, courier states are dead ends for every fulfilment", () => {
    for (const s of ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"] as const) {
      expect(nextStatuses(s, "shipping")).toEqual([]);
    }
  });
});
