import { describe, it, expect, afterEach } from "vitest";
import { decryptSecret, encryptSecret, generateSigningSecret, signWebhook, verifyWebhookSignature, WebhookKeyNotConfiguredError } from "./crypto";
import { Agent, globalAgent } from "node:https";
import { httpsTransport, guardedLookup, classifyTransportError, webhookAgent } from "./transport";

afterEach(() => {
  delete process.env.WEBHOOK_SECRET_KEY;
  (process.env as Record<string, string>).NODE_ENV = "test";
});

describe("signing-secret storage", () => {
  it("round-trips, never stores the plaintext, and detects tampering", () => {
    const secret = generateSigningSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const stored = encryptSecret(secret);
    expect(stored).not.toContain(secret.slice(6));
    expect(decryptSecret(stored)).toBe(secret);
    const tampered = stored.slice(0, -2) + (stored.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptSecret(tampered)).toThrow();
  });

  it("uses WEBHOOK_SECRET_KEY when set and refuses production without it", () => {
    process.env.WEBHOOK_SECRET_KEY = "11".repeat(32);
    const stored = encryptSecret("whsec_x");
    delete process.env.WEBHOOK_SECRET_KEY;
    expect(() => decryptSecret(stored)).toThrow(); // the dev key cannot open it
    (process.env as Record<string, string>).NODE_ENV = "production";
    expect(() => encryptSecret("whsec_x")).toThrow(WebhookKeyNotConfiguredError);
  });
});

describe("signatures", () => {
  it("verifies a fresh signature and rejects a changed body, wrong secret, or stale timestamp", () => {
    const now = 1_765_000_000;
    const body = JSON.stringify({ id: "evt_1" });
    const sig = signWebhook("whsec_a", now, body);
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
    const ok = { secret: "whsec_a", body, signatureHeader: sig, timestampHeader: String(now), now };
    expect(verifyWebhookSignature(ok)).toBe(true);
    expect(verifyWebhookSignature({ ...ok, body: body + " " })).toBe(false);
    expect(verifyWebhookSignature({ ...ok, secret: "whsec_b" })).toBe(false);
    expect(verifyWebhookSignature({ ...ok, now: now + 301 })).toBe(false);
    expect(verifyWebhookSignature({ ...ok, signatureHeader: null })).toBe(false);
  });
});

describe("httpsTransport", () => {
  it("refuses http, a private literal, and a name that resolves to loopback — before any connection", async () => {
    expect((await httpsTransport({ url: "http://example.com/x", headers: {}, body: "{}" })).error).toBe("https_required");
    expect((await httpsTransport({ url: "https://10.0.0.1/x", headers: {}, body: "{}" })).error).toBe("blocked_address");
    expect((await httpsTransport({ url: "https://[::1]:8443/x", headers: {}, body: "{}" })).error).toBe("blocked_address");
    const viaDns = await httpsTransport({ url: "https://localhost/x", headers: {}, body: "{}" });
    expect(viaDns.statusCode).toBeNull();
    expect(viaDns.error).toBe("blocked_address");
  });

  it("guardedLookup refuses a name that resolves to loopback", async () => {
    const blocked = await new Promise<string | null>((r) => guardedLookup("localhost", {}, (err) => r(err ? err.message : null)));
    expect(blocked).toBe("blocked_address");
  });
});

describe("httpsTransport hardening (#262 review)", () => {
  it("refuses any port but 443 and 8443 before connecting", async () => {
    expect((await httpsTransport({ url: "https://93.184.216.34:9/x", headers: {}, body: "{}" })).error).toBe("port_not_allowed");
    expect((await httpsTransport({ url: "https://93.184.216.34:6379/x", headers: {}, body: "{}" })).error).toBe("port_not_allowed");
    expect((await httpsTransport({ url: "https://localhost:9/x", headers: {}, body: "{}" })).error).toBe("port_not_allowed");
  });

  it("records a connection failure as a class, never the socket error code", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENOTFOUND", "EPROTO"]) {
      const e = Object.assign(new Error(`connect ${code} 10.0.0.1:443`), { code });
      expect(classifyTransportError(e)).toBe("connection_error");
    }
    expect(classifyTransportError(Object.assign(new Error("blocked_address"), { code: "EBLOCKED" }))).toBe("blocked_address");
    expect(classifyTransportError(new Error("timeout"))).toBe("timeout");
  });

  it("uses its own agent, which never takes proxy settings from the environment", () => {
    expect(webhookAgent).toBeInstanceOf(Agent);
    expect(webhookAgent).not.toBe(globalAgent);
    expect((webhookAgent as unknown as { options: Record<string, unknown> }).options.proxyEnv).toBeUndefined();
  });
});
