import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { sealCredentials, openCredentials, credentialsKeyConfigured } from "./credentials";
import { CredentialsKeyMissingError } from "./errors";

const KEY = randomBytes(32).toString("base64");
const CREDS = { secretKey: "egy_sk_test_abc", apiKey: "api-key-value", hmacSecret: "hmac-secret-value" };
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("gateway credentials sealing", () => {
  const original = process.env.PAYMENT_CREDENTIALS_KEY;
  afterEach(() => {
    if (original === undefined) delete process.env.PAYMENT_CREDENTIALS_KEY;
    else process.env.PAYMENT_CREDENTIALS_KEY = original;
  });

  it("round-trips, and the ciphertext contains none of the secrets", () => {
    process.env.PAYMENT_CREDENTIALS_KEY = KEY;
    const sealed = sealCredentials(TENANT, "paymob", CREDS);
    for (const v of Object.values(CREDS)) expect(sealed).not.toContain(v);
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(openCredentials(TENANT, "paymob", sealed)).toEqual(CREDS);
  });

  it("uses a fresh IV every time", () => {
    process.env.PAYMENT_CREDENTIALS_KEY = KEY;
    expect(sealCredentials(TENANT, "paymob", CREDS)).not.toBe(sealCredentials(TENANT, "paymob", CREDS));
  });

  it("will not open under another tenant or provider — a copied row is useless", () => {
    process.env.PAYMENT_CREDENTIALS_KEY = KEY;
    const sealed = sealCredentials(TENANT, "paymob", CREDS);
    expect(() => openCredentials(OTHER, "paymob", sealed)).toThrow();
    expect(() => openCredentials(TENANT, "fake", sealed)).toThrow();
  });

  it("detects tampering and a different key", () => {
    process.env.PAYMENT_CREDENTIALS_KEY = KEY;
    const sealed = sealCredentials(TENANT, "paymob", CREDS);
    const parts = sealed.split(":");
    const ct = Buffer.from(parts[2], "base64");
    ct[0] ^= 1;
    expect(() => openCredentials(TENANT, "paymob", [parts[0], parts[1], ct.toString("base64"), parts[3]].join(":"))).toThrow();
    process.env.PAYMENT_CREDENTIALS_KEY = randomBytes(32).toString("base64");
    expect(() => openCredentials(TENANT, "paymob", sealed)).toThrow();
  });

  it("refuses to seal without a well-formed 32-byte key, and errors never carry a secret", () => {
    for (const bad of [undefined, "", "short", Buffer.alloc(16).toString("base64")]) {
      if (bad === undefined) delete process.env.PAYMENT_CREDENTIALS_KEY;
      else process.env.PAYMENT_CREDENTIALS_KEY = bad;
      expect(credentialsKeyConfigured()).toBe(false);
      const err = (() => { try { sealCredentials(TENANT, "paymob", CREDS); } catch (e) { return e; } })();
      expect(err).toBeInstanceOf(CredentialsKeyMissingError);
      for (const v of Object.values(CREDS)) expect(String((err as Error).message)).not.toContain(v);
    }
  });
});
