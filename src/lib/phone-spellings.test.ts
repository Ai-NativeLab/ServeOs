import { describe, it, expect } from "vitest";
import { normalizePhone, phoneKey, phoneKeySpellings } from "./phone";

/**
 * The stored spellings of one phone key (G6 review fix): what lets the order
 * queries reach the (tenant_id, customer_phone, placed_at) index under
 * row-level security, where customer_phone_key() cannot be an index condition.
 */
describe("phoneKeySpellings", () => {
  it("every spelling reduces to the key", () => {
    for (const key of ["1012345678", "501234567", "971501234567", "447700900123"]) {
      for (const s of phoneKeySpellings(key)) expect(phoneKey(s)).toBe(key);
    }
  });

  it("covers how orders store a number: national, international, 00-prefixed, and a WhatsApp id", () => {
    const typed = [
      "01012345678", "+201012345678", "00201012345678", "+20 101 234 5678", "٠١٠١٢٣٤٥٦٧٨", "201012345678",
      "0501234567", "+966501234567", "00966501234567", "966501234567",
      "+971501234567", "00971501234567", "+447700900123",
    ];
    for (const raw of typed) {
      const stored = normalizePhone(raw);
      expect(phoneKeySpellings(phoneKey(stored))).toContain(stored);
    }
  });

  it("is empty for no key", () => {
    expect(phoneKeySpellings("")).toEqual([]);
  });
});
