import { describe, it, expect } from "vitest";
import { VercelDomainProvider, fetchTransport, type VercelRequest, type VercelResponse } from "./vercel-provider";
import { DomainProviderError, DomainTakenError, ProviderRejectedDomainError } from "./errors";

/** A scripted transport: records every request, answers from a queue. No network. */
function scripted(...responses: VercelResponse[]) {
  const calls: VercelRequest[] = [];
  const queue = [...responses];
  const transport = async (req: VercelRequest) => {
    calls.push(req);
    const next = queue.shift();
    if (!next) throw new Error(`unexpected request ${req.method} ${req.path}`);
    return next;
  };
  return { calls, transport };
}

const pending = {
  name: "www.mystore.com", apexName: "mystore.com", projectId: "prj_1", verified: false,
  verification: [{ type: "TXT", domain: "_vercel.mystore.com", value: "vc-domain-verify=www.mystore.com,abc", reason: "pending_domain_verification" }],
};

describe("VercelDomainProvider", () => {
  it("adds a domain with POST /v10/projects/{id}/domains and maps the response", async () => {
    const { calls, transport } = scripted({ status: 200, body: pending });
    const p = new VercelDomainProvider(transport, { projectId: "prj_1" });
    const d = await p.add("www.mystore.com");
    expect(calls).toEqual([{ method: "POST", path: "/v10/projects/prj_1/domains", query: {}, body: { name: "www.mystore.com" } }]);
    expect(d).toEqual({
      name: "www.mystore.com", apexName: "mystore.com", verified: false,
      verification: [{ type: "TXT", domain: "_vercel.mystore.com", value: "vc-domain-verify=www.mystore.com,abc", reason: "pending_domain_verification" }],
    });
  });

  it("registers a redirect host with a 308 and scopes to the team when configured", async () => {
    const { calls, transport } = scripted({ status: 200, body: { ...pending, name: "mystore.com", verified: true, verification: [] } });
    const p = new VercelDomainProvider(transport, { projectId: "prj_1", teamId: "team_9" });
    await p.add("mystore.com", { redirectTo: "www.mystore.com" });
    expect(calls[0]).toEqual({
      method: "POST", path: "/v10/projects/prj_1/domains", query: { teamId: "team_9" },
      body: { name: "mystore.com", redirect: "www.mystore.com", redirectStatusCode: 308 },
    });
  });

  it("treats a 409 as success when the host is already on OUR project", async () => {
    const { calls, transport } = scripted(
      { status: 409, body: { error: { code: "domain_already_in_use" } } },
      { status: 200, body: pending },
    );
    const d = await new VercelDomainProvider(transport, { projectId: "prj_1" }).add("www.mystore.com");
    expect(calls[1]).toMatchObject({ method: "GET", path: "/v9/projects/prj_1/domains/www.mystore.com" });
    expect(d.name).toBe("www.mystore.com");
  });

  it("maps a 409 for a host on another project to DomainTakenError", async () => {
    const { transport } = scripted(
      { status: 409, body: { error: { code: "domain_already_in_use" } } },
      { status: 404, body: { error: { code: "not_found" } } },
    );
    await expect(new VercelDomainProvider(transport, { projectId: "prj_1" }).add("www.mystore.com"))
      .rejects.toBeInstanceOf(DomainTakenError);
  });

  it("maps a 400 on add to ProviderRejectedDomainError", async () => {
    const { transport } = scripted({ status: 400, body: { error: { code: "invalid_domain" } } });
    await expect(new VercelDomainProvider(transport, { projectId: "prj_1" }).add("bad.example"))
      .rejects.toBeInstanceOf(ProviderRejectedDomainError);
  });

  it("verifies with POST …/verify and returns the verified domain", async () => {
    const { calls, transport } = scripted({ status: 200, body: { ...pending, verified: true, verification: undefined } });
    const d = await new VercelDomainProvider(transport, { projectId: "prj_1" }).verify("www.mystore.com");
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v9/projects/prj_1/domains/www.mystore.com/verify" });
    expect(d.verified).toBe(true);
    expect(d.verification).toEqual([]);
  });

  it("reads a verification 400 as 'not yet' and fetches the outstanding challenge", async () => {
    const { calls, transport } = scripted(
      { status: 400, body: { error: { code: "missing_txt_record", message: "No TXT record" } } },
      { status: 200, body: pending },
    );
    const d = await new VercelDomainProvider(transport, { projectId: "prj_1" }).verify("www.mystore.com");
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);
    expect(d.verified).toBe(false);
    expect(d.verification[0].domain).toBe("_vercel.mystore.com");
  });

  it("reads the config endpoint with the project scope and orders recommendations by rank", async () => {
    const { calls, transport } = scripted({
      status: 200,
      body: {
        configuredBy: null, acceptedChallenges: [], misconfigured: true,
        recommendedIPv4: [{ rank: 2, value: ["198.51.100.2"] }, { rank: 1, value: ["198.51.100.1"] }],
        recommendedCNAME: [{ rank: 2, value: "b.vercel-dns-0.com" }, { rank: 1, value: "a.vercel-dns-017.com" }],
      },
    });
    const c = await new VercelDomainProvider(transport, { projectId: "prj_1" }).config("www.mystore.com");
    expect(calls[0]).toEqual({ method: "GET", path: "/v6/domains/www.mystore.com/config", query: { projectIdOrName: "prj_1" } });
    expect(c).toEqual({
      misconfigured: true,
      recommendedIPv4: ["198.51.100.1", "198.51.100.2"],
      recommendedCNAME: ["a.vercel-dns-017.com", "b.vercel-dns-0.com"],
    });
  });

  it("removes with DELETE and treats 404 as already gone", async () => {
    const { calls, transport } = scripted({ status: 200, body: {} }, { status: 404, body: {} });
    const p = new VercelDomainProvider(transport, { projectId: "prj_1" });
    await p.remove("www.mystore.com");
    await p.remove("www.mystore.com");
    expect(calls[0]).toMatchObject({ method: "DELETE", path: "/v9/projects/prj_1/domains/www.mystore.com" });
  });

  it("surfaces other failures as DomainProviderError carrying only the status", async () => {
    const { transport } = scripted({ status: 500, body: { error: { message: "token abc leaked?" } } });
    const err = await new VercelDomainProvider(transport, { projectId: "prj_1" }).config("www.mystore.com").catch((e) => e);
    expect(err).toBeInstanceOf(DomainProviderError);
    expect(err.status).toBe(500);
    expect(String(err.message)).not.toContain("abc");
  });

  it("encodes the host in the path", async () => {
    const { calls, transport } = scripted({ status: 200, body: {} });
    await new VercelDomainProvider(transport, { projectId: "prj 1" }).remove("www.mystore.com");
    expect(calls[0].path).toBe("/v9/projects/prj%201/domains/www.mystore.com");
  });
});

describe("fetchTransport", () => {
  it("sends the bearer token, JSON body and query to api.vercel.com", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }) as unknown as typeof fetch;
    const res = await fetchTransport("test-token", fakeFetch)({ method: "POST", path: "/v10/projects/p/domains", query: { teamId: "t" }, body: { name: "a.com" } });
    expect(res).toEqual({ status: 201, body: { ok: true } });
    expect(seen[0].url).toBe("https://api.vercel.com/v10/projects/p/domains?teamId=t");
    expect((seen[0].init.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
    expect(seen[0].init.body).toBe(JSON.stringify({ name: "a.com" }));
  });

  it("reports a network failure as DomainProviderError with no status", async () => {
    const failing = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
    const err = await fetchTransport("t", failing)({ method: "GET", path: "/x" }).catch((e) => e);
    expect(err).toBeInstanceOf(DomainProviderError);
    expect(err.status).toBeNull();
  });
});
