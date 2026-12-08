import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { exchangeCode, subscribeApp, listMessageTemplates } from "./graph";
import { isCredentialFailure } from "./account-health";

/**
 * No real call to Meta is ever made here: `fetch` is replaced with a stand-in
 * that plays Meta's documented responses, so what is proved is the SEQUENCE of
 * requests and what is done with the answers — not that Meta accepts them.
 */
type Call = { url: string; method: string; auth: string | null };

function stubGraph(over: Record<string, { status?: number; body?: unknown }> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, { status?: number; body?: unknown }> = {
    "/oauth/access_token": { body: { access_token: "BUSINESS-TOKEN", token_type: "bearer" } },
    "/debug_token": {
      body: { data: { granular_scopes: [
        { scope: "whatsapp_business_messaging", target_ids: ["waba-77"] },
        { scope: "whatsapp_business_management", target_ids: ["waba-77"] },
      ] } },
    },
    "/waba-77/phone_numbers": { body: { data: [{ id: "pn-55", display_phone_number: "+20 10 1234 5678" }] } },
    "/waba-77/subscribed_apps": { body: { success: true } },
    ...over,
  };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname.replace(/^\/v[\d.]+/, "");
    calls.push({
      url, method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("authorization"),
    });
    const route = routes[path];
    if (!route) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 });
  });
  return calls;
}

beforeEach(() => {
  process.env.WHATSAPP_APP_ID = "app-1";
  process.env.WHATSAPP_APP_SECRET = "app-secret-xyz";
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.WHATSAPP_APP_ID;
  delete process.env.WHATSAPP_APP_SECRET;
});

describe("exchangeCode (Embedded Signup, server side)", () => {
  it("exchanges the code, reads the account and number back from Meta, and returns the business token", async () => {
    const calls = stubGraph();

    const result = await exchangeCode("signup-code");

    expect(result).toEqual({
      wabaId: "waba-77", phoneNumberId: "pn-55", displayPhoneNumber: "+20 10 1234 5678",
      alternatives: [], accessToken: "BUSINESS-TOKEN",
    });
    const exchange = new URL(calls[0].url);
    expect(exchange.pathname).toMatch(/\/oauth\/access_token$/);
    expect(exchange.searchParams.get("client_id")).toBe("app-1");
    expect(exchange.searchParams.get("code")).toBe("signup-code");
  });

  it("changes nothing on Meta's side: the exchange only reads", async () => {
    const calls = stubGraph();
    await exchangeCode("signup-code");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("links the number the merchant selected when the business account has several", async () => {
    stubGraph({
      "/waba-77/phone_numbers": { body: { data: [
        { id: "pn-55", display_phone_number: "+20 10 1234 5678" },
        { id: "pn-66", display_phone_number: "+20 11 1111 2222" },
      ] } },
    });

    const result = await exchangeCode("signup-code", { wabaId: "waba-77", phoneNumberId: "pn-66" });

    expect(result).toMatchObject({ wabaId: "waba-77", phoneNumberId: "pn-66", displayPhoneNumber: "+20 11 1111 2222" });
  });

  it("refuses a selected number the token does not cover, however the browser named it", async () => {
    stubGraph();
    await expect(exchangeCode("signup-code", { phoneNumberId: "pn-of-another-merchant" })).rejects.toThrow(/not covered/);
  });

  it("never puts the app secret or the token in an error message", async () => {
    stubGraph({ "/waba-77/phone_numbers": { status: 500, body: {} } });
    const err = await exchangeCode("signup-code").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("app-secret-xyz");
    expect((err as Error).message).not.toContain("BUSINESS-TOKEN");
  });

  it("refuses to run without the app credentials", async () => {
    stubGraph();
    delete process.env.WHATSAPP_APP_SECRET;
    await expect(exchangeCode("signup-code")).rejects.toThrow(/not configured/i);
  });
});

describe("subscribeApp", () => {
  it("subscribes the app to the business account's webhooks with the customer's own token", async () => {
    const calls = stubGraph();
    await subscribeApp("waba-77", "BUSINESS-TOKEN");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", auth: "Bearer BUSINESS-TOKEN" });
    expect(calls[0].url).toMatch(/\/waba-77\/subscribed_apps$/);
  });

  it("throws when Meta refuses, naming only the status", async () => {
    stubGraph({ "/waba-77/subscribed_apps": { status: 403, body: { error: { message: "nope" } } } });
    await expect(subscribeApp("waba-77", "BUSINESS-TOKEN")).rejects.toThrow(/subscription failed: 403/);
  });
});

describe("listMessageTemplates", () => {
  it("returns each template's name, language and review status", async () => {
    const calls = stubGraph({
      "/waba-77/message_templates": { body: { data: [
        { id: "1", name: "order_confirmed", language: "en_US", status: "APPROVED" },
        { id: "2", name: "order_ready", language: "ar", status: "REJECTED" },
        { name: "broken" },
      ] } },
    });

    expect(await listMessageTemplates("waba-77", "BUSINESS-TOKEN")).toEqual([
      { id: "1", name: "order_confirmed", language: "en_US", status: "APPROVED" },
      { id: "2", name: "order_ready", language: "ar", status: "REJECTED" },
    ]);
    expect(calls[0].auth).toBe("Bearer BUSINESS-TOKEN");
  });
});

describe("listMessageTemplates — category and body for campaigns (#229)", () => {
  it("also returns each template's category and body text, when Meta lists them", async () => {
    const calls = stubGraph({
      "/waba-77/message_templates": { body: { data: [
        { id: "3", name: "eid_offer", language: "ar", status: "APPROVED", category: "MARKETING",
          components: [{ type: "HEADER", format: "TEXT", text: "Eid" }, { type: "BODY", text: "Hi {{1}}, {{2}} off today" }] },
      ] } },
    });
    expect(await listMessageTemplates("waba-77", "T")).toEqual([
      { id: "3", name: "eid_offer", language: "ar", status: "APPROVED", category: "MARKETING", bodyText: "Hi {{1}}, {{2}} off today" },
    ]);
    expect(calls[0].url).toContain("category");
    expect(calls[0].url).toContain("components");
  });
});

describe("listMessageTemplates when Meta rejects the token", () => {
  it("raises an error the caller recognises as 'this number needs reconnecting'", async () => {
    stubGraph({ "/waba-77/message_templates": { status: 401, body: {} } });
    const err = await listMessageTemplates("waba-77", "BUSINESS-TOKEN").catch((e) => e);
    expect(isCredentialFailure(err)).toBe(true);
    expect((err as Error).message).not.toContain("BUSINESS-TOKEN");
  });

  it("does not mistake an outage for a credential problem", async () => {
    stubGraph({ "/waba-77/message_templates": { status: 500, body: {} } });
    const err = await listMessageTemplates("waba-77", "BUSINESS-TOKEN").catch((e) => e);
    expect(isCredentialFailure(err)).toBe(false);
  });
});
