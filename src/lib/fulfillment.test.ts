import { describe, it, expect } from "vitest";
import { fulfillmentLabel, transitionLabel } from "./fulfillment";

describe("fulfillmentLabel", () => {
  it("names each fulfilment type for the (English-only) dashboard", () => {
    expect(fulfillmentLabel("pickup")).toBe("Pickup");
    expect(fulfillmentLabel("delivery")).toBe("Delivery");
    expect(fulfillmentLabel("shipping")).toBe("Shipping");
  });
});

describe("transitionLabel", () => {
  it("calls out_for_delivery 'Mark shipped' for a shipped order and keeps delivery wording otherwise", () => {
    expect(transitionLabel("out_for_delivery", "shipping")).toBe("Mark shipped");
    expect(transitionLabel("out_for_delivery", "delivery")).toBe("Out for delivery");
    expect(transitionLabel("confirmed", "shipping")).toBe("Confirm");
    expect(transitionLabel("ready", "pickup")).toBe("Mark ready");
  });
});
