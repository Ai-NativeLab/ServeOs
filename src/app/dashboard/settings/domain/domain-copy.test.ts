import { describe, it, expect } from "vitest";
import { DOMAIN_STATUSES } from "@/server/domains/schema";
import { domainStatusCopy } from "./domain-copy";

const ctx = { hostname: "www.mystore.com", slugAddress: "roma.serveos.tech" };

describe("domainStatusCopy", () => {
  it("words every status, naming the domain", () => {
    for (const s of DOMAIN_STATUSES) {
      const c = domainStatusCopy(s, ctx);
      expect(c.label.length, s).toBeGreaterThan(0);
      expect(c.body, s).toContain("www.mystore.com");
    }
  });

  it("only calls a domain connected when its certificate is issued", () => {
    const good = DOMAIN_STATUSES.filter((s) => domainStatusCopy(s, ctx).tone === "good");
    expect(good).toEqual(["certificate_issued"]);
    expect(domainStatusCopy("certificate_issued", ctx).body).toContain("https://www.mystore.com");
  });

  it("tells the owner where the store still works when the domain is not live", () => {
    for (const s of ["misconfigured", "disabled"] as const) {
      expect(domainStatusCopy(s, ctx).body).toContain("roma.serveos.tech");
    }
  });
});
