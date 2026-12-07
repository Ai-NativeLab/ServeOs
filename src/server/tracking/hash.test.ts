import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { hashIdentity, internationalDigits, sha256Hex } from "./hash";

const h = (s: string) => createHash("sha256").update(s).digest("hex");

describe("identifier hashing", () => {
  it("is SHA-256 hex", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("normalises the way each vendor documents before hashing", () => {
    const id = hashIdentity({ email: "  John_Smith@Gmail.com ", phone: "01012345678", country: "EG", externalId: "cust-1" });
    expect(id.emailHash).toBe(h("john_smith@gmail.com"));
    // Meta: country code + number, no "+", no leading zeros.
    expect(id.metaPhoneHash).toBe(h("201012345678"));
    // TikTok: E.164 with "+".
    expect(id.tiktokPhoneHash).toBe(h("+201012345678"));
    expect(id.externalIdHash).toBe(h("cust-1"));
    expect(id.countryHash).toBe(h("eg"));
  });

  it("keeps a number typed with its own country code", () => {
    expect(internationalDigits("+966 50 123 4567", "EG")).toBe("966501234567");
    expect(internationalDigits("0501234567", "SA")).toBe("966501234567");
  });

  it("sends nothing for a missing or malformed value rather than a hash of junk", () => {
    expect(hashIdentity({ email: "not-an-email", phone: "", country: "", externalId: "" })).toEqual({
      emailHash: null, metaPhoneHash: null, tiktokPhoneHash: null, externalIdHash: null, countryHash: null,
    });
  });
});
