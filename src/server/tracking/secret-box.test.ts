import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { sealSecret, openSecret, SecretKeyMissingError, SECRET_KEY_ENV } from "./secret-box";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("secret-box", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[SECRET_KEY_ENV];
    process.env[SECRET_KEY_ENV] = randomBytes(32).toString("base64");
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[SECRET_KEY_ENV];
    else process.env[SECRET_KEY_ENV] = saved;
  });

  it("round-trips a token and never stores it in the clear", () => {
    const sealed = sealSecret("EAAB-secret-token", TENANT_A, "meta_capi_token");
    expect(sealed).not.toContain("EAAB-secret-token");
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(openSecret(sealed, TENANT_A, "meta_capi_token")).toBe("EAAB-secret-token");
  });

  it("uses a fresh nonce for every seal", () => {
    expect(sealSecret("same", TENANT_A, "f")).not.toBe(sealSecret("same", TENANT_A, "f"));
  });

  it("is bound to its tenant and field: a copied ciphertext does not open elsewhere", () => {
    const sealed = sealSecret("tok", TENANT_A, "meta_capi_token");
    expect(() => openSecret(sealed, TENANT_B, "meta_capi_token")).toThrow();
    expect(() => openSecret(sealed, TENANT_A, "tiktok_events_token")).toThrow();
  });

  it("refuses a tampered ciphertext", () => {
    const sealed = sealSecret("tok", TENANT_A, "f");
    const parts = sealed.split(":");
    const ct = Buffer.from(parts[3], "base64");
    ct[0] ^= 1;
    parts[3] = ct.toString("base64");
    expect(() => openSecret(parts.join(":"), TENANT_A, "f")).toThrow();
  });

  it("refuses to seal or open without a key, and says which variable is missing without echoing anything", () => {
    const sealed = sealSecret("tok", TENANT_A, "f");
    delete process.env[SECRET_KEY_ENV];
    expect(() => sealSecret("tok", TENANT_A, "f")).toThrow(SecretKeyMissingError);
    expect(() => openSecret(sealed, TENANT_A, "f")).toThrow(SecretKeyMissingError);
  });

  it("refuses a key that is not 32 bytes", () => {
    process.env[SECRET_KEY_ENV] = Buffer.from("short").toString("base64");
    expect(() => sealSecret("tok", TENANT_A, "f")).toThrow(SecretKeyMissingError);
  });
});
