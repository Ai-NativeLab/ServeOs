import { describe, it, expect } from "vitest";
import { toWhatsappNumber, customerOrderWhatsappLink, buildCustomerOrderMessage } from "./whatsapp";

describe("toWhatsappNumber", () => {
  it("turns an Egyptian mobile in any stored form into international digits", () => {
    expect(toWhatsappNumber("01012345678", "EG")).toBe("201012345678");
    expect(toWhatsappNumber("+201012345678", "EG")).toBe("201012345678");
    expect(toWhatsappNumber("00201012345678", "EG")).toBe("201012345678");
    // A WhatsApp order stores the wa_id: already international, no plus.
    expect(toWhatsappNumber("201012345678", "EG")).toBe("201012345678");
    expect(toWhatsappNumber(" 010 1234-5678 ", "EG")).toBe("201012345678");
    expect(toWhatsappNumber("٠١٠١٢٣٤٥٦٧٨", "EG")).toBe("201012345678");
  });

  it("does the same for a Saudi mobile", () => {
    expect(toWhatsappNumber("0512345678", "SA")).toBe("966512345678");
    expect(toWhatsappNumber("+966512345678", "SA")).toBe("966512345678");
    expect(toWhatsappNumber("966512345678", "SA")).toBe("966512345678");
  });

  it("keeps a foreign number that carries its own country code", () => {
    expect(toWhatsappNumber("+971501234567", "EG")).toBe("971501234567");
    expect(toWhatsappNumber("00971501234567", "EG")).toBe("971501234567");
  });

  it("returns null when there is nobody to message", () => {
    expect(toWhatsappNumber("000000000", "EG")).toBeNull(); // the POS walk-in sentinel
    expect(toWhatsappNumber("", "EG")).toBeNull();
    expect(toWhatsappNumber("abc", "EG")).toBeNull();
    expect(toWhatsappNumber("12345", "EG")).toBeNull();
    expect(toWhatsappNumber(null, "EG")).toBeNull();
    expect(toWhatsappNumber("0000000000000", "EG")).toBeNull();
  });
});

describe("customerOrderWhatsappLink", () => {
  const order = { orderNumber: 42, customerName: "Mona Hassan", customerPhone: "01012345678" };

  it("is a click-to-chat link to the customer with a message naming the store and the order", () => {
    const link = customerOrderWhatsappLink(order, { name: "Roma Kitchen", country: "EG", defaultLocale: "en" });
    expect(link).not.toBeNull();
    const url = new URL(link!);
    expect(url.origin + url.pathname).toBe("https://wa.me/201012345678");
    const text = url.searchParams.get("text")!;
    expect(text).toContain("Mona Hassan");
    expect(text).toContain("Roma Kitchen");
    expect(text).toContain("#42");
  });

  it("writes the message in Arabic for an Arabic store", () => {
    const text = buildCustomerOrderMessage(order, { name: "مطعم روما", defaultLocale: "ar" });
    expect(text).toContain("مرحباً");
    expect(text).toContain("مطعم روما");
    expect(text).toContain("#42");
    expect(text).not.toMatch(/hello/i);
  });

  it("is null for a walk-in sale", () => {
    expect(customerOrderWhatsappLink({ ...order, customerPhone: "000000000" }, { name: "Roma", country: "EG", defaultLocale: "en" })).toBeNull();
  });
});
