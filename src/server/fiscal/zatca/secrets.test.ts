import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { openSecret, sealSecret } from "./secrets";
import { assertArchiveConfigured, zatcaApiBase } from "./config";
import { ZatcaConfigError } from "./errors";

const BINDING = { tenantId: "t-1", egsUnitId: "u-1", column: "private_key_ref" };
const saved = { ...process.env };

beforeEach(() => {
  process.env.ZATCA_KEK_A = Buffer.alloc(32, 1).toString("base64");
  process.env.ZATCA_KEK_B = Buffer.alloc(32, 2).toString("base64");
  process.env.ZATCA_KEK_CURRENT = "A";
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("ZATCA_")) delete process.env[key];
  Object.assign(process.env, Object.fromEntries(Object.entries(saved).filter(([key]) => key.startsWith("ZATCA_"))));
});

describe("sealed ZATCA secrets", () => {
  it("opens what it sealed, and never stores the plaintext in the reference", () => {
    const reference = sealSecret("-----BEGIN PRIVATE KEY-----secret", BINDING);
    expect(reference.startsWith("enc:v1:A:")).toBe(true);
    expect(reference).not.toContain("secret");
    expect(Buffer.from(reference.split(":")[5], "base64url").toString("utf8")).not.toContain("PRIVATE KEY");
    expect(openSecret(reference, BINDING)).toBe("-----BEGIN PRIVATE KEY-----secret");
  });

  it("seals the same secret differently each time", () => {
    expect(sealSecret("s", BINDING)).not.toBe(sealSecret("s", BINDING));
  });

  it.each([
    ["another tenant", { ...BINDING, tenantId: "t-2" }],
    ["another unit", { ...BINDING, egsUnitId: "u-2" }],
    ["another column", { ...BINDING, column: "production_secret_ref" }],
  ])("refuses a reference copied to %s", (_label, other) => {
    const reference = sealSecret("s", BINDING);
    expect(() => openSecret(reference, other)).toThrow(ZatcaConfigError);
  });

  it("refuses a reference that has been altered", () => {
    const parts = sealSecret("s", BINDING).split(":");
    parts[5] = Buffer.from("tampered").toString("base64url");
    expect(() => openSecret(parts.join(":"), BINDING)).toThrow(/could not be opened/);
  });

  it("refuses a reference whose authentication tag has been shortened", () => {
    const parts = sealSecret("s", BINDING).split(":");
    parts[4] = Buffer.from(parts[4], "base64url").subarray(0, 4).toString("base64url");
    expect(() => openSecret(parts.join(":"), BINDING)).toThrow(/could not be opened/);
  });

  it("keeps opening older references after the current key is rotated", () => {
    const old = sealSecret("s", BINDING);
    process.env.ZATCA_KEK_CURRENT = "B";
    expect(sealSecret("s", BINDING).startsWith("enc:v1:B:")).toBe(true);
    expect(openSecret(old, BINDING)).toBe("s");
  });

  it("fails as a configuration error, naming the env key, when the key is missing or the wrong size", () => {
    const reference = sealSecret("s", BINDING);
    delete process.env.ZATCA_KEK_A;
    expect(() => openSecret(reference, BINDING)).toThrow(/ZATCA_KEK_A/);
    process.env.ZATCA_KEK_A = Buffer.alloc(16).toString("base64");
    expect(() => openSecret(reference, BINDING)).toThrow(/32 bytes/);
    delete process.env.ZATCA_KEK_CURRENT;
    expect(() => sealSecret("s", BINDING)).toThrow(/ZATCA_KEK_CURRENT/);
  });

  it("refuses a plaintext value where a sealed reference belongs", () => {
    expect(() => openSecret("-----BEGIN PRIVATE KEY-----", BINDING)).toThrow(/not a sealed secret reference/);
  });
});

describe("zatcaApiBase", () => {
  it("uses the documented developer-portal address for the sandbox", () => {
    expect(zatcaApiBase("sandbox")).toBe("https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal");
  });

  it("refuses production until an invoice archive is configured, and only production", () => {
    expect(() => assertArchiveConfigured("production")).toThrow(/archive/);
    expect(() => assertArchiveConfigured("sandbox")).not.toThrow();
    expect(() => assertArchiveConfigured("simulation")).not.toThrow();
    process.env.ZATCA_ARCHIVE_TARGET = "s3://ksa-archive";
    expect(() => assertArchiveConfigured("production")).not.toThrow();
  });

  it("refuses simulation and production until their address is configured", () => {
    expect(() => zatcaApiBase("production")).toThrow(/ZATCA_API_BASE_PRODUCTION/);
    expect(() => zatcaApiBase("simulation")).toThrow(ZatcaConfigError);
    process.env.ZATCA_API_BASE_PRODUCTION = "https://example.test/core/";
    expect(zatcaApiBase("production")).toBe("https://example.test/core");
  });
});
