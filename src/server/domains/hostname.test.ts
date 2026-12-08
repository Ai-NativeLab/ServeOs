import { describe, it, expect } from "vitest";
import { normalizeHostname, companionOf } from "./hostname";

const ROOT = "serveos.tech";
const ok = (input: string, root = ROOT) => {
  const r = normalizeHostname(input, root);
  if (!r.ok) throw new Error(`expected ok for ${input}, got ${r.reason}`);
  return r.hostname;
};
const reason = (input: string, root = ROOT) => {
  const r = normalizeHostname(input, root);
  return r.ok ? `ok:${r.hostname}` : r.reason;
};

describe("normalizeHostname", () => {
  it("lowercases, trims and strips scheme, path, query and a trailing dot", () => {
    expect(ok("  WWW.MyStore.com  ")).toBe("www.mystore.com");
    expect(ok("https://www.mystore.com/menu?x=1")).toBe("www.mystore.com");
    expect(ok("http://shop.mystore.com.eg/")).toBe("shop.mystore.com.eg");
    expect(ok("mystore.com.")).toBe("mystore.com");
  });

  it("converts an internationalised name to punycode", () => {
    expect(ok("مطعم.com")).toMatch(/^xn--[a-z0-9-]+\.com$/);
  });

  it("rejects empty input, single labels and wildcards", () => {
    expect(reason("")).toBe("empty");
    expect(reason("   ")).toBe("empty");
    expect(reason("localhost")).toBe("reserved");
    expect(reason("mystore")).toBe("invalid");
    expect(reason("*.mystore.com")).toBe("invalid");
  });

  it("rejects IP literals", () => {
    expect(reason("192.168.1.10")).toBe("ip_address");
    expect(reason("http://10.0.0.1/")).toBe("ip_address");
    expect(reason("[::1]")).toBe("ip_address");
    expect(reason("2001:db8::1")).toBe("ip_address");
  });

  it("rejects ports, credentials and malformed labels", () => {
    expect(reason("mystore.com:8080")).toBe("invalid");
    expect(reason("user:pw@mystore.com")).toBe("invalid");
    expect(reason("-bad.mystore.com")).toBe("invalid");
    expect(reason("bad-.mystore.com")).toBe("invalid");
    expect(reason("my_store.com")).toBe("invalid");
    expect(reason("mystore.123")).toBe("invalid");
    expect(reason(`${"a".repeat(64)}.com`)).toBe("invalid");
    expect(reason(`${"a.".repeat(127)}com`)).toBe("invalid");
  });

  it("rejects the platform's own root, its subdomains and its parent", () => {
    expect(reason("serveos.tech")).toBe("reserved");
    expect(reason("roma.serveos.tech")).toBe("reserved");
    expect(reason("APP.SERVEOS.TECH")).toBe("reserved");
    // On QA the production root is still the platform's.
    expect(reason("serveos.tech", "qa.serveos.tech")).toBe("reserved");
    expect(reason("www.serveos.tech", "qa.serveos.tech")).toBe("reserved");
    expect(reason("roma.qa.serveos.tech", "qa.serveos.tech")).toBe("reserved");
    expect(reason("serveos.com")).toBe("reserved");
    expect(reason("x.vercel.app")).toBe("reserved");
    expect(reason("roma.serveos.localhost", "serveos.localhost")).toBe("reserved");
  });

  it("does not mistake a lookalike for the root", () => {
    expect(ok("myserveos.tech")).toBe("myserveos.tech");
    expect(ok("serveos.tech.mystore.com")).toBe("serveos.tech.mystore.com");
  });
});

describe("companionOf", () => {
  it("pairs an apex with its www host and back", () => {
    expect(companionOf("mystore.com", "mystore.com")).toBe("www.mystore.com");
    expect(companionOf("www.mystore.com", "mystore.com")).toBe("mystore.com");
    expect(companionOf("mystore.com.eg", "mystore.com.eg")).toBe("www.mystore.com.eg");
  });

  it("gives any other subdomain no companion", () => {
    expect(companionOf("shop.mystore.com", "mystore.com")).toBeNull();
    expect(companionOf("www.shop.mystore.com", "mystore.com")).toBeNull();
  });
});
