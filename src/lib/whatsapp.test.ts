import { describe, it, expect } from "vitest";
import { buildOrderWhatsappMessage, whatsappChatLink } from "./whatsapp";
import { createI18n } from "./i18n";

describe("buildOrderWhatsappMessage", () => {
  it("includes order number, fulfillment type, items, and total", () => {
    const msg = buildOrderWhatsappMessage({
      orderNumber: 42,
      fulfillmentType: "pickup",
      items: [{ quantity: 2, nameEn: "Margherita" }],
      total: "178.00",
    });
    expect(msg).toBe("Order #42\nPickup\n2x Margherita\nTotal: 178.00");
  });

  it("labels delivery orders", () => {
    const msg = buildOrderWhatsappMessage({
      orderNumber: 1, fulfillmentType: "delivery", items: [{ quantity: 1, nameEn: "Pie" }], total: "50.00",
    });
    expect(msg).toContain("Delivery");
  });

  it("caps long item lists and notes how many more", () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ quantity: 1, nameEn: `Item ${i + 1}` }));
    const msg = buildOrderWhatsappMessage({ orderNumber: 1, fulfillmentType: "delivery", items, total: "500.00" });
    expect(msg).toContain("+2 more item(s)");
    expect(msg).not.toContain("Item 9");
  });
});

describe("buildOrderWhatsappMessage in Arabic", () => {
  const ar = createI18n("ar");

  it("writes the whole message in Arabic, with the Arabic product names", () => {
    const msg = buildOrderWhatsappMessage({
      orderNumber: 42,
      fulfillmentType: "delivery",
      items: [{ quantity: 2, nameEn: "Margherita", nameAr: "مارجريتا" }, { quantity: 1, nameEn: "Cola", nameAr: "كولا" }],
      total: "178.00",
    }, ar);
    expect(msg).toBe("طلب رقم #42\nتوصيل\n2× مارجريتا\n1× كولا\nالإجمالي: 178.00");
    expect(msg).not.toMatch(/[A-Za-z]/);
  });

  it("falls back to the English name only where there is no Arabic one", () => {
    const msg = buildOrderWhatsappMessage({
      orderNumber: 1, fulfillmentType: "pickup",
      items: [{ quantity: 1, nameEn: "Tiramisu", nameAr: "" }, { quantity: 1, nameEn: "Cola" }],
      total: "50.00",
    }, ar);
    expect(msg).toContain("استلام من الفرع");
    expect(msg).toContain("1× Tiramisu");
    expect(msg).toContain("1× Cola");
  });

  it("counts the items it left out in proper Arabic", () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ quantity: 1, nameEn: `Item ${i}`, nameAr: `صنف ${i}` }));
    const more = (n: number) => buildOrderWhatsappMessage({ orderNumber: 1, fulfillmentType: "pickup", items: items(8 + n), total: "1" }, ar);
    expect(more(1)).toContain("+ صنف آخر");
    expect(more(2)).toContain("+ صنفان آخران");
    expect(more(5)).toContain("+ 5 أصناف أخرى");
    expect(more(12)).toContain("+ 12 صنفاً آخر");
  });

  it("stays English, and byte-identical, without a language", () => {
    const order = { orderNumber: 42, fulfillmentType: "pickup" as const, items: [{ quantity: 2, nameEn: "Margherita", nameAr: "مارجريتا" }], total: "178.00" };
    expect(buildOrderWhatsappMessage(order)).toBe("Order #42\nPickup\n2x Margherita\nTotal: 178.00");
    expect(buildOrderWhatsappMessage(order, createI18n("en"))).toBe(buildOrderWhatsappMessage(order));
  });
});

describe("whatsappChatLink", () => {
  it("builds a wa.me link with the number and URL-encoded text", () => {
    const link = whatsappChatLink("+201234567890", "hello world");
    expect(link).toBe("https://wa.me/201234567890?text=hello%20world");
  });
});

describe("buildOrderWhatsappMessage — shipping (S1)", () => {
  it("labels a shipped order as shipping, in either language", () => {
    const order = { orderNumber: 7, fulfillmentType: "shipping" as const, items: [{ quantity: 1, nameEn: "Shirt", nameAr: "قميص" }], total: "450.00" };
    expect(buildOrderWhatsappMessage(order).split("\n")[1]).toBe("Shipping");
    expect(buildOrderWhatsappMessage(order, createI18n("ar")).split("\n")[1]).toBe("شحن");
  });
});
