import { createHash } from "node:crypto";
import { toWhatsappId } from "@/lib/phone";

/**
 * Identifier hashing as each vendor documents it (D10). Read 2026-12-07:
 * - Meta customer-information parameters: email trimmed and lower-cased;
 *   phone "Remove symbols, letters, and any leading zeros", WITH the country
 *   code, no "+"; country as lower-case ISO 3166-1 alpha-2; each SHA-256 hex.
 * - TikTok Events API (TikTok's server GTM template, Tealium's connector docs):
 *   email lower-cased and trimmed; phone in E.164 with "+"; external id as is;
 *   each SHA-256 hex.
 * Raw values never leave this module except as these hashes.
 */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function normalizeEmail(email: string | null | undefined): string | null {
  const e = (email ?? "").trim().toLowerCase();
  return e.includes("@") ? e : null;
}

/** Country code + national number, digits only ("201012345678"). */
export function internationalDigits(phone: string | null | undefined, country: string | null | undefined): string | null {
  const id = toWhatsappId(phone, country).replace(/^0+/, "");
  return /^\d{8,15}$/.test(id) ? id : null;
}

export type HashedIdentity = {
  emailHash: string | null;
  /** Meta: digits with country code. */
  metaPhoneHash: string | null;
  /** TikTok: E.164 with "+". */
  tiktokPhoneHash: string | null;
  externalIdHash: string | null;
  countryHash: string | null;
};

export function hashIdentity(input: {
  email: string | null | undefined;
  phone: string | null | undefined;
  country: string | null | undefined;
  /** A stable per-shopper id: the customer account id, else the phone digits. */
  externalId: string | null | undefined;
}): HashedIdentity {
  const email = normalizeEmail(input.email);
  const digits = internationalDigits(input.phone, input.country);
  const country = (input.country ?? "").trim().toLowerCase();
  const external = (input.externalId ?? "").trim();
  return {
    emailHash: email ? sha256Hex(email) : null,
    metaPhoneHash: digits ? sha256Hex(digits) : null,
    tiktokPhoneHash: digits ? sha256Hex(`+${digits}`) : null,
    externalIdHash: external ? sha256Hex(external) : null,
    countryHash: /^[a-z]{2}$/.test(country) ? sha256Hex(country) : null,
  };
}
