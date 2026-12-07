import { describe, it, expect } from "vitest";
import {
  buildMetaRequest, buildTiktokRequest, MetaConversionsProvider, TiktokEventsProvider, RelaySendError,
  type PurchaseRelayPayload,
} from "./providers";

const payload: PurchaseRelayPayload = {
  eventId: "purchase-o1", eventTime: 1_760_000_000, orderId: "o1", currency: "EGP", value: 228,
  items: [{ id: "p1", name: "Margherita", price: 100, quantity: 2 }],
  eventSourceUrl: "https://roma.serveos.tech/checkout", referrer: "https://l.facebook.com/",
  user: {
    emailHash: "e".repeat(64), metaPhoneHash: "m".repeat(64), tiktokPhoneHash: "t".repeat(64), externalIdHash: "x".repeat(64),
    countryHash: "c".repeat(64), clientIp: "41.33.1.2", userAgent: "UA", fbc: "fb.1.1.AbC", fbp: "fb.1.1.2", ttclid: null, ttp: "ttp",
  },
};
const metaCreds = { pixelId: "123456789012345", accessToken: "EAAB-secret", testEventCode: "TEST123" };
const ttCreds = { pixelCode: "CABCDEFGHIJ1234567890", accessToken: "tt-secret" };

describe("Meta Conversions API request", () => {
  it("matches the documented shape, with the token in the body rather than the URL", () => {
    const { url, body } = buildMetaRequest(payload, metaCreds);
    expect(url).toBe("https://graph.facebook.com/v27.0/123456789012345/events");
    expect(url).not.toContain("secret");
    expect(body.get("access_token")).toBe("EAAB-secret");
    expect(body.get("test_event_code")).toBe("TEST123");
    expect(JSON.parse(body.get("data")!)).toEqual([{
      event_name: "Purchase", event_time: 1_760_000_000, event_id: "purchase-o1",
      event_source_url: "https://roma.serveos.tech/checkout", action_source: "website",
      user_data: {
        em: ["e".repeat(64)], ph: ["m".repeat(64)], external_id: ["x".repeat(64)], country: ["c".repeat(64)],
        client_ip_address: "41.33.1.2", client_user_agent: "UA", fbc: "fb.1.1.AbC", fbp: "fb.1.1.2",
      },
      custom_data: {
        currency: "EGP", value: 228, content_type: "product", content_ids: ["p1"],
        contents: [{ id: "p1", quantity: 2, item_price: 100 }], num_items: 2, order_id: "o1",
      },
    }]);
  });

  it("leaves out the test code once the owner clears it", () => {
    expect(buildMetaRequest(payload, { ...metaCreds, testEventCode: null }).body.has("test_event_code")).toBe(false);
  });

  it("raises a redacted error on a refused send", async () => {
    const provider = new MetaConversionsProvider(async () => new Response("bad token EAAB-secret", { status: 400 }));
    const err = await provider.send(payload, metaCreds).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelaySendError);
    expect((err as Error).message).toBe("HTTP 400: bad token [redacted]");
  });
});

describe("TikTok Events API request", () => {
  it("matches the documented shape, token in the Access-Token header", () => {
    const { url, headers, body } = buildTiktokRequest(payload, ttCreds);
    expect(url).toBe("https://business-api.tiktok.com/open_api/v1.3/event/track/");
    expect(headers).toEqual({ "Content-Type": "application/json", "Access-Token": "tt-secret" });
    expect(JSON.parse(body)).toEqual({
      event_source: "web", event_source_id: "CABCDEFGHIJ1234567890",
      data: [{
        event: "CompletePayment", event_time: 1_760_000_000, event_id: "purchase-o1",
        user: { email: "e".repeat(64), phone: "t".repeat(64), external_id: "x".repeat(64), ttp: "ttp", ip: "41.33.1.2", user_agent: "UA" },
        page: { url: "https://roma.serveos.tech/checkout", referrer: "https://l.facebook.com/" },
        properties: {
          currency: "EGP", value: 228, content_type: "product", order_id: "o1",
          contents: [{ content_id: "p1", content_name: "Margherita", price: 100, quantity: 2 }],
        },
      }],
    });
    expect(body).not.toContain("tt-secret");
  });

  it("treats a non-zero code as a failure even on HTTP 200", async () => {
    const ok = new TiktokEventsProvider(async () => Response.json({ code: 0, message: "OK" }));
    await expect(ok.send(payload, ttCreds)).resolves.toBeUndefined();
    const refused = new TiktokEventsProvider(async () => Response.json({ code: 40001, message: "invalid tt-secret" }));
    await expect(refused.send(payload, ttCreds)).rejects.toThrow("code 40001: invalid [redacted]");
  });
});
