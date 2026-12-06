import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { whatsappAccounts, whatsappAccountSecrets } from "./schema";
import { sealToken, openToken, resolveToken, storeAccountToken, TokenUnavailableError, tokenEncryptionConfigured } from "./secrets";

const KEY = "WHATSAPP_TOKEN_ENCRYPTION_KEY";
const PREV = "WHATSAPP_TOKEN_ENCRYPTION_KEY_PREVIOUS";
const newKey = () => randomBytes(32).toString("base64");
const acct = { id: "11111111-1111-4111-8111-111111111111", tenantId: "22222222-2222-4222-8222-222222222222" };

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [KEY, PREV]) saved[k] = process.env[k];
  process.env[KEY] = newKey();
  delete process.env[PREV];
});
afterEach(() => {
  for (const k of [KEY, PREV]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

/** Flips one character of a base64url segment so its decoded bytes change. */
function corrupt(sealed: string, segment: number): string {
  const parts = sealed.split(".");
  const s = parts[segment];
  parts[segment] = (s[0] === "A" ? "B" : "A") + s.slice(1);
  return parts.join(".");
}

describe("token sealing", () => {
  it("round-trips, and never contains the token", () => {
    const sealed = sealToken("EAAG-secret-token", acct);
    expect(sealed).not.toContain("EAAG-secret-token");
    expect(openToken(sealed, acct)).toBe("EAAG-secret-token");
  });

  it("records which key sealed it: version, key id, 12-byte IV, 16-byte tag, body", () => {
    const [version, keyId, iv, tag, body] = sealToken("t", acct).split(".");
    expect(version).toBe("v1");
    expect(keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(Buffer.from(iv, "base64url")).toHaveLength(12);
    expect(Buffer.from(tag, "base64url")).toHaveLength(16);
    expect(body.length).toBeGreaterThan(0);
  });

  it("refuses a tampered body, a tampered tag and a tampered IV", () => {
    const sealed = sealToken("EAAG-secret-token", acct);
    for (const segment of [2, 3, 4]) {
      expect(() => openToken(corrupt(sealed, segment), acct)).toThrow(TokenUnavailableError);
    }
  });

  it("refuses a truncated authentication tag rather than accepting a weaker one", () => {
    const parts = sealToken("EAAG-secret-token", acct).split(".");
    parts[3] = Buffer.from(parts[3], "base64url").subarray(0, 8).toString("base64url");
    expect(() => openToken(parts.join("."), acct)).toThrow(TokenUnavailableError);
  });

  it("refuses an IV of the wrong length", () => {
    const parts = sealToken("EAAG-secret-token", acct).split(".");
    parts[2] = randomBytes(16).toString("base64url");
    expect(() => openToken(parts.join("."), acct)).toThrow(TokenUnavailableError);
  });

  it("refuses the wrong key", () => {
    const sealed = sealToken("EAAG-secret-token", acct);
    process.env[KEY] = newKey();
    expect(() => openToken(sealed, acct)).toThrow(TokenUnavailableError);
  });

  it("refuses a ciphertext moved to another account or another tenant (wrong AAD)", () => {
    const sealed = sealToken("EAAG-secret-token", acct);
    expect(() => openToken(sealed, { ...acct, id: "33333333-3333-4333-8333-333333333333" })).toThrow(TokenUnavailableError);
    expect(() => openToken(sealed, { ...acct, tenantId: "44444444-4444-4444-8444-444444444444" })).toThrow(TokenUnavailableError);
  });

  it("still opens with the PREVIOUS key after a rotation", () => {
    const old = process.env[KEY]!;
    const sealed = sealToken("EAAG-secret-token", acct);
    process.env[KEY] = newKey();
    process.env[PREV] = old;
    expect(openToken(sealed, acct)).toBe("EAAG-secret-token");
  });

  it("treats a key that is not 32 bytes as not configured", () => {
    process.env[KEY] = Buffer.from("too-short").toString("base64");
    expect(tokenEncryptionConfigured()).toBe(false);
    expect(() => sealToken("t", acct)).toThrow();
  });
});

describe("resolveToken across a key rotation", () => {
  async function seedAccount() {
    const [t] = await db.insert(tenants).values({ slug: `wa-sec-${Date.now()}`, name: "T", country: "EG", vertical: "restaurant" }).returning();
    const [a] = await db.insert(whatsappAccounts).values({
      tenantId: t.id, wabaId: "w", phoneNumberId: "pn-sec", displayPhoneNumber: "+20100", tokenRef: "pending", status: "active",
    }).returning();
    const ref = await withTenant(t.id, (tx) => storeAccountToken(tx, a, "EAAG-live-token"));
    const [account] = await db.update(whatsappAccounts).set({ tokenRef: ref }).where(eq(whatsappAccounts.id, a.id)).returning();
    return account;
  }

  it("re-seals a token read with the previous key under the current one", async () => {
    const account = await seedAccount();
    const old = process.env[KEY]!;
    process.env[KEY] = newKey();
    process.env[PREV] = old;

    expect(await resolveToken(account)).toBe("EAAG-live-token");

    // The previous key can now be retired: the row no longer depends on it.
    delete process.env[PREV];
    expect(await resolveToken(account)).toBe("EAAG-live-token");
  });

  it("raises TokenUnavailableError — not a raw crypto error — when no configured key opens it", async () => {
    const account = await seedAccount();
    process.env[KEY] = newKey();
    await expect(resolveToken(account)).rejects.toBeInstanceOf(TokenUnavailableError);
  });

  it("raises TokenUnavailableError when the stored token is gone", async () => {
    const account = await seedAccount();
    await withTenant(account.tenantId, (tx) => tx.delete(whatsappAccountSecrets));
    await expect(resolveToken(account)).rejects.toBeInstanceOf(TokenUnavailableError);
  });
});
