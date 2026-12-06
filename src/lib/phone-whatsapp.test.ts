import { describe, it, expect } from "vitest";
import { toWhatsappId } from "./phone";

describe("toWhatsappId", () => {
  it("turns an Egyptian national mobile into the bare international digits WhatsApp expects", () => {
    expect(toWhatsappId("01012345678", "EG")).toBe("201012345678");
  });

  it("accepts the +20 and 0020 international forms", () => {
    expect(toWhatsappId("+201012345678", "EG")).toBe("201012345678");
    expect(toWhatsappId("00201012345678", "EG")).toBe("201012345678");
  });

  it("handles Saudi mobiles in national and international form", () => {
    expect(toWhatsappId("0512345678", "SA")).toBe("966512345678");
    expect(toWhatsappId("+966512345678", "SA")).toBe("966512345678");
  });

  it("normalises Arabic-Indic digits and separators first", () => {
    expect(toWhatsappId("٠١٠ ١٢٣٤-٥٦٧٨", "EG")).toBe("201012345678");
  });

  it("returns null for the POS walk-in sentinel — an anonymous sale has nobody to message", () => {
    expect(toWhatsappId("000000000", "EG")).toBeNull();
  });

  it("returns null for anything that is not a valid mobile for the tenant's country", () => {
    expect(toWhatsappId("12345", "EG")).toBeNull();
    expect(toWhatsappId("", "EG")).toBeNull();
    expect(toWhatsappId("0512345678", "EG")).toBeNull();
  });
});
