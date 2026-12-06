import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { exchangeCode } from "./graph";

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
      accessToken: "BUSINESS-TOKEN",
    });
    const exchange = new URL(calls[0].url);
    expect(exchange.pathname).toMatch(/\/oauth\/access_token$/);
    expect(exchange.searchParams.get("client_id")).toBe("app-1");
    expect(exchange.searchParams.get("code")).toBe("signup-code");
  });

  it("subscribes the app to the business account's webhooks with the customer's own token", async () => {
    const calls = stubGraph();

    await exchangeCode("signup-code");

    const sub = calls.find((c) => c.url.endsWith("/waba-77/subscribed_apps"));
    expect(sub).toMatchObject({ method: "POST", auth: "Bearer BUSINESS-TOKEN" });
  });

  it("fails the link when the webhook subscription is refused — a number that cannot receive is not connected", async () => {
    stubGraph({ "/waba-77/subscribed_apps": { status: 403, body: { error: { message: "nope" } } } });
    await expect(exchangeCode("signup-code")).rejects.toThrow(/subscri/i);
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
