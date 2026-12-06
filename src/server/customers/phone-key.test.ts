import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { phoneKey, phoneSearchFragments, toWhatsappId } from "@/lib/phone";

/**
 * A buyer is "the same person" to a merchant when the number is the same, and
 * the same number reaches the orders table spelled several ways: typed
 * nationally at checkout, typed internationally, or as the WhatsApp id (country
 * code, no plus). `phoneKey` is the one spelling they all reduce to.
 */
const SAME_EGYPTIAN_NUMBER = [
  "01012345678", "+201012345678", "00201012345678", "201012345678",
  "(010) 1234-5678", "+20 101 234 5678", "٠١٠١٢٣٤٥٦٧٨",
];
const SAME_SAUDI_NUMBER = ["0512345678", "+966512345678", "00966512345678", "966512345678", "۰۵۱۲۳۴۵۶۷۸"];

describe("phoneKey", () => {
  it("reduces every spelling of one Egyptian mobile to the same key", () => {
    expect([...new Set(SAME_EGYPTIAN_NUMBER.map(phoneKey))]).toEqual(["1012345678"]);
  });

  it("reduces every spelling of one Saudi mobile to the same key", () => {
    expect([...new Set(SAME_SAUDI_NUMBER.map(phoneKey))]).toEqual(["512345678"]);
  });

  it("keeps different numbers apart", () => {
    expect(phoneKey("01012345678")).not.toBe(phoneKey("01112345678"));
  });

  it("gives nothing usable for a blank or the POS walk-in placeholder", () => {
    expect(phoneKey("")).toBe("");
    expect(phoneKey("000000000")).toBe("");
  });

  // The dashboard groups guests in SQL, so the database must agree with the
  // TypeScript on every spelling — a disagreement would split one buyer in two.
  it("matches the database's customer_phone_key() on every spelling", async () => {
    const inputs = [...SAME_EGYPTIAN_NUMBER, ...SAME_SAUDI_NUMBER, "", "000000000", "12345", "+1 (415) 555-0100", "0020 abc"];
    for (const raw of inputs) {
      const { rows } = await db.execute<{ key: string }>(sql`SELECT customer_phone_key(${raw}) AS key`);
      expect(rows[0].key, raw).toBe(phoneKey(raw));
    }
  });
});

describe("toWhatsappId", () => {
  it("adds the store's country code to a nationally typed number", () => {
    expect(toWhatsappId("010 1234 5678", "EG")).toBe("201012345678");
    expect(toWhatsappId("0512345678", "SA")).toBe("966512345678");
  });

  it("keeps the country code of a number typed internationally, whatever the store's country", () => {
    expect(toWhatsappId("+201012345678", "SA")).toBe("201012345678");
    expect(toWhatsappId("00966512345678", "EG")).toBe("966512345678");
    expect(toWhatsappId("+14155550100", "EG")).toBe("14155550100");
  });

  it("is empty when there is no usable number", () => {
    expect(toWhatsappId(null, "EG")).toBe("");
    expect(toWhatsappId("000000000", "EG")).toBe("");
  });
});

describe("phoneSearchFragments", () => {
  // What a merchant types into the search box → what to look for inside stored keys.
  it("reduces a full number to its key, however the country code and trunk zero were typed", () => {
    for (const typed of ["01012345678", "+201012345678", "+20 010 1234 5678", "0020 010 1234 5678", "0020 101 234 5678"]) {
      expect(phoneSearchFragments(typed), typed).toContain("1012345678");
    }
    for (const typed of ["0512345678", "+966512345678", "+966 05 1234 5678", "00966 0512345678"]) {
      expect(phoneSearchFragments(typed), typed).toContain("512345678");
    }
  });

  it("handles a number that is only partly typed, with or without its country code", () => {
    expect(phoneSearchFragments("+20 101 23")).toEqual(["10123"]);
    expect(phoneSearchFragments("+20 010 12")).toEqual(["1012"]);
    expect(phoneSearchFragments("+966 05 12")).toEqual(["512"]);
    expect(phoneSearchFragments("0101234")).toEqual(["101234"]);
  });

  it("keeps both readings when digits could be a country code or the middle of a number", () => {
    expect(phoneSearchFragments("20101234").sort()).toEqual(["101234", "20101234"]);
  });

  it("leaves a foreign number as typed, and gives nothing for too little to go on", () => {
    expect(phoneSearchFragments("+1 415 555 0100")).toEqual(["14155550100"]);
    expect(phoneSearchFragments("+20")).toEqual([]);
    expect(phoneSearchFragments("12")).toEqual([]);
    expect(phoneSearchFragments("Mona")).toEqual([]);
  });
});
