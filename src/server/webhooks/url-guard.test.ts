import { describe, it, expect } from "vitest";
import { assertSafeWebhookUrl, isBlockedAddress, UnsafeWebhookUrlError, type Resolver } from "./url-guard";

const answers = (...addrs: string[]): Resolver => async () => addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.10",
    "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b::a00:1", "::127.0.0.1",
    "not-an-ip",
  ])("blocks %s", (addr) => expect(isBlockedAddress(addr)).toBe(true));

  it.each(["93.184.216.34", "1.1.1.1", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:93.184.216.34", "64:ff9b::808:808"])(
    "allows %s", (addr) => expect(isBlockedAddress(addr)).toBe(false),
  );
});

describe("assertSafeWebhookUrl", () => {
  const pub = answers("93.184.216.34");

  it("accepts a public https URL", async () => {
    await expect(assertSafeWebhookUrl("https://hooks.example.com/serveos?x=1", pub)).resolves.toBeInstanceOf(URL);
  });

  it.each([
    ["http://hooks.example.com/x", "https"],
    ["ftp://hooks.example.com/x", "https"],
    ["https://user:pw@hooks.example.com/x", "credentials"],
    ["https://127.0.0.1/x", "private"],
    ["https://[::1]/x", "private"],
    ["https://[::ffff:169.254.169.254]/x", "private"],
    ["https://169.254.169.254/latest/meta-data", "private"],
    ["https://localhost/x", "public host"],
    ["https://intranet/x", "public host"],
    ["not a url", "valid URL"],
  ])("refuses %s", async (url, reason) => {
    await expect(assertSafeWebhookUrl(url, pub)).rejects.toThrow(reason);
  });

  it("refuses a public-looking name that resolves (even partly) to an internal address", async () => {
    await expect(assertSafeWebhookUrl("https://evil.example.com/x", answers("93.184.216.34", "10.0.0.5")))
      .rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    await expect(assertSafeWebhookUrl("https://evil.example.com/x", answers("::ffff:127.0.0.1")))
      .rejects.toThrow("private");
  });

  it("refuses a name that does not resolve", async () => {
    await expect(assertSafeWebhookUrl("https://nx.example.com/x", async () => { throw new Error("ENOTFOUND"); }))
      .rejects.toThrow("does not resolve");
  });
});

describe("hardening (#262 review)", () => {
  it.each(["::ffff:0:10.0.0.1", "::ffff:0:a00:1", "::ffff:0:127.0.0.1", "::ffff:0:93.184.216.34"])(
    "blocks the IPv4-translated form %s (::ffff:0:0/96 is never a webhook receiver)", (addr) => expect(isBlockedAddress(addr)).toBe(true),
  );

  it("allows only ports 443 and 8443", async () => {
    const pub = answers("93.184.216.34");
    await expect(assertSafeWebhookUrl("https://hooks.example.com:443/x", pub)).resolves.toBeInstanceOf(URL);
    await expect(assertSafeWebhookUrl("https://hooks.example.com:8443/x", pub)).resolves.toBeInstanceOf(URL);
    for (const port of [80, 22, 25, 5432, 6379, 8080, 9200]) {
      await expect(assertSafeWebhookUrl(`https://hooks.example.com:${port}/x`, pub)).rejects.toThrow("port");
    }
  });
});
