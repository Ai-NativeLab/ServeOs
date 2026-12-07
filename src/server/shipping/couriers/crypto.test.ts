import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { encryptCredentials, decryptCredentials, webhookToken, tokensEqual, credentialsKeyConfigured } from "./crypto";
import { CourierNotConfiguredError } from "./errors";

const KEY = randomBytes(32).toString("base64");
const aad = { tenantId: "00000000-0000-0000-0000-000000000001", courier: "bosta" as const };

describe("courier credential encryption", () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.COURIER_CREDENTIALS_KEY; process.env.COURIER_CREDENTIALS_KEY = KEY; });
  afterEach(() => { if (saved === undefined) delete process.env.COURIER_CREDENTIALS_KEY; else process.env.COURIER_CREDENTIALS_KEY = saved; });

  it("round-trips, and the ciphertext does not contain the secret", () => {
    const ct = encryptCredentials({ apiKey: "sk_live_SECRET123" }, aad);
    expect(ct.startsWith("v1:")).toBe(true);
    expect(ct).not.toContain("SECRET123");
    expect(Buffer.from(ct.split(":")[3], "base64").toString("utf8")).not.toContain("SECRET123");
    expect(decryptCredentials(ct, aad)).toEqual({ apiKey: "sk_live_SECRET123" });
  });

  it("uses a fresh IV per write", () => {
    expect(encryptCredentials({ apiKey: "x" }, aad)).not.toBe(encryptCredentials({ apiKey: "x" }, aad));
  });

  it("refuses a tampered ciphertext", () => {
    const ct = encryptCredentials({ apiKey: "abc" }, aad);
    const parts = ct.split(":");
    const body = Buffer.from(parts[3], "base64");
    body[0] ^= 0xff;
    parts[3] = body.toString("base64");
    expect(() => decryptCredentials(parts.join(":"), aad)).toThrow();
  });

  it("is bound to its tenant and courier: a row copied elsewhere does not decrypt", () => {
    const ct = encryptCredentials({ apiKey: "abc" }, aad);
    expect(() => decryptCredentials(ct, { ...aad, tenantId: "00000000-0000-0000-0000-000000000002" })).toThrow();
    expect(() => decryptCredentials(ct, { ...aad, courier: "jnt" })).toThrow();
  });

  it("refuses to run without a key, and rejects a key that is not 32 bytes", () => {
    delete process.env.COURIER_CREDENTIALS_KEY;
    expect(credentialsKeyConfigured()).toBe(false);
    expect(() => encryptCredentials({ apiKey: "x" }, aad)).toThrow(CourierNotConfiguredError);
    process.env.COURIER_CREDENTIALS_KEY = Buffer.alloc(16).toString("base64");
    expect(credentialsKeyConfigured()).toBe(false);
    expect(() => encryptCredentials({ apiKey: "x" }, aad)).toThrow(CourierNotConfiguredError);
  });

  it("pins the GCM tag at 16 bytes: a truncated (still valid-prefix) tag is refused (review item 10)", () => {
    const ct = encryptCredentials({ apiKey: "abc" }, aad);
    const parts = ct.split(":");
    expect(Buffer.from(parts[2], "base64")).toHaveLength(16);
    parts[2] = Buffer.from(parts[2], "base64").subarray(0, 12).toString("base64");
    expect(() => decryptCredentials(parts.join(":"), aad)).toThrow();
  });

  it("derives the webhook HMAC key with HKDF under its own label, not the encryption key itself (review item 10)", () => {
    const master = Buffer.from(KEY, "base64");
    const derived = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from("serveos/courier-webhook-token/v1"), 32));
    expect(webhookToken("endpoint-a")).toBe(createHmac("sha256", derived).update("endpoint-a").digest("base64url"));
    expect(webhookToken("endpoint-a")).not.toBe(createHmac("sha256", master).update("courier-webhook|endpoint-a").digest("base64url"));
  });

  it("derives a stable webhook token per endpoint key, different per endpoint", () => {
    const a = webhookToken("endpoint-a");
    expect(a).toBe(webhookToken("endpoint-a"));
    expect(a).not.toBe(webhookToken("endpoint-b"));
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokensEqual(a, webhookToken("endpoint-a"))).toBe(true);
    expect(tokensEqual(a, webhookToken("endpoint-b"))).toBe(false);
    expect(tokensEqual(a, "")).toBe(false);
    expect(tokensEqual(a, null)).toBe(false);
  });
});
