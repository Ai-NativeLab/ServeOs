import { describe, it, expect, vi, afterEach } from "vitest";
import { emitStorefrontEvent, drainQueuedEvents, purchaseEventId, itemsValue, catalogItemId } from "./events";

describe("catalogItemId", () => {
  it("is the variant id when a variant is chosen and the product id otherwise, as in the catalog feeds", () => {
    expect(catalogItemId({ productId: "p", variantId: "v" })).toBe("v");
    expect(catalogItemId({ productId: "p", variantId: null })).toBe("p");
    expect(catalogItemId({ productId: "p" })).toBe("p");
  });
});

function fakeWindow() {
  const dispatched: string[] = [];
  const store = new Map<string, string>();
  vi.stubGlobal("window", {
    dispatchEvent: (e: Event) => { dispatched.push(e.type); return true; },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  });
  vi.stubGlobal("CustomEvent", class extends Event {});
  return { dispatched };
}

afterEach(() => vi.unstubAllGlobals());

describe("storefront events", () => {
  it("does nothing on the server", () => {
    expect(emitStorefrontEvent({ name: "page_view" })).toBeNull();
    expect(drainQueuedEvents()).toEqual([]);
  });

  it("queues each event with its own id and announces it", () => {
    const { dispatched } = fakeWindow();
    const a = emitStorefrontEvent({ name: "page_view" })!;
    const b = emitStorefrontEvent({ name: "page_view" })!;
    expect(a.eventId).not.toBe(b.eventId);
    expect(dispatched).toEqual(["serveos-track", "serveos-track"]);
    expect(drainQueuedEvents().map((e) => e.eventId)).toEqual([a.eventId, b.eventId]);
    expect(drainQueuedEvents()).toEqual([]);
  });

  it("gives a purchase the deterministic id the server relay also derives", () => {
    fakeWindow();
    const e = emitStorefrontEvent({ name: "purchase", items: [], value: 0, orderId: "o-1" })!;
    expect(e.eventId).toBe(purchaseEventId("o-1"));
    expect(purchaseEventId("o-1")).toBe("purchase-o-1");
  });

  it("caps the queue so a page that never gets consent cannot grow it without bound", () => {
    fakeWindow();
    for (let i = 0; i < 80; i++) emitStorefrontEvent({ name: "page_view" });
    expect(drainQueuedEvents()).toHaveLength(50);
  });

  it("values items to the cent", () => {
    expect(itemsValue([{ id: "a", name: "A", price: 10.1, quantity: 3 }])).toBe(30.3);
  });

  it("an add to cart from the storefront cart emits add_to_cart with the line's price and quantity", async () => {
    fakeWindow();
    const { addLine, updateSimpleProductQuantity } = await import("@/app/_components/cart");
    addLine("b1", { productId: "p1", nameEn: "Pizza", nameAr: "بيتزا", quantity: 2, unitPrice: 50, selectedOptionIds: [], modifierSummaryEn: "" });
    updateSimpleProductQuantity("b1", { id: "p2", nameEn: "Cola", nameAr: "كولا", effectivePrice: 10 }, 1);
    updateSimpleProductQuantity("b1", { id: "p2", nameEn: "Cola", nameAr: "كولا", effectivePrice: 10 }, -1);
    const events = drainQueuedEvents();
    expect(events.map((e) => e.name)).toEqual(["add_to_cart", "add_to_cart"]);
    expect(events[0]).toMatchObject({ items: [{ id: "p1", name: "Pizza", price: 50, quantity: 2 }], value: 100 });
    expect(events[1]).toMatchObject({ items: [{ id: "p2", name: "Cola", price: 10, quantity: 1 }], value: 10 });
  });
});
