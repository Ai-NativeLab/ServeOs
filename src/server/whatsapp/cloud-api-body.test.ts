import { describe, it, expect } from "vitest";
import { toBody } from "./cloud-api-provider";
import { assertSendable } from "./provider";

describe("Cloud API request body for a template message", () => {
  it("matches Meta's template send shape, positional body parameters in order", () => {
    expect(toBody("201012345678", {
      kind: "template", name: "order_confirmed", language: "en_US", bodyParams: ["1024", "Roma"],
    })).toEqual({
      messaging_product: "whatsapp", recipient_type: "individual", to: "201012345678",
      type: "template",
      template: {
        name: "order_confirmed",
        language: { code: "en_US" },
        components: [{ type: "body", parameters: [{ type: "text", text: "1024" }, { type: "text", text: "Roma" }] }],
      },
    });
  });

  it("omits components for a template with no variables", () => {
    const body = toBody("2010", { kind: "template", name: "hello", language: "en", bodyParams: [] });
    expect(body.template).toEqual({ name: "hello", language: { code: "en" } });
  });

  it("refuses a parameter Meta would reject — empty, or carrying a newline", () => {
    expect(() => assertSendable({ kind: "template", name: "t", language: "en", bodyParams: [" "] })).toThrow();
    expect(() => assertSendable({ kind: "template", name: "t", language: "en", bodyParams: ["a\nb"] })).toThrow();
    expect(() => assertSendable({ kind: "template", name: "t", language: "en", bodyParams: ["1024", "Roma"] })).not.toThrow();
  });
});
