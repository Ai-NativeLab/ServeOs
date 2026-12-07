import { describe, it, expect } from "vitest";
import { queueFulfilmentLabel, queueStatusLabel, queueNextAction } from "./queue";

describe("orders queue — fulfilment wording", () => {
  it("labels each fulfilment type for what it is", () => {
    expect(queueFulfilmentLabel("pickup")).toBe("Pickup");
    expect(queueFulfilmentLabel("delivery")).toBe("Delivery");
    expect(queueFulfilmentLabel("shipping")).toBe("Shipping");
  });

  it("calls a shipped order that left the store 'Shipped', not 'Out for delivery'", () => {
    expect(queueStatusLabel("out_for_delivery", "shipping")).toBe("Shipped");
    expect(queueStatusLabel("out_for_delivery", "delivery")).toBe("Out for delivery");
    expect(queueStatusLabel("ready", "shipping")).toBe("Ready");
  });
});

describe("orders queue — next action", () => {
  it("walks a shipped order through accept, prepare and ready like any other", () => {
    expect(queueNextAction("pending", "shipping")).toEqual({ to: "confirmed", label: "Accept" });
    expect(queueNextAction("confirmed", "shipping")).toEqual({ to: "preparing", label: "Start preparing" });
    expect(queueNextAction("preparing", "shipping")).toEqual({ to: "ready", label: "Mark ready" });
  });

  it("never offers 'Complete' on a ready shipped order — the server only lets it be shipped", () => {
    expect(queueNextAction("ready", "shipping")).toBeUndefined();
  });

  it("completes a shipped order once it has been shipped", () => {
    expect(queueNextAction("out_for_delivery", "shipping")).toEqual({ to: "completed", label: "Complete" });
  });

  it("leaves pickup and delivery exactly as before", () => {
    expect(queueNextAction("ready", "pickup")).toEqual({ to: "completed", label: "Complete" });
    expect(queueNextAction("ready", "delivery")).toEqual({ to: "completed", label: "Complete" });
    expect(queueNextAction("out_for_delivery", "delivery")).toEqual({ to: "completed", label: "Complete" });
    expect(queueNextAction("completed", "pickup")).toBeUndefined();
  });
});

describe("orders queue — courier states (S6)", () => {
  it("names them and offers no move: the courier advances them", () => {
    expect(queueStatusLabel("awaiting_pickup", "shipping")).toBe("Awaiting courier");
    expect(queueStatusLabel("in_delivery", "shipping")).toBe("With courier");
    expect(queueStatusLabel("delivered", "shipping")).toBe("Delivered");
    expect(queueStatusLabel("returned", "shipping")).toBe("Returned");
    for (const s of ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"]) {
      expect(queueNextAction(s, "shipping"), s).toBeUndefined();
    }
  });
});
