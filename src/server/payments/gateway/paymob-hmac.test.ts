import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { paymobHmacString, signPaymobObj, verifyPaymobHmac } from "./paymob-hmac";
import { PAYMOB_DOC_HMAC_STRING, paymobDocCallbackObj } from "./paymob-fixtures";

const SECRET = "test-hmac-secret";

describe("paymobHmacString", () => {
  it("matches the worked example on Paymob's HMAC page byte for byte", () => {
    expect(paymobHmacString(paymobDocCallbackObj())).toBe(PAYMOB_DOC_HMAC_STRING);
  });

  it("renders a null or missing field as the empty string (UNVERIFIED rule, addendum §A9.2)", () => {
    const obj = paymobDocCallbackObj({ source_data: { pan: null, type: "wallet", sub_type: null } });
    expect(paymobHmacString(obj)).toContain("302852false" + "wallet" + "true");
  });
});

describe("verifyPaymobHmac", () => {
  const obj = paymobDocCallbackObj();
  const good = createHmac("sha512", SECRET).update(PAYMOB_DOC_HMAC_STRING).digest("hex");

  it("accepts the HMAC-SHA512 of the documented string with the right secret", () => {
    expect(signPaymobObj(obj, SECRET)).toBe(good);
    expect(verifyPaymobHmac(obj, good, SECRET)).toBe(true);
    expect(verifyPaymobHmac(obj, good.toUpperCase(), SECRET)).toBe(true);
  });

  it("rejects a wrong secret, a tampered amount, a tampered order id and a flipped success", () => {
    expect(verifyPaymobHmac(obj, good, "other-secret")).toBe(false);
    expect(verifyPaymobHmac({ ...obj, amount_cents: 1 }, good, SECRET)).toBe(false);
    expect(verifyPaymobHmac({ ...obj, order: { ...obj.order, id: 1 } }, good, SECRET)).toBe(false);
    expect(verifyPaymobHmac({ ...obj, success: false }, good, SECRET)).toBe(false);
  });

  it("rejects malformed signatures without throwing", () => {
    for (const bad of ["", "abc", good.slice(0, -2), good + "00", "z".repeat(128), null, undefined]) {
      expect(verifyPaymobHmac(obj, bad as string, SECRET)).toBe(false);
    }
  });

  it("refuses to verify with an empty secret", () => {
    expect(verifyPaymobHmac(obj, createHmac("sha512", "").update(PAYMOB_DOC_HMAC_STRING).digest("hex"), "")).toBe(false);
  });
});
